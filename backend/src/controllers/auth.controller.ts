import * as Sentry from "@sentry/node";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import jwt, { SignOptions } from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env";
import { db } from "../db/client";
import { owners, tenants, users } from "../db/schema";
import {
  accountAlreadyExistsEmail,
  emailVerificationEmail,
  googleWelcomeEmail,
  passwordResetEmail,
  sendEmail,
} from "../services/email.service";
import { accorderRecompenseParrainage, trouverParrainParCode } from "../services/referral.service";
import { supprimerCompteGestionnaire } from "../services/suppressionCompte.service";
import { consommerCodeSecours, consommerPasTotp, verifierCodeTotpAvecPas } from "../services/totp.service";
import { chiffrerSecretTotp, dechiffrerSecretTotp, secretTotpEstChiffre } from "../services/secretTotpChiffre";
import { CODE_COMPTE_SUSPENDU, MESSAGE_COLLABORATEUR_FORMULE, MESSAGE_COMPTE_SUSPENDU } from "../utils/compteSuspendu";
import { planAuMoins } from "../middleware/auth";
import { ApiError, asyncHandler } from "../utils/asyncHandler";
import { chargerCompteCourant } from "../utils/authorization";
import { enArrierePlan } from "../utils/arrierePlan";
import { langueDemandee, langueDeLaRequete, type Langue } from "../utils/langue";
import { AUTH_COOKIE_NAME, clearAuthCookie, CSRF_HEADER_NAME, setAuthCookie } from "../utils/authCookie";
import { signerJetonWeb } from "../utils/session";
import { hashToken, RESET_TOKEN_TTL_MS } from "../utils/token";
import { deviseSchema } from "../utils/devises";
import { deviseDuPays, paysSchema } from "../utils/pays";
import { roleEquipeEffectif } from "../utils/rolesEquipe";
import { motDePasseSchema, refuserMotDePasseDeLAdresse } from "../utils/motDePasse";

// Durée de validité du lien de confirmation d'email envoyé à l'inscription.
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 heures

const registerManagerSchema = z.object({
  email: z.string().max(254, "L'adresse email est trop longue").email().transform((v) => v.trim().toLowerCase()),
  password: motDePasseSchema,
  // Pays de l'agence, dans la zone couverte (France et UEMOA, voir utils/pays.ts). Obligatoire : il fixe les règles de
  // location applicables à l'agence, et la devise de son compte. Vérifié ici, AVANT de regarder si l'adresse existe,
  // pour que la réponse reste la même qu'elle soit libre ou déjà prise.
  country: paysSchema,
  // Code de parrainage (voir referral.service.ts), saisi manuellement ou
  // pré-rempli depuis le lien partagé (?ref=CODE). Facultatif, et un code
  // introuvable n'empêche jamais l'inscription — voir plus bas : ce n'est
  // qu'une attribution de récompense, jamais une condition d'accès.
  referralCode: z.string().trim().min(1).max(64).optional(),
});

const loginSchema = z.object({
  email: z.string().max(254, "L'adresse email est trop longue").email().transform((v) => v.trim().toLowerCase()),
  // Large : un mot de passe créé avant la limite d'inscription peut dépasser 128 caractères ; bcrypt n'en lit que 72 octets.
  password: z.string().min(1).max(1024),
});

const googleLoginSchema = z.object({
  // Jeton d'identité (JWT) renvoyé par Google Identity Services côté
  // navigateur — jamais un code d'autorisation ni, a fortiori, un secret.
  credential: z.string().min(1).max(8192),
  // Code de parrainage saisi ou repris du lien de parrainage : n'a d'effet qu'à la CRÉATION du compte.
  referralCode: z.string().trim().min(1).max(64).optional(),
});

// Un seul client, sans Client ID passé au constructeur : l'audience attendue
// est vérifiée explicitement à chaque appel de verifyIdToken (voir
// loginWithGoogle), ce qui permet à ce module de se charger même quand
// GOOGLE_CLIENT_ID n'est pas encore configuré (voir env.ts::googleClientId).
const googleClient = new OAuth2Client();

/**
 * Empreinte bcrypt d'une valeur qu'aucun mot de passe ne peut atteindre,
 * utilisee quand l'adresse est inconnue. bcrypt.compare la traite comme
 * n'importe quelle autre : meme cout, meme duree, et le resultat est
 * toujours faux. Cout 10, identique a celui des empreintes reelles (voir
 * bcrypt.hash a l'inscription) — un cout different se verrait, lui aussi.
 */
const EMPREINTE_FACTICE = "$2b$10$C6UzMDM.H6dfI/f/IKcEe.PjF5Qs7lQEJ7c4yQ0sVn5b6CYXcTQlS";

/**
 * `tokenVersion` est recopié depuis la ligne `users` : c'est lui que
 * `authenticate` compare à chaque requête pour savoir si le jeton a été
 * révoqué depuis son émission (voir middleware/auth.ts et
 * users.tokenVersion). Tout appel qui émet un jeton doit donc partir d'une
 * ligne fraîchement lue — sans quoi il délivrerait un jeton déjà périmé.
 */
function signToken(payload: {
  userId: string;
  role: "MANAGER" | "TENANT" | "ADMIN" | "OWNER";
  tenantId?: string | null;
  ownerId?: string | null;
  tokenVersion: number;
  collaboratorId?: string | null;
}) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: env.jwtExpiresIn } as SignOptions);
}

/**
 * Jeton intermédiaire émis quand le mot de passe est correct mais que le
 * compte exige un second facteur (voir login ci-dessous) : il ne porte QUE
 * l'id du compte dont l'identité reste à prouver — ni rôle, ni tokenVersion,
 * ni aucun des claims de signToken — pour qu'authenticate (middleware/auth.ts)
 * ne puisse jamais le confondre avec une vraie session. 5 minutes : assez pour
 * saisir un code, pas assez pour qu'un jeton intercepté serve longtemps à
 * autre chose qu'à cette seule vérification.
 */
const DUREE_JETON_2FA_EN_ATTENTE = "5m";

function signerJeton2faEnAttente(userId: string): string {
  return jwt.sign({ userId, purpose: "2fa_pending" }, env.jwtSecret, { expiresIn: DUREE_JETON_2FA_EN_ATTENTE });
}

function verifierJeton2faEnAttente(token: string): string {
  let payload: unknown;
  try {
    payload = jwt.verify(token, env.jwtSecret);
  } catch {
    throw new ApiError(401, "Session de connexion expirée. Veuillez vous reconnecter.", "LOGIN_SESSION_EXPIRED");
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    (payload as Record<string, unknown>).purpose !== "2fa_pending" ||
    typeof (payload as Record<string, unknown>).userId !== "string"
  ) {
    throw new ApiError(401, "Jeton invalide.", "TOKEN_INVALID");
  }
  return (payload as { userId: string }).userId;
}

/**
 * Résout l'identité à porter dans le jeton d'un compte MANAGER : un
 * collaborateur (users.teamOwnerId renseigné, voir team.controller.ts) se
 * voit délivrer un jeton portant l'id du PROPRIÉTAIRE de l'agence — jamais
 * le sien — pour que tout le code existant (déjà scopé sur userId partout)
 * continue de fonctionner sans modification. collaboratorId garde sa
 * véritable identité pour l'attribution et les actions réservées au
 * propriétaire.
 */
function identiteJetonPourManager(user: typeof users.$inferSelect): { userId: string; collaboratorId: string | null } {
  if (user.teamOwnerId) {
    return { userId: user.teamOwnerId, collaboratorId: user.id };
  }
  return { userId: user.id, collaboratorId: null };
}

/** Colonnes dont dépend le statut d'abonnement : les listes d'administration ne chargent que celles-là (jamais le hash ni les secrets). */
export type CompteAbonnement = Pick<typeof users.$inferSelect, "role" | "subscriptionStatus" | "subscriptionPlan" | "trialEndsAt" | "subscriptionEndsAt">;

export function computeSubscriptionInfo(user: CompteAbonnement) {
  if (user.role !== "MANAGER") {
    return null;
  }

  const now = new Date();
  const trialEnds = user.trialEndsAt ? new Date(user.trialEndsAt) : null;
  const subEnds = user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null;

  const isTrialActive = user.subscriptionStatus === "TRIAL" && trialEnds !== null && trialEnds > now;
  // Même règle que requireActiveSubscription (middleware/auth.ts), et pour la
  // même raison : un abonnement résilié reste actif jusqu'au terme de la
  // période déjà payée. Les deux doivent rester d'accord — sinon l'interface
  // annonce « expiré » à un gestionnaire que le serveur laisse travailler,
  // ou l'inverse.
  const isSubscriptionActive =
    (user.subscriptionStatus === "ACTIVE" && (subEnds === null || subEnds > now)) ||
    (user.subscriptionStatus === "CANCELLED" && subEnds !== null && subEnds > now);

  const isExpired = !isTrialActive && !isSubscriptionActive;

  let trialDaysRemaining = 0;
  if (trialEnds && trialEnds > now) {
    trialDaysRemaining = Math.max(0, Math.ceil((trialEnds.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
  }

  return {
    status: isExpired ? ("EXPIRED" as const) : user.subscriptionStatus,
    plan: user.subscriptionPlan,
    trialEndsAt: user.trialEndsAt,
    subscriptionEndsAt: user.subscriptionEndsAt,
    trialDaysRemaining,
    isTrialActive,
    isSubscriptionActive,
    isExpired,
  };
}

/**
 * Inscription du gestionnaire (compte administrateur de l'application avec 15 jours d'essai).
 * Le compte est créé immédiatement mais reste bloqué à la connexion tant que
 * l'adresse email n'a pas été confirmée via le lien envoyé par email.
 */
/**
 * Reponse unique de l'inscription, quel que soit le sort de la demande.
 *
 * Une seule constante et non deux objets identiques : deux reponses ecrites
 * separement finissent par diverger d'un mot ou d'un champ, et il suffit de
 * cet ecart pour rouvrir la fuite que cette reponse est censee fermer.
 * `email` en a d'ailleurs disparu : le renvoyer depuis la base aurait suffi
 * a distinguer les deux cas.
 */
const REPONSE_INSCRIPTION = {
  pendingVerification: true,
  message: "Compte créé. Vérifiez votre boîte email pour confirmer votre adresse et activer votre compte.",
} as const;

export const registerManager = asyncHandler(async (req: Request, res: Response) => {
  const body = registerManagerSchema.parse(req.body);
  // Ne dépend que de la requête (jamais de l'existence du compte) : la réponse reste la même, adresse libre ou prise.
  refuserMotDePasseDeLAdresse(body.password, body.email);

  // Reponse IDENTIQUE que l'adresse soit libre ou deja prise. Un 409
  // "Un compte existe deja avec cet email" laissait tester une liste
  // d'adresses et apprendre lesquelles ont un compte ici — un renseignement
  // qui a de la valeur pour qui prepare du hameconnage, et que la plateforme
  // n'a aucune raison de donner. /forgot-password etait deja muet ;
  // l'inscription etait le dernier endroit qui parlait.
  const [existing] = await db.select().from(users).where(eq(users.email, body.email));
  if (existing) {
    // Régression mineure, même famille que EMPREINTE_FACTICE (login) : le
    // chemin "adresse libre" ci-dessous hache le mot de passe (bcrypt, coût
    // 10, ~100 ms) avant de créer le compte. Sans un hachage équivalent ici,
    // une adresse déjà prise répondait mécaniquement plus vite qu'une
    // inscription réussie — un écart mesurable de l'extérieur, même une fois
    // le message et le statut rendus identiques. Le résultat est jeté : il
    // ne sert qu'à égaliser le temps de calcul entre les deux chemins.
    await bcrypt.hash(body.password, 10);

    // Le titulaire legitime qui a simplement oublie son inscription doit
    // pouvoir s'en sortir : on le lui dit par email, canal que seul lui peut
    // lire. Rien n'est ecrit en base — une tentative d'inscription sur une
    // adresse prise ne doit rien modifier du compte existant.
    const { subject, html } = accountAlreadyExistsEmail({
      loginUrl: `${env.frontendUrl}/login`,
      resetUrl: `${env.frontendUrl}/mot-de-passe-oublie`,
      langue: langueDeLaRequete(req),
    });
    // Attendu, comme dans l'autre branche — voir l'explication au moment de
    // créer le compte, plus bas.
    await sendEmail(existing.email, subject, html);
    return res.status(201).json(REPONSE_INSCRIPTION);
  }

  const passwordHash = await bcrypt.hash(body.password, 10);
  const trialEndsAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000); // 15 jours d'essai

  const rawToken = crypto.randomBytes(32).toString("hex");
  const emailVerificationTokenHash = hashToken(rawToken);
  const emailVerificationExpiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

  // Programme de parrainage (voir referral.service.ts, trouverParrainParCode).
  const referredByUserId = await trouverParrainParCode(body.referralCode);

  const [user] = await db
    .insert(users)
    .values({
      email: body.email,
      passwordHash,
      role: "MANAGER",
      subscriptionStatus: "TRIAL",
      // Le nouveau compte n'a choisi aucun plan : on demarre sur le plan de
      // base (STARTER), pas sur "PRO" (bug precedent qui attribuait le plan
      // le plus cher a tout le monde des l'inscription, avant meme qu'un
      // choix ou un paiement ait eu lieu).
      subscriptionPlan: "STARTER",
      trialEndsAt,
      emailVerificationTokenHash,
      emailVerificationExpiresAt,
      referredByUserId,
      language: langueDeLaRequete(req),
      country: body.country,
      currency: deviseDuPays(body.country),
    })
    .returning();

  const verifyUrl = `${env.frontendUrl}/verifier-email?token=${rawToken}`;
  const { subject, html } = emailVerificationEmail({ verifyUrl, langue: langueDeLaRequete(req) });

  // Cet `await` revient sur une décision antérieure, et la raison mérite
  // d'être écrite.
  //
  // L'envoi avait été détaché pour que la réponse ne dépende pas de la durée
  // SMTP — protection contre l'énumération des comptes par le temps de
  // réponse. Mais sur Vercel, l'exécution peut s'arrêter dès la réponse
  // envoyée : la promesse en vol est alors perdue. Le compte existait, sans
  // email de confirmation, et `login` refuse tout gestionnaire dont
  // `emailVerifiedAt` est nul. Un compte créé puis inutilisable, sans aucune
  // trace — le `console.error` du `.catch()` ne s'exécutait pas non plus.
  //
  // Attendre ici ne rouvre pas la faille d'énumération, parce que les DEUX
  // chemins envoient exactement un email à la même adresse : adresse déjà
  // prise ou libre, le travail réseau est le même, donc le temps de réponse
  // ne distingue plus rien. C'est ce qui différencie cette route de
  // forgotPassword et resendVerification, où une adresse inconnue n'a
  // strictement rien à envoyer — là, l'envoi détaché reste nécessaire, et son
  // risque de perte est acceptable puisque l'utilisateur peut simplement
  // redemander le lien.
  await sendEmail(user.email, subject, html);

  res.status(201).json(REPONSE_INSCRIPTION);
});

/**
 * Termine une connexion déjà entièrement prouvée (mot de passe seul, ou
 * mot de passe + second facteur) : émet le jeton de session et la réponse.
 * Partagée par login() (compte sans 2FA) et verifyTwoFactorLogin() (compte
 * avec 2FA, une fois le code vérifié) pour qu'il n'existe qu'un seul endroit
 * où une session est réellement ouverte.
 */
async function finalizeLogin(user: typeof users.$inferSelect, res: Response, langue?: Langue | null, compteCree = false) {
  let tenant: typeof tenants.$inferSelect | undefined;
  if (user.role === "TENANT") {
    [tenant] = await db.select().from(tenants).where(eq(tenants.userId, user.id));
    // La fiche prend la langue dans laquelle le locataire utilise l'application : c'est celle de ses e-mails. Sans
    // langue demandée par la requête, elle garde la sienne. Ne doit jamais empêcher la connexion.
    if (tenant && langue && tenant.language !== langue) {
      try {
        await db.update(tenants).set({ language: langue }).where(eq(tenants.id, tenant.id));
        tenant = { ...tenant, language: langue };
      } catch (err) {
        console.error("[auth] Langue du locataire non enregistrée :", err);
      }
    }
  }

  let owner: typeof owners.$inferSelect | undefined;
  if (user.role === "OWNER") {
    [owner] = await db.select().from(owners).where(eq(owners.userId, user.id));
    // Même principe que pour le locataire : la fiche prend la langue dans laquelle le propriétaire utilise l'application.
    if (owner && langue && owner.language !== langue) {
      try {
        await db.update(owners).set({ language: langue }).where(eq(owners.id, owner.id));
        owner = { ...owner, language: langue };
      } catch (err) {
        console.error("[auth] Langue du propriétaire non enregistrée :", err);
      }
    }
  }

  // Un gestionnaire (ou un collaborateur, sur sa propre ligne) : la langue de son interface est celle des e-mails que
  // l'application lui envoie sans qu'il fasse de requête (rappels de fin de contrat et d'assurance, parrainage).
  if (user.role === "MANAGER" && langue && user.language !== langue) {
    try {
      await db.update(users).set({ language: langue }).where(eq(users.id, user.id));
      user = { ...user, language: langue };
    } catch (err) {
      console.error("[auth] Langue du gestionnaire non enregistrée :", err);
    }
  }

  // Multi-utilisateurs : un collaborateur se voit délivrer un jeton portant
  // l'id du gestionnaire PROPRIÉTAIRE de l'agence (voir
  // identiteJetonPourManager) — la formule/abonnement affichés doivent donc
  // aussi refléter CETTE ligne-là, jamais celle (vide, sans objet) du compte
  // collaborateur lui-même.
  const identite = user.role === "MANAGER" ? identiteJetonPourManager(user) : { userId: user.id, collaboratorId: null };
  const compteFacturation = identite.collaboratorId
    ? (await db.select().from(users).where(eq(users.id, identite.userId)))[0]
    : user;

  // Aucune session n'est ouverte pour une agence suspendue (ni pour ses
  // collaborateurs : compteFacturation est le propriétaire). authenticate
  // refuse de toute façon chaque requête ; ce refus-ci donne simplement le
  // message à la connexion plutôt qu'une session aussitôt fermée.
  if (compteFacturation?.suspendedAt) {
    throw new ApiError(403, MESSAGE_COMPTE_SUSPENDU, CODE_COMPTE_SUSPENDU);
  }

  // Même règle que authenticate : l'accès d'un collaborateur suit la formule Entreprise de l'agence. Refus à la connexion, avec le
  // même code, plutôt qu'une session aussitôt fermée.
  if (identite.collaboratorId && compteFacturation && !planAuMoins(compteFacturation, "ENTERPRISE")) {
    throw new ApiError(403, MESSAGE_COLLABORATEUR_FORMULE, "COLLABORATOR_PLAN_REQUIRED");
  }

  const claims = {
    userId: identite.userId,
    role: user.role as "MANAGER" | "TENANT" | "ADMIN" | "OWNER",
    tenantId: tenant?.id ?? null,
    ownerId: owner?.id ?? null,
    tokenVersion: user.tokenVersion,
    collaboratorId: identite.collaboratorId,
  };
  // Le jeton du corps (app mobile) garde la durée longue ; celui du cookie web est court et ne se prolonge que
  // sur un geste de l'utilisateur (voir utils/session.ts et rafraichirSession).
  const token = signToken(claims);
  setAuthCookie(res, signerJetonWeb(claims)!.token);

  const subscription = compteFacturation ? computeSubscriptionInfo(compteFacturation) : null;

  res.json({
    token,
    // Présent (et vrai) UNIQUEMENT quand cette connexion vient de CRÉER le compte (première connexion Google) : l'interface en tire
    // la mesure d'inscription (Google Analytics, Meta). Absent sinon : une simple reconnexion ne ressemble en rien à une inscription.
    ...(compteCree ? { created: true } : {}),
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      currency: user.currency ?? "EUR",
      country: user.country ?? null,
      hasPassword: user.hasPassword,
      tenantId: tenant?.id ?? null,
      tenantName: tenant ? `${tenant.firstName} ${tenant.lastName}` : null,
      ownerId: owner?.id ?? null,
      ownerName: owner ? `${owner.firstName} ${owner.lastName}` : null,
      collaboratorId: identite.collaboratorId,
      // L'état de la 2FA DU COMPTE QUI SE CONNECTE (pas celui du propriétaire de l'agence, pour un collaborateur).
      // Les écrans Paramètres s'en servent pour proposer « Activer » ou « Désactiver » ; l'application ne rappelle
      // /auth/me qu'au chargement de la page, donc sans ce champ elle proposait d'activer une 2FA déjà active
      // à chaque connexion — juste après que l'utilisateur avait saisi son code.
      twoFactorEnabled: !!user.totpEnabledAt,
      subscription,
    },
  });
}

/** Connexion (gestionnaire, locataire, propriétaire...). */
export const login = asyncHandler(async (req: Request, res: Response) => {
  const body = loginSchema.parse(req.body);

  const [user] = await db.select().from(users).where(eq(users.email, body.email));

  // Le message d'erreur etait deja le meme dans les deux cas, mais pas le
  // TEMPS de reponse : une adresse inconnue repondait aussitot, une adresse
  // connue apres un bcrypt.compare (~100 ms). L'ecart se mesure de
  // l'exterieur, et suffit a distinguer les deux — la meme fuite que le 409
  // de l'inscription, par un autre canal.
  //
  // On hache donc TOUJOURS, contre une empreinte de rattrapage quand le
  // compte n'existe pas, pour que les deux chemins coutent le meme temps.
  const empreinte = user?.passwordHash ?? EMPREINTE_FACTICE;
  const valid = await bcrypt.compare(body.password, empreinte);
  if (!user || !valid) throw new ApiError(401, "Email ou mot de passe incorrect", "INVALID_CREDENTIALS");

  if (user.role === "MANAGER" && !user.emailVerifiedAt) {
    throw new ApiError(
      403,
      "Merci de confirmer votre email avant de vous connecter. Vérifiez votre boîte de réception (et vos spams).",
      "EMAIL_NOT_VERIFIED"
    );
  }

  // Mot de passe prouvé, mais pas encore l'identité complète : ce compte a
  // activé la double authentification (voir twoFactor.controller.ts). Aucun
  // jeton de session n'est émis ici — seulement un jeton intermédiaire, sans
  // valeur pour accéder à quoi que ce soit, que verifyTwoFactorLogin échangera
  // contre une vraie session une fois le second facteur vérifié.
  if (user.totpEnabledAt) {
    res.json({ twoFactorRequired: true, pendingToken: signerJeton2faEnAttente(user.id) });
    return;
  }

  await finalizeLogin(user, res, langueDemandee(req));
});

const verifyTwoFactorLoginSchema = z.object({
  pendingToken: z.string().min(1).max(2048),
  // 6 chiffres pour un code TOTP, 10 caractères hexadécimaux pour un code de
  // secours (voir totp.service.ts) : la longueur seule ne les distingue pas
  // de façon fiable, donc verifyTwoFactorLogin essaie les deux.
  code: z.string().min(6).max(12),
});

/**
 * Deuxième étape de la connexion pour un compte avec 2FA activée : échange le
 * jeton intermédiaire de login() contre une vraie session, après vérification
 * du code TOTP ou, à défaut, d'un code de secours.
 */
export const verifyTwoFactorLogin = asyncHandler(async (req: Request, res: Response) => {
  const body = verifyTwoFactorLoginSchema.parse(req.body);
  const userId = verifierJeton2faEnAttente(body.pendingToken);

  const [user] = await db.select().from(users).where(eq(users.id, userId));
  // totpEnabledAt/totpSecret pourraient avoir été désactivés entre l'émission
  // du jeton intermédiaire et cette vérification (ex. deux onglets) : le
  // jeton seul ne suffit alors plus, il faut se reconnecter proprement.
  if (!user || !user.totpEnabledAt || !user.totpSecret) {
    throw new ApiError(401, "Session de connexion expirée. Veuillez vous reconnecter.", "LOGIN_SESSION_EXPIRED");
  }

  const code = body.code.trim();
  const secretTotp = dechiffrerSecretTotp(user.totpSecret);
  const pasTotp = await verifierCodeTotpAvecPas(secretTotp, code);

  if (pasTotp !== null) {
    // Un code ne sert qu'une fois (RFC 6238, § 5.2) : le même code, rejoué dans sa fenêtre de validité, par exemple
    // avec un jeton intermédiaire intercepté, est refusé comme un code faux. Aucun repli sur les codes de secours :
    // un code à six chiffres n'en est pas un.
    if (!(await consommerPasTotp(user.id, pasTotp))) {
      throw new ApiError(401, "Code invalide ou expiré.", "TWO_FACTOR_CODE_INVALID");
    }
    // Secret encore en clair (enrôlé avant le chiffrement) et clé disponible : on le chiffre maintenant que le code a prouvé qu'il est bon.
    if (env.totpEncryptionKey && !secretTotpEstChiffre(user.totpSecret)) {
      await db.update(users).set({ totpSecret: chiffrerSecretTotp(secretTotp) }).where(eq(users.id, user.id));
    }
    await finalizeLogin(user, res);
    return;
  }

  // Repli : un code de secours, pour le cas où le téléphone qui génère les
  // codes TOTP n'est plus disponible. Chaque code ne sert qu'une fois — la
  // liste de hachages restante (sans celui qui vient d'être consommé)
  // remplace l'ancienne.
  const hachesRestants = await consommerCodeSecours(code, user.totpBackupCodesHash);
  if (hachesRestants === null) {
    throw new ApiError(401, "Code invalide ou expiré.", "TWO_FACTOR_CODE_INVALID");
  }

  await db.update(users).set({ totpBackupCodesHash: JSON.stringify(hachesRestants) }).where(eq(users.id, user.id));
  await finalizeLogin(user, res);
});

/**
 * Connexion / inscription automatique via Google (gestionnaires uniquement).
 *
 * Flux "Google Identity Services" côté navigateur : le frontend obtient un
 * jeton d'identité (ID token, un JWT signé par Google) et nous l'envoie tel
 * quel. On le vérifie ici via `verifyIdToken`, qui contrôle la signature,
 * l'émetteur et l'audience (notre GOOGLE_CLIENT_ID) — aucun Client Secret
 * n'est nécessaire pour ce flux, contrairement à un échange de code
 * d'autorisation OAuth classique, ce qui garde l'architecture sans session
 * serveur (JWT stateless) déjà en place pour login().
 */
export const loginWithGoogle = asyncHandler(async (req: Request, res: Response) => {
  if (!env.googleClientId) {
    throw new ApiError(503, "La connexion avec Google n'est pas configurée sur ce serveur", "GOOGLE_NOT_CONFIGURED");
  }

  const body = googleLoginSchema.parse(req.body);

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: body.credential,
      audience: env.googleClientId,
    });
    payload = ticket.getPayload();
  } catch {
    throw new ApiError(401, "Jeton Google invalide ou expiré", "GOOGLE_TOKEN_INVALID_OR_EXPIRED");
  }

  if (!payload || !payload.sub || !payload.email) {
    throw new ApiError(401, "Jeton Google invalide", "GOOGLE_TOKEN_INVALID");
  }

  // Google atteste lui-même la possession de l'adresse (écran de consentement
  // OAuth) ; sans cette vérification explicite, un compte Google avec une
  // adresse non confirmée (cas rare, ex. certains comptes Workspace) suffirait
  // à prouver une identité que ni nous ni Google n'avons vérifiée.
  if (!payload.email_verified) {
    throw new ApiError(403, "Votre adresse email Google n'est pas vérifiée", "GOOGLE_EMAIL_UNVERIFIED");
  }

  const email = payload.email.trim().toLowerCase();
  const googleId = payload.sub;

  let [user] = await db.select().from(users).where(eq(users.googleId, googleId));
  let compteCree = false;

  if (!user) {
    [user] = await db.select().from(users).where(eq(users.email, email));

    if (user) {
      // Un compte existant sous cette adresse, mais créé par email/mot de
      // passe : la connexion Google est réservée aux gestionnaires (choix
      // produit), donc un compte locataire/propriétaire portant la même
      // adresse ne doit surtout pas se retrouver connecté à la place de son
      // titulaire réel via ce raccourci.
      if (user.role !== "MANAGER") {
        throw new ApiError(
          403,
          "La connexion avec Google est réservée aux comptes gestionnaire",
          "GOOGLE_LOGIN_WRONG_ROLE"
        );
      }

      // Ce compte est déjà lié à UN compte Google, et ce n'est pas celui-ci : même adresse, autre identité Google. C'est le cas
      // d'une adresse d'entreprise (Workspace) réattribuée à quelqu'un d'autre, ou d'un compte Google recréé : Google atteste
      // l'adresse, jamais que son détenteur actuel est le titulaire du compte d'ici. Lier silencieusement le nouveau compte
      // Google à l'ancien compte le lui donnait. Le titulaire d'origine peut toujours entrer par son mot de passe (ou « mot de
      // passe oublié ») ; la liaison se refuse, elle ne s'écrase pas.
      if (user.googleId && user.googleId !== googleId) {
        throw new ApiError(401, "Jeton Google invalide", "GOOGLE_TOKEN_INVALID");
      }

      const updates: Partial<typeof users.$inferInsert> = { googleId };
      // Google vient de prouver la possession de cette adresse : si
      // l'inscription email/mot de passe d'origine n'avait jamais été
      // confirmée, cette preuve équivalente lève le même blocage que
      // verifyEmail (EMAIL_NOT_VERIFIED), au lieu de laisser ce compte
      // bloqué malgré une identité désormais vérifiée.
      if (!user.emailVerifiedAt) {
        updates.emailVerifiedAt = new Date();
        // Pré-détournement : ce compte n'a JAMAIS prouvé son adresse, donc son mot de passe a été choisi par
        // quelqu'un qui n'avait pas à la posséder — peut-être pas par son titulaire. Google prouve l'ADRESSE ;
        // il ne valide pas un secret posé avant cette preuve. On l'efface (compte Google seul, comme à la
        // création), on ferme toute session déjà émise et on invalide les liens en circulation : le titulaire
        // pourra se définir un mot de passe par « mot de passe oublié », l'inscripteur n'a plus rien.
        updates.passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
        updates.hasPassword = false;
        updates.tokenVersion = user.tokenVersion + 1;
        updates.emailVerificationTokenHash = null;
        updates.emailVerificationExpiresAt = null;
        updates.resetPasswordTokenHash = null;
        updates.resetPasswordExpiresAt = null;
      }

      [user] = await db.update(users).set(updates).where(eq(users.id, user.id)).returning();
    } else {
      // Nouveau compte gestionnaire, même point de départ que
      // registerManager (essai STARTER 15 jours) : l'email est déjà vérifié
      // par Google, donc pas de double confirmation à envoyer. passwordHash
      // reste NOT NULL (voir schema.ts::googleId) : on y stocke le hash d'une
      // valeur aléatoire qu'aucun mot de passe ne peut atteindre, pour que
      // login() par mot de passe échoue naturellement sur ce compte.
      const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
      const trialEndsAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000); // 15 jours d'essai

      const referredByUserId = await trouverParrainParCode(body.referralCode);
      compteCree = true;

      [user] = await db
        .insert(users)
        .values({
          email,
          passwordHash,
          googleId,
          referredByUserId,
          hasPassword: false,
          role: "MANAGER",
          subscriptionStatus: "TRIAL",
          subscriptionPlan: "STARTER",
          trialEndsAt,
          emailVerifiedAt: new Date(),
          language: langueDeLaRequete(req),
        })
        .returning();

      // Google atteste déjà l'adresse : il n'y aura pas de confirmation par email pour déclencher la récompense du
      // parrain (voir verifyEmail), elle est accordée ici. Ne doit jamais faire échouer la connexion.
      try {
        await accorderRecompenseParrainage(user);
      } catch (err) {
        console.error("[referral] Échec de l'attribution de la récompense de parrainage:", err);
      }

      // Aucun mail de confirmation pour ce compte : un mail de bienvenue lui dit que son compte existe et par où
      // commencer. Attendu avant la réponse (sur Vercel, l'exécution peut s'arrêter juste après), et son échec ne
      // doit jamais empêcher la connexion.
      try {
        const { subject, html } = googleWelcomeEmail({ appUrl: env.frontendUrl, trialDays: 15, langue: langueDeLaRequete(req) });
        await sendEmail(user.email, subject, html);
      } catch (err) {
        console.error("[auth] Échec de l'envoi de l'email de bienvenue:", err);
      }
    }
  }

  // Un compte avec la 2FA activée ne doit pas pouvoir la contourner en
  // passant par Google plutôt que par le mot de passe — même garde qu'en
  // login() : Google atteste l'adresse email, pas le second facteur propre à
  // ce Service.
  if (user.totpEnabledAt) {
    res.json({ twoFactorRequired: true, pendingToken: signerJeton2faEnAttente(user.id) });
    return;
  }

  // Un collaborateur (voir identiteJetonPourManager) peut lier son compte à
  // Google comme n'importe quel gestionnaire : même résolution qu'à la
  // connexion par mot de passe (login).
  await finalizeLogin(user, res, langueDemandee(req), compteCree);
});

const verifyEmailSchema = z.object({
  token: z.string().min(1).max(512),
});

/**
 * Confirmation d'adresse email suite à l'inscription. Si le token est valide
 * et non expiré, active le compte (emailVerifiedAt) et connecte directement
 * l'utilisateur (cliquer sur le lien prouve la possession de l'adresse email).
 */
export const verifyEmail = asyncHandler(async (req: Request, res: Response) => {
  const body = verifyEmailSchema.parse(req.body);
  const emailVerificationTokenHash = hashToken(body.token);

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.emailVerificationTokenHash, emailVerificationTokenHash));

  if (!user || !user.emailVerificationExpiresAt || user.emailVerificationExpiresAt < new Date()) {
    throw new ApiError(400, "Ce lien de confirmation est invalide ou a expiré", "EMAIL_LINK_INVALID");
  }

  const [updated] = await db
    .update(users)
    .set({
      emailVerifiedAt: new Date(),
      emailVerificationTokenHash: null,
      emailVerificationExpiresAt: null,
    })
    .where(eq(users.id, user.id))
    .returning();

  // Programme de parrainage (voir referral.service.ts) : la confirmation de
  // CE compte est ce qui déclenche la récompense de son éventuel parrain.
  // Protégé par son propre try/catch : un filleul qui confirme son adresse
  // ne doit jamais rester bloqué par un problème sur la récompense d'un
  // tiers.
  try {
    await accorderRecompenseParrainage(updated);
  } catch (err) {
    console.error("[referral] Échec de l'attribution de la récompense de parrainage:", err);
  }

  const claims = { userId: updated.id, role: "MANAGER" as const, tokenVersion: updated.tokenVersion };
  const token = signToken(claims);
  setAuthCookie(res, signerJetonWeb(claims)!.token);
  const subscription = computeSubscriptionInfo(updated);

  res.json({
    token,
    user: {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      currency: updated.currency ?? "EUR",
      country: updated.country ?? null,
      hasPassword: updated.hasPassword,
      tenantId: null,
      tenantName: null,
      twoFactorEnabled: !!updated.totpEnabledAt,
      subscription,
    },
  });
});

const resendVerificationSchema = z.object({
  email: z.string().max(254, "L'adresse email est trop longue").email().transform((v) => v.trim().toLowerCase()),
});

/**
 * Renvoi de l'email de confirmation. Répond TOUJOURS avec le même message
 * générique (même logique anti-énumération que forgotPassword) : on ne
 * régénère et renvoie un email que si un compte gestionnaire non vérifié
 * existe réellement pour cette adresse.
 */
export const resendVerification = asyncHandler(async (req: Request, res: Response) => {
  const body = resendVerificationSchema.parse(req.body);

  const [user] = await db.select().from(users).where(eq(users.email, body.email));

  if (user && user.role === "MANAGER" && !user.emailVerifiedAt) {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const emailVerificationTokenHash = hashToken(rawToken);
    const emailVerificationExpiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

    await db
      .update(users)
      .set({ emailVerificationTokenHash, emailVerificationExpiresAt })
      .where(eq(users.id, user.id));

    // Régression corrigée : un `await` ici faisait dépendre la réponse de
    // l'envoi SMTP réel — une opération réseau, bien plus longue et bien
    // plus variable que tout ce que fait cette route pour une adresse
    // inconnue ou déjà vérifiée. Une adresse à qui il restait quelque chose
    // à renvoyer répondait donc systématiquement plus lentement, d'un écart
    // mesurable de l'extérieur : même faille que le temps de réponse de
    // login() (voir EMPREINTE_FACTICE), par un autre canal. Contrairement à
    // login(), il n'existe rien à hacher pour une adresse sans compte — la
    // réponse ne doit donc plus jamais attendre l'envoi, dans aucun des deux
    // cas ; il continue en arrière-plan, capturé uniquement pour le journal
    // en cas d'échec.
    const verifyUrl = `${env.frontendUrl}/verifier-email?token=${rawToken}`;
    const { subject, html } = emailVerificationEmail({ verifyUrl, langue: langueDeLaRequete(req) });
    // `enArrierePlan` : sur Vercel, sans lui, la fonction est figée à l'envoi de la réponse et le message ne part jamais.
    enArrierePlan(sendEmail(user.email, subject, html).catch((err) => {
      // Un simple console.error ne remonte à rien : Sentry n'instrumente que
      // les erreurs qui traversent errorHandler, pas un .catch() qui les
      // avale ici (même raison que activity.service.ts::logActivity). Sans
      // capture explicite, un SMTP mal configuré ou en panne privait
      // silencieusement TOUT gestionnaire de son email de confirmation, sans
      // que rien ne le signale hors lecture manuelle des journaux serveur.
      console.error("[auth] Échec de l'envoi de l'email de confirmation:", err);
      Sentry.captureException(err, { tags: { source: "auth.controller.resendVerification" } });
    }));
  }

  res.json({
    message: "Si un compte non confirmé existe avec cet email, un nouveau lien de confirmation vient de lui être envoyé.",
  });
});

export const me = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new ApiError(401, "Authentification requise", "AUTH_REQUIRED");
  // Pour un collaborateur, req.user.userId porte l'id du PROPRIÉTAIRE de
  // l'agence (voir identiteJetonPourManager) : `user` ci-dessous est donc la
  // bonne ligne pour la formule/abonnement (partagés par toute l'agence),
  // mais PAS pour l'identité affichée (email, mot de passe) — celle-ci doit
  // rester la sienne propre.
  const user = await chargerCompteCourant(req);
  const identite = req.user.collaboratorId
    ? ((await db.select().from(users).where(eq(users.id, req.user.collaboratorId)))[0] ?? user)
    : user;

  let tenant: typeof tenants.$inferSelect | undefined;
  if (user.role === "TENANT") {
    [tenant] = await db.select().from(tenants).where(eq(tenants.userId, user.id));
  }

  let owner: typeof owners.$inferSelect | undefined;
  if (user.role === "OWNER") {
    [owner] = await db.select().from(owners).where(eq(owners.userId, user.id));
  }

  const subscription = computeSubscriptionInfo(user);

  res.json({
    id: identite.id,
    email: identite.email,
    role: identite.role,
    currency: user.currency ?? "EUR",
    country: user.country ?? null,
    hasPassword: identite.hasPassword,
    // `identite` ci-dessus est déjà la ligne du compte RÉELLEMENT connecté
    // (son email/mot de passe propres) — jamais celle du propriétaire de
    // l'agence pour un collaborateur, qui n'a pas nécessairement activé la
    // 2FA lui-même.
    twoFactorEnabled: !!identite.totpEnabledAt,
    tenant: tenant ?? null,
    owner: owner ?? null,
    collaboratorId: req.user.collaboratorId ?? null,
    // Rôle dans l'équipe (voir utils/rolesEquipe.ts) : null pour le propriétaire
    // de l'agence, qui a tous les droits.
    teamRole: req.user.collaboratorId ? roleEquipeEffectif(identite.teamRole) : null,
    subscription,
  });
});

const forgotPasswordSchema = z.object({
  email: z.string().max(254, "L'adresse email est trop longue").email().transform((v) => v.trim().toLowerCase()),
});

/**
 * Demande de réinitialisation de mot de passe. Répond TOUJOURS avec le même
 * message générique, que l'email existe ou non en base — pour ne jamais
 * révéler à un tiers si une adresse est inscrite sur la plateforme.
 */
export const forgotPassword = asyncHandler(async (req: Request, res: Response) => {
  const body = forgotPasswordSchema.parse(req.body);

  const [user] = await db.select().from(users).where(eq(users.email, body.email));

  if (user) {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const resetPasswordTokenHash = hashToken(rawToken);
    const resetPasswordExpiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

    await db
      .update(users)
      .set({ resetPasswordTokenHash, resetPasswordExpiresAt })
      .where(eq(users.id, user.id));

    // Régression corrigée : voir le commentaire équivalent dans
    // resendVerification ci-dessus. Un `await` sur l'envoi SMTP faisait
    // répondre plus lentement une adresse connue qu'une adresse inconnue,
    // d'un écart mesurable de l'extérieur — la même fuite que le temps de
    // réponse de login(), par un autre canal. La réponse ne doit donc plus
    // dépendre de l'envoi, qui continue en arrière-plan.
    const resetUrl = `${env.frontendUrl}/reinitialiser-mot-de-passe?token=${rawToken}`;
    const { subject, html } = passwordResetEmail({ resetUrl, langue: langueDeLaRequete(req) });
    enArrierePlan(
      sendEmail(user.email, subject, html).catch((err) => {
        // Voir le commentaire équivalent dans resendVerification ci-dessus.
        console.error("[auth] Échec de l'envoi de l'email de réinitialisation:", err);
        Sentry.captureException(err, { tags: { source: "auth.controller.forgotPassword" } });
      })
    );
  }

  res.json({
    message: "Si un compte existe avec cet email, un lien de réinitialisation vient de lui être envoyé.",
  });
});

const resetPasswordSchema = z.object({
  token: z.string().min(1).max(512),
  password: motDePasseSchema,
});

/** Applique le nouveau mot de passe si le token reçu est valide et non expiré. */
export const resetPassword = asyncHandler(async (req: Request, res: Response) => {
  const body = resetPasswordSchema.parse(req.body);
  const resetPasswordTokenHash = hashToken(body.token);

  const [user] = await db.select().from(users).where(eq(users.resetPasswordTokenHash, resetPasswordTokenHash));

  if (!user || !user.resetPasswordExpiresAt || user.resetPasswordExpiresAt < new Date()) {
    throw new ApiError(400, "Ce lien de réinitialisation est invalide ou a expiré", "RESET_LINK_INVALID");
  }
  // Après la validité du lien : sinon la réponse laisserait deviner l'adresse qu'un jeton inventé n'a pas.
  refuserMotDePasseDeLAdresse(body.password, user.email);

  const passwordHash = await bcrypt.hash(body.password, 10);

  await db
    .update(users)
    // hasPassword: true — y compris pour un compte Google-only (googleId non
    // nul) qui vient, via ce flux, de se définir un vrai mot de passe pour la
    // première fois : deleteMyAccount doit désormais lui proposer la
    // confirmation par mot de passe plutôt que par reconnexion Google.
    .set({
      passwordHash,
      hasPassword: true,
      resetPasswordTokenHash: null,
      resetPasswordExpiresAt: null,
      // Changer son mot de passe doit couper les accès en cours, sinon le
      // geste est vide de sens : quelqu'un qui détenait déjà un jeton le
      // gardait valable une semaine, précisément dans la situation où la
      // victime croit avoir repris la main (voir users.tokenVersion).
      tokenVersion: user.tokenVersion + 1,
    })
    .where(eq(users.id, user.id));

  // Le cookie éventuellement posé sur CE navigateur référence l'ancienne
  // version du jeton, désormais révoquée par le tokenVersion+1 ci-dessus : le
  // laisser en place ne ferait qu'échouer en 401 à la prochaine requête.
  clearAuthCookie(res);

  res.json({
    message: "Mot de passe mis à jour avec succès. Les sessions ouvertes sur vos autres appareils ont été fermées.",
  });
});

/**
 * Choix du pays de l'agence, pour un compte qui n'en a pas encore (créé par Google, ou d'avant ce champ). Une seule
 * fois : le pays décide des règles de location applicables, donc d'un bail déjà signé ; le changer ensuite passe
 * par le support. La devise du compte devient celle du pays.
 */
export const updateCountry = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new ApiError(401, "Authentification requise", "AUTH_REQUIRED");
  const { country } = z.object({ country: paysSchema }).parse(req.body);

  // Le pays est celui du COMPTE de l'agence (req.user.userId désigne le propriétaire pour un collaborateur) : même garde
  // que la devise, un lecteur ou un agent n'a pas à le choisir pour toute l'équipe.
  if (req.user.collaboratorId && req.roleEquipe !== "FULL") {
    throw new ApiError(403, "Seul le propriétaire de l'agence, ou un collaborateur « tous droits », peut choisir le pays de l'agence.", "OWNER_ONLY_COUNTRY");
  }

  const compte = await chargerCompteCourant(req);
  if (compte.country) {
    throw new ApiError(409, "Le pays de l'agence est déjà choisi. Contactez le support pour le modifier.", "COUNTRY_ALREADY_SET");
  }

  // Conditionnée à « pas encore de pays » : deux requêtes simultanées ne peuvent pas toutes deux réussir.
  const [updated] = await db
    .update(users)
    .set({ country, currency: deviseDuPays(country) })
    .where(and(eq(users.id, req.user.userId), isNull(users.country)))
    .returning();
  if (!updated) {
    throw new ApiError(409, "Le pays de l'agence est déjà choisi. Contactez le support pour le modifier.", "COUNTRY_ALREADY_SET");
  }

  res.json({ success: true, country: updated.country, currency: updated.currency });
});

/** Mise à jour de la devise préférée de l'utilisateur. */
export const updateCurrency = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new ApiError(401, "Authentification requise", "AUTH_REQUIRED");
  const currencySchema = z.object({
    currency: deviseSchema,
  });
  const { currency } = currencySchema.parse(req.body);

  // La devise est celle du COMPTE de l'agence (req.user.userId désigne le propriétaire pour un collaborateur) :
  // la changer la change pour toute l'équipe. Un lecteur ou un agent n'a pas à le faire ; la matrice de rôles
  // ouvre pourtant tout /auth/ à tous (session, double authentification), d'où cette garde ici.
  if (req.user.collaboratorId && req.roleEquipe !== "FULL") {
    throw new ApiError(403, "Seul le propriétaire de l'agence, ou un collaborateur « tous droits », peut changer la devise de l'agence.", "OWNER_ONLY_CURRENCY");
  }

  // Le compte est chargé AVANT l'écriture : sans cela, l'UPDATE ne touchait
  // aucune ligne pour un jeton dont le compte a été supprimé, et la lecture
  // de `updated.currency` sur `undefined` transformait ce cas prévisible en
  // erreur 500 (voir chargerCompteCourant).
  await chargerCompteCourant(req);

  const [updated] = await db
    .update(users)
    .set({ currency })
    .where(eq(users.id, req.user.userId))
    .returning();

  res.json({ success: true, currency: updated.currency });
});

/**
 * Ferme toutes les sessions du compte, y compris celle qui en fait la demande.
 *
 * C'est le seul recours quand on soupçonne qu'un jeton circule — ordinateur
 * partagé, téléphone perdu, session oubliée quelque part. Incrémenter le
 * numéro de version suffit : tous les jetons émis jusque-là cessent d'être
 * acceptés à la requête suivante (voir middleware/auth.ts).
 *
 * L'appareil qui formule la demande est déconnecté comme les autres. C'est
 * voulu : « partout » sans exception est une promesse vérifiable, alors
 * qu'épargner la session courante obligerait à réémettre un jeton et à
 * expliquer une exception.
 */
export const logoutAllDevices = asyncHandler(async (req: Request, res: Response) => {
  // Multi-utilisateurs : req.user.userId porte l'id du PROPRIÉTAIRE pour un
  // collaborateur (voir identiteJetonPourManager) — révoquer SES sessions à
  // LUI doit toucher sa propre ligne, jamais celle du propriétaire (qui
  // continuerait sinon de travailler pendant que le collaborateur croit
  // avoir fermé ses accès, ou pire : verrouillerait le propriétaire lui-même).
  const idAvoirRevoquer = req.user?.collaboratorId ?? (await chargerCompteCourant(req)).id;

  await db
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
    .where(eq(users.id, idAvoirRevoquer));

  clearAuthCookie(res);

  res.json({
    success: true,
    message: "Toutes vos sessions ont été fermées, y compris celle-ci. Veuillez vous reconnecter.",
  });
});

/**
 * Déconnexion d'un seul appareil : contrairement à logoutAllDevices, ne
 * révoque rien (le jeton reste valable ailleurs, ex. l'app mobile qui garde
 * le sien) — elle se contente d'effacer le cookie httpOnly du navigateur
 * appelant, la seule chose qu'un frontend web ne peut plus faire lui-même
 * pour un jeton qu'il ne lit ni ne stocke plus (voir api/client.ts). Aucune
 * authentification requise : un cookie déjà expiré ou absent doit pouvoir
 * être "nettoyé" sans finir en 401.
 */
export const logout = asyncHandler(async (req: Request, res: Response) => {
  // Même protection CSRF que les routes authentifiées (voir authenticate) : avec SameSite=None, le navigateur joint le
  // cookie à une requête partie de N'IMPORTE QUEL site. Sans l'en-tête que seul notre frontend pose, un site tiers
  // pouvait déconnecter ses visiteurs à volonté. Un jeton Bearer (application mobile) n'est jamais joint
  // automatiquement : il n'est pas concerné. Sans cookie, il n'y a rien à effacer.
  const porteUnBearer = req.headers.authorization?.startsWith("Bearer ") ?? false;
  if (!porteUnBearer && req.cookies?.[AUTH_COOKIE_NAME] && req.headers[CSRF_HEADER_NAME] === undefined) {
    throw new ApiError(403, "Requête refusée (protection CSRF)", "CSRF_REFUSED");
  }
  clearAuthCookie(res);
  res.status(204).send();
});

/**
 * Prolonge la session web sur un geste de l'utilisateur (l'interface l'appelle quand il agit, pas à chaque
 * requête automatique) : nouveau cookie de la durée d'inactivité du rôle, sans jamais dépasser 12 h depuis la
 * connexion. Passé ce plafond, ou si le cookie a expiré, la réponse est un 401 : l'interface déconnecte.
 * L'app mobile (jeton dans l'en-tête Authorization) garde son jeton long : rien à renouveler.
 */
export const rafraichirSession = asyncHandler(async (req: Request, res: Response) => {
  const payload = req.user!;
  if (!req.sessionParCookie) {
    return res.json({ renewed: false });
  }

  const debut = new Date((payload.sst ?? payload.iat ?? Math.floor(Date.now() / 1000)) * 1000);
  const renouvele = signerJetonWeb(
    {
      userId: payload.userId,
      role: payload.role,
      tenantId: payload.tenantId ?? null,
      ownerId: payload.ownerId ?? null,
      tokenVersion: payload.tokenVersion ?? 0,
      collaboratorId: payload.collaboratorId ?? null,
    },
    debut
  );
  if (!renouvele) {
    clearAuthCookie(res);
    throw new ApiError(401, "La durée maximale de la session est atteinte. Veuillez vous reconnecter.", "SESSION_MAX_DURATION");
  }

  setAuthCookie(res, renouvele.token);
  res.json({ renewed: true, expiresAt: renouvele.expireLe });
});

const deleteAccountSchema = z.object({
  // L'un ou l'autre selon le type de compte (voir hasPassword sur le schéma
  // users) : un compte email/mot de passe envoie `password`, un compte créé
  // uniquement via "Se connecter avec Google" (qui n'a jamais eu de vrai mot
  // de passe à ressaisir) envoie `googleCredential`, un jeton d'identité
  // Google fraîchement obtenu. On ne peut pas savoir laquelle des deux
  // s'applique avant d'avoir chargé l'utilisateur, donc les deux champs
  // restent optionnels ici et la présence requise est vérifiée plus bas.
  password: z.string().min(1).max(1024).optional(),
  googleCredential: z.string().min(1).max(8192).optional(),
});

/**
 * Suppression définitive et immédiate du compte gestionnaire, à sa propre
 * demande — l'exercice du droit à l'effacement (RGPD art. 17) promis par la
 * politique de confidentialité (§8) pour ce rôle-ci. Pour un locataire ou un
 * propriétaire, qui n'ont pas la main sur les données que leur Gestionnaire a
 * saisies à leur sujet, voir anonymiserTenant (tenant.controller.ts) et
 * anonymiserOwner (owner.controller.ts), déclenchées par le Gestionnaire lui-même.
 *
 * Portée (choix explicite du gestionnaire) : TOUT ce qui appartient à
 * l'agence — biens, locataires, propriétaires, contrats, factures,
 * signalements, annonces (+ leurs demandes), états des lieux, messages,
 * journal d'activité, paramètres d'agence, historique des abonnements SaaS —
 * est supprimé sans anonymisation ni conservation, y compris les données
 * comptables : aucune obligation légale de conservation ne s'applique à
 * cette plateforme pour le compte de sa propre agence.
 *
 * Les comptes de connexion "portail" d'un locataire/propriétaire (users liés
 * via tenants.userId / owners.userId) que cette agence était seule à rattacher
 * partent avec elle (voir supprimerCompteGestionnaire) ; un compte encore
 * rattaché à une fiche d'une autre agence est conservé.
 *
 * Confirmation par ressaisie du mot de passe actuel : une action irréversible
 * ne doit pas se contenter d'une simple confirmation textuelle. L'utilisateur
 * est déjà authentifié par JWT ; contrairement à login(), il n'y a ici aucune
 * énumération de compte à craindre, donc pas besoin du hachage à temps
 * constant utilisé là-bas.
 *
 * Cas particulier des comptes créés uniquement via "Se connecter avec
 * Google" (hasPassword = false) : ils n'ont jamais eu de vrai mot de passe
 * (passwordHash y contient un hash bcrypt d'une valeur aléatoire
 * inatteignable, voir loginWithGoogle), donc bcrypt.compare y échouerait
 * TOUJOURS, quel que soit le mot de passe saisi — un gestionnaire dans ce cas
 * ne pourrait jamais supprimer son propre compte. On exige à la place une
 * reconnexion Google fraîche (même vérification que loginWithGoogle), preuve
 * d'identité équivalente au mot de passe pour les autres comptes.
 */
export const deleteMyAccount = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== "MANAGER") throw new ApiError(403, "Réservé aux gestionnaires", "MANAGERS_ONLY");
  // Multi-utilisateurs : seul le PROPRIÉTAIRE de l'agence peut la supprimer,
  // jamais un collaborateur invité (voir users.teamOwnerId) — sans quoi la
  // confirmation ci-dessous porterait de toute façon sur le mot de passe/
  // compte Google du propriétaire (req.user.userId le désigne, pas le
  // collaborateur), que celui-ci ne connaît pas.
  if (req.user.collaboratorId) {
    throw new ApiError(403, "Seul le gestionnaire propriétaire de l'agence peut supprimer ce compte.", "OWNER_ONLY_DELETE_ACCOUNT");
  }
  const body = deleteAccountSchema.parse(req.body);

  const [user] = await db.select().from(users).where(eq(users.id, req.user.userId));
  if (!user) throw new ApiError(404, "Utilisateur introuvable", "USER_NOT_FOUND");

  if (user.hasPassword) {
    if (!body.password) throw new ApiError(400, "Mot de passe requis", "PASSWORD_REQUIRED");
    const valid = await bcrypt.compare(body.password, user.passwordHash);
    if (!valid) throw new ApiError(401, "Mot de passe incorrect", "PASSWORD_INCORRECT");
  } else {
    if (!env.googleClientId) {
      throw new ApiError(503, "La connexion avec Google n'est pas configurée sur ce serveur", "GOOGLE_NOT_CONFIGURED");
    }
    if (!body.googleCredential) throw new ApiError(400, "Confirmation Google requise", "GOOGLE_CONFIRMATION_REQUIRED");

    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: body.googleCredential,
        audience: env.googleClientId,
      });
      payload = ticket.getPayload();
    } catch {
      throw new ApiError(401, "Jeton Google invalide ou expiré", "GOOGLE_TOKEN_INVALID_OR_EXPIRED");
    }

    // payload.sub doit correspondre au googleId DÉJÀ lié à ce compte (et pas
    // seulement être un jeton Google valide pour n'importe quel compte) —
    // sinon quiconque possédant un compte Google pourrait confirmer la
    // suppression du compte d'un autre gestionnaire Google-only.
    if (!payload || !payload.email_verified || payload.sub !== user.googleId) {
      throw new ApiError(401, "Jeton Google invalide", "GOOGLE_TOKEN_INVALID");
    }
  }

  // Résiliation Stripe, suppression en base et nettoyage du stockage : voir
  // supprimerCompteGestionnaire (partagée avec la suppression par l'administration).
  await supprimerCompteGestionnaire(user);

  // Le compte n'existe plus : un cookie encore présent référencerait un
  // userId qu'authenticate ne pourrait plus jamais résoudre.
  clearAuthCookie(res);

  res.status(204).send();
});
