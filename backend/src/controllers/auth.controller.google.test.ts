import { createId } from "@paralleldrive/cuid2";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { OAuth2Client } from "google-auth-library";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import * as emailService from "../services/email.service";
import { users } from "../db/schema";
import { genererCodeTotp } from "../services/totp.service";
import { authHeader, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { hashToken } from "../utils/token";

// google-auth-library est mocké : on ne veut pas dépendre du réseau ni d'un
// vrai jeton Google dans ces tests, seulement du comportement de
// loginWithGoogle une fois le jeton "vérifié". auth.controller.ts n'instancie
// OAuth2Client qu'une seule fois (singleton de module, voir googleClient) —
// on récupère donc ici le verifyIdToken de ce premier (et unique) appel au
// constructeur mocké, déjà survenu au moment où "../app" a été importé
// ci-dessus (résolution des imports ES avant tout code de ce fichier).
vi.mock("google-auth-library", () => {
  const verifyIdToken = vi.fn();
  // Vitest 5 respecte la sémantique réelle de `new` : une implémentation en
  // fléchée (jamais constructible en JS) fait échouer `new OAuth2Client()`
  // avec "is not a constructor". Il faut une vraie fonction/classe ici.
  return {
    OAuth2Client: vi.fn().mockImplementation(function () {
      return { verifyIdToken };
    }),
  };
});

const mockVerifyIdToken = vi.mocked(OAuth2Client).mock.results[0]!.value.verifyIdToken as ReturnType<typeof vi.fn>;

function mockGooglePayload(payload: Record<string, unknown>) {
  mockVerifyIdToken.mockResolvedValue({ getPayload: () => payload });
}

describe("POST /api/auth/google", () => {
  beforeEach(() => {
    // GOOGLE_CLIENT_ID n'est pas renseigné dans l'environnement de test par
    // défaut (voir env.ts) : sans cette valeur, loginWithGoogle répond 503
    // avant même d'appeler verifyIdToken (voir le test dédié plus bas).
    env.googleClientId = "test-google-client-id";
  });

  afterEach(() => {
    mockVerifyIdToken.mockReset();
    env.googleClientId = "";
  });

  it("crée un nouveau compte gestionnaire (essai STARTER 15 jours, email déjà vérifié) à la première connexion Google", async () => {
    mockGooglePayload({
      sub: "google-sub-nouveau",
      email: "nouveau-google@test.local",
      email_verified: true,
    });

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTypeOf("string");
    expect(res.body.user.email).toBe("nouveau-google@test.local");
    expect(res.body.user.role).toBe("MANAGER");
    expect(res.body.user.subscription.isTrialActive).toBe(true);
    // La réponse dit que CETTE connexion a créé le compte : c'est ce qui permet de mesurer l'inscription (Google Analytics, Meta).
    expect(res.body.created).toBe(true);

    const [row] = await testDb.select().from(users).where(eq(users.email, "nouveau-google@test.local"));
    expect(row.googleId).toBe("google-sub-nouveau");
    expect(row.emailVerifiedAt).not.toBeNull();
    expect(row.subscriptionPlan).toBe("STARTER");

    // /me fonctionne avec le token émis, comme pour un login classique.
    const meRes = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${res.body.token}`);
    expect(meRes.status).toBe(200);
  });

  it("ne crée pas de second compte : une deuxième connexion Google avec le même sub retrouve le compte via googleId", async () => {
    mockGooglePayload({ sub: "google-sub-repete", email: "repete@test.local", email_verified: true });
    const first = await request(app).post("/api/auth/google").send({ credential: "tok-1" });
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(true);

    // Même sub, mais adresse email différente à Google (ex. l'utilisateur a
    // changé d'adresse principale côté Google) : le compte doit être retrouvé
    // par googleId, pas recréé.
    mockGooglePayload({ sub: "google-sub-repete", email: "autre-adresse@test.local", email_verified: true });
    const second = await request(app).post("/api/auth/google").send({ credential: "tok-2" });
    expect(second.status).toBe(200);
    expect(second.body.user.id).toBe(first.body.user.id);
    expect(second.body.user.email).toBe("repete@test.local");
    // Une reconnexion n'est pas une inscription : l'indicateur est ABSENT (et non « faux »), pour que rien ne la compte deux fois.
    expect(second.body).not.toHaveProperty("created");

    const comptes = await testDb.select().from(users).where(eq(users.googleId, "google-sub-repete"));
    expect(comptes).toHaveLength(1);
  });

  it("associe googleId à un compte gestionnaire existant (créé par email/mot de passe) et confirme son email si nécessaire", async () => {
    const manager = await createManager({ email: "gestionnaire-existant@test.local", emailVerifiedAt: null });

    mockGooglePayload({
      sub: "google-sub-liaison",
      email: "gestionnaire-existant@test.local",
      email_verified: true,
    });

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(manager.id);
    // Lier Google à un compte qui existait déjà (créé par e-mail) n'est pas une nouvelle inscription : elle a déjà été comptée.
    expect(res.body).not.toHaveProperty("created");

    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row.googleId).toBe("google-sub-liaison");
    // L'inscription initiale n'avait jamais été confirmée (emailVerifiedAt:
    // null) : la preuve Google équivaut à cette confirmation.
    expect(row.emailVerifiedAt).not.toBeNull();
  });

  /**
   * Régression : un compte peut lier Google ET avoir un mot de passe. La 2FA
   * activée par ce mot de passe protégeait la connexion par /login, mais pas
   * /google — un jeton Google valide suffisait à se connecter sans jamais
   * passer par le second facteur. Google atteste l'adresse email, pas le
   * second facteur propre à ce Service.
   */
  /**
   * Audit de sécurité : un compte déjà lié à un compte Google ne doit pas être repris par un AUTRE compte Google portant la même
   * adresse (adresse d'entreprise réattribuée, compte Google recréé). Google atteste l'adresse, pas que son détenteur actuel est
   * le titulaire du compte d'ici.
   */
  it("refuse un autre compte Google (autre sub) portant l'adresse d'un compte déjà lié, sans écraser la liaison", async () => {
    const manager = await createManager({ email: "recycle@test.local" });
    await testDb.update(users).set({ googleId: "google-sub-titulaire" }).where(eq(users.id, manager.id));
    mockGooglePayload({ sub: "google-sub-nouveau-detenteur", email: "recycle@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").send({ credential: "jeton-google" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("GOOGLE_TOKEN_INVALID");
    expect(res.headers["set-cookie"]).toBeUndefined();
    const [apres] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(apres.googleId).toBe("google-sub-titulaire");
  });

  it("laisse le titulaire (même sub) se reconnecter, et lie un compte jamais lié", async () => {
    const lie = await createManager({ email: "lie@test.local" });
    await testDb.update(users).set({ googleId: "google-sub-lie" }).where(eq(users.id, lie.id));
    mockGooglePayload({ sub: "google-sub-lie", email: "lie@test.local", email_verified: true });
    expect((await request(app).post("/api/auth/google").send({ credential: "jeton-google" })).status).toBe(200);

    const neuf = await createManager({ email: "jamais-lie@test.local" });
    mockGooglePayload({ sub: "google-sub-premiere-liaison", email: "jamais-lie@test.local", email_verified: true });
    expect((await request(app).post("/api/auth/google").send({ credential: "jeton-google" })).status).toBe(200);
    const [apres] = await testDb.select().from(users).where(eq(users.id, neuf.id));
    expect(apres.googleId).toBe("google-sub-premiere-liaison");
  });

  it("exige la 2FA même en passant par Google, pour un compte qui l'a activée", async () => {
    const manager = await createManager({ email: "google-2fa@test.local", googleId: "google-sub-2fa" });

    const setupRes = await request(app).post("/api/auth/2fa/setup").set(authHeader(tokenFor(manager)));
    const code = await genererCodeTotp(setupRes.body.secret);
    await request(app).post("/api/auth/2fa/confirm").set(authHeader(tokenFor(manager))).send({ code });

    mockGooglePayload({ sub: "google-sub-2fa", email: "google-2fa@test.local", email_verified: true });
    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(200);
    expect(res.body.twoFactorRequired).toBe(true);
    expect(res.body.pendingToken).toBeDefined();
    expect(res.body.token).toBeUndefined();
  });

  it("refuse la connexion Google pour un compte existant qui n'est pas un compte gestionnaire", async () => {
    // Compte "portail" (role TENANT) créé directement en base, avec la même
    // adresse que le compte Google du test — même principe qu'un compte
    // locataire réel invité par un gestionnaire.
    const passwordHash = await bcrypt.hash("Password123!", 10);
    await testDb.insert(users).values({
      email: "locataire-google@test.local",
      passwordHash,
      role: "TENANT",
      emailVerifiedAt: new Date(),
    });

    mockGooglePayload({ sub: "google-sub-locataire", email: "locataire-google@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("GOOGLE_LOGIN_WRONG_ROLE");
  });

  it("refuse un jeton Google dont l'email n'est pas vérifié", async () => {
    mockGooglePayload({ sub: "google-sub-non-verifie", email: "non-verifie@test.local", email_verified: false });

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(403);
  });

  it("refuse un jeton Google invalide ou expiré (verifyIdToken rejette)", async () => {
    mockVerifyIdToken.mockRejectedValue(new Error("Token used too late"));

    const res = await request(app).post("/api/auth/google").send({ credential: "jeton-invalide" });

    expect(res.status).toBe(401);
  });

  it("répond 503 tant que GOOGLE_CLIENT_ID n'est pas configuré côté serveur", async () => {
    env.googleClientId = "";
    mockGooglePayload({ sub: "peu-importe", email: "peu-importe@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });

    expect(res.status).toBe(503);
    expect(mockVerifyIdToken).not.toHaveBeenCalled();
  });
});

/**
 * Parrainage : un filleul qui s'inscrit avec Google, depuis un lien de parrainage, doit rapporter ses jours à son
 * parrain comme celui qui s'inscrit par email. Google atteste déjà l'adresse : la récompense est accordée à la création
 * du compte, sans attendre une confirmation par email qui n'existe pas dans ce parcours.
 */
describe("POST /api/auth/google — parrainage", () => {
  beforeEach(() => {
    env.googleClientId = "test-google-client-id";
  });
  afterEach(() => {
    mockVerifyIdToken.mockReset();
    env.googleClientId = "";
  });

  const payload = (sub: string) => ({ sub, email: `${sub}@test.local`, email_verified: true });

  it("rattache le nouveau compte à son parrain et lui offre ses jours dès la création", async () => {
    const trialEndsAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const parrain = await createManager({ subscriptionStatus: "TRIAL", trialEndsAt, referralCode: "ABCD1234" });
    mockGooglePayload(payload("filleul-google"));

    const res = await request(app).post("/api/auth/google").send({ credential: "fake-id-token", referralCode: "abcd1234" });

    expect(res.status).toBe(200);
    const [filleul] = await testDb.select().from(users).where(eq(users.email, "filleul-google@test.local"));
    expect(filleul.referredByUserId).toBe(parrain.id);
    expect(filleul.referralRewardGrantedAt).not.toBeNull();
    const [apres] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(new Date(apres.trialEndsAt as Date).getTime() - trialEndsAt.getTime()).toBe(15 * 24 * 60 * 60 * 1000);
  });

  it("ignore en silence un code inconnu ou celui d'un collaborateur, et ne l'applique jamais à un compte déjà existant", async () => {
    const parrain = await createManager({ referralCode: "ZZZZ9999" });
    const avant = new Date(parrain.trialEndsAt as Date).getTime();
    mockGooglePayload(payload("sans-parrain"));

    const inconnu = await request(app).post("/api/auth/google").send({ credential: "t", referralCode: "INCONNU1" });
    expect(inconnu.status).toBe(200);
    const [sansParrain] = await testDb.select().from(users).where(eq(users.email, "sans-parrain@test.local"));
    expect(sansParrain.referredByUserId).toBeNull();

    // Un compte qui existe déjà ne peut pas se « parrainer » après coup en se reconnectant avec un code.
    const existant = await createManager({ email: "existant@test.local" });
    mockGooglePayload({ sub: "sub-existant", email: existant.email, email_verified: true });
    await request(app).post("/api/auth/google").send({ credential: "t", referralCode: "ZZZZ9999" });
    const [inchange] = await testDb.select().from(users).where(eq(users.id, existant.id));
    expect(inchange.referredByUserId).toBeNull();
    const [parrainApres] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(new Date(parrainApres.trialEndsAt as Date).getTime()).toBe(avant);
  });
});

/**
 * Un gestionnaire créé uniquement via "Se connecter avec Google" n'a jamais eu
 * de vrai mot de passe (voir loginWithGoogle : passwordHash y contient un hash
 * bcrypt d'une valeur aléatoire inatteignable). deleteMyAccount doit donc lui
 * demander une reconnexion Google fraîche plutôt qu'un mot de passe qu'il ne
 * pourrait jamais fournir.
 */
describe("DELETE /api/auth/account — comptes Google-only (sans mot de passe réel)", () => {
  beforeEach(() => {
    env.googleClientId = "test-google-client-id";
  });

  afterEach(() => {
    mockVerifyIdToken.mockReset();
    env.googleClientId = "";
  });

  async function createGoogleOnlyManager(overrides: Partial<typeof users.$inferInsert> = {}) {
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
    const [user] = await testDb
      .insert(users)
      .values({
        email: `google-manager-${createId()}@test.local`,
        passwordHash,
        googleId: `google-sub-${createId()}`,
        hasPassword: false,
        role: "MANAGER",
        emailVerifiedAt: new Date(),
        ...overrides,
      })
      .returning();
    return user;
  }

  it("refuse la suppression sans confirmation Google (aucun mot de passe attendu pour ce compte)", async () => {
    const manager = await createGoogleOnlyManager();
    const token = tokenFor(manager);

    const res = await request(app).delete("/api/auth/account").set(authHeader(token)).send({});

    expect(res.status).toBe(400);
    expect(mockVerifyIdToken).not.toHaveBeenCalled();
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row).toBeDefined();
  });

  it("refuse un jeton Google invalide ou expiré", async () => {
    const manager = await createGoogleOnlyManager();
    const token = tokenFor(manager);
    mockVerifyIdToken.mockRejectedValue(new Error("Token used too late"));

    const res = await request(app)
      .delete("/api/auth/account")
      .set(authHeader(token))
      .send({ googleCredential: "jeton-invalide" });

    expect(res.status).toBe(401);
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row).toBeDefined();
  });

  it("refuse un jeton Google valide mais qui ne correspond pas au googleId lié à ce compte", async () => {
    const manager = await createGoogleOnlyManager({ googleId: "google-sub-du-compte" });
    const token = tokenFor(manager);
    mockGooglePayload({ sub: "google-sub-dun-autre-compte", email: manager.email, email_verified: true });

    const res = await request(app)
      .delete("/api/auth/account")
      .set(authHeader(token))
      .send({ googleCredential: "jeton-dun-autre-compte" });

    expect(res.status).toBe(401);
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row).toBeDefined();
  });

  it("supprime définitivement le compte quand le jeton Google fraîchement fourni correspond au googleId lié", async () => {
    const manager = await createGoogleOnlyManager({ googleId: "google-sub-suppression" });
    const token = tokenFor(manager);
    mockGooglePayload({ sub: "google-sub-suppression", email: manager.email, email_verified: true });

    const res = await request(app)
      .delete("/api/auth/account")
      .set(authHeader(token))
      .send({ googleCredential: "jeton-valide" });

    expect(res.status).toBe(204);
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row).toBeUndefined();
  });

  it("un compte Google-only qui se définit un vrai mot de passe via resetPassword peut ensuite confirmer par mot de passe", async () => {
    const manager = await createGoogleOnlyManager({ googleId: "google-sub-mdp-defini" });

    const rawToken = crypto.randomBytes(32).toString("hex");
    await testDb
      .update(users)
      .set({
        resetPasswordTokenHash: hashToken(rawToken),
        resetPasswordExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      .where(eq(users.id, manager.id));

    const resetRes = await request(app)
      .post("/api/auth/reset-password")
      .send({ token: rawToken, password: "NouveauMotDePasse123!" });
    expect(resetRes.status).toBe(200);

    const [updated] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(updated.hasPassword).toBe(true);

    // Réinitialiser son mot de passe ferme les sessions ouvertes (voir
    // users.tokenVersion) : le jeton d'avant ne vaut plus rien, exactement
    // comme pour l'utilisateur réel, qui doit se reconnecter avec son nouveau
    // mot de passe. C'est ce jeton-là que la suite du test doit employer.
    const connexion = await request(app)
      .post("/api/auth/login")
      .send({ email: manager.email, password: "NouveauMotDePasse123!" });
    expect(connexion.status).toBe(200);

    const res = await request(app)
      .delete("/api/auth/account")
      .set(authHeader(connexion.body.token))
      .send({ password: "NouveauMotDePasse123!" });

    expect(res.status).toBe(204);
    expect(mockVerifyIdToken).not.toHaveBeenCalled();
  });
});

/**
 * Régression (pré-détournement de compte) : quelqu'un s'inscrit avec l'adresse d'une autre personne et un mot
 * de passe qu'il connaît. Le compte reste non confirmé (le lien part dans la boîte de la victime). Quand la
 * victime vient plus tard « Se connecter avec Google », le compte était lié et marqué confirmé — mais le mot
 * de passe de l'inscripteur restait valable : il pouvait alors se connecter par /login à un compte devenu
 * celui de la victime, et y retrouver tout ce qu'elle y saisissait. Google prouve la possession de l'ADRESSE,
 * il ne valide pas un mot de passe choisi AVANT cette preuve.
 */
describe("POST /api/auth/google — compte jamais confirmé (pré-détournement)", () => {
  beforeEach(() => {
    env.googleClientId = "test-google-client-id";
  });

  afterEach(() => {
    mockVerifyIdToken.mockReset();
    env.googleClientId = "";
  });

  async function compteNonConfirme() {
    const manager = await createManager({
      email: "victime@test.local",
      emailVerifiedAt: null,
      emailVerificationTokenHash: hashToken("lien-envoye-a-la-victime"),
      emailVerificationExpiresAt: new Date(Date.now() + 3600_000),
    });
    mockGooglePayload({ sub: "google-sub-victime", email: "victime@test.local", email_verified: true });
    return manager;
  }

  it("rend caduc le mot de passe posé avant la preuve Google", async () => {
    const manager = await compteNonConfirme();
    const ancienJeton = tokenFor(manager);

    const google = await request(app).post("/api/auth/google").send({ credential: "fake-id-token" });
    expect(google.status).toBe(200);

    // Le mot de passe de l'inscripteur ne fonctionne plus.
    const login = await request(app).post("/api/auth/login").send({ email: "victime@test.local", password: "Password123!" });
    expect(login.status).toBe(401);

    // Le jeton émis avant la liaison est révoqué.
    const apres = await request(app).get("/api/auth/me").set(authHeader(ancienJeton));
    expect(apres.status).toBe(401);

    // La victime, elle, est bien connectée ; le compte n'a plus de mot de passe (Google seul).
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row.hasPassword).toBe(false);
    expect(row.googleId).toBe("google-sub-victime");
    expect(row.emailVerifiedAt).not.toBeNull();
    const me = await request(app).get("/api/auth/me").set(authHeader(google.body.token));
    expect(me.status).toBe(200);
  });

  it("invalide aussi le lien de confirmation et les demandes de réinitialisation déjà émis", async () => {
    const manager = await compteNonConfirme();
    await testDb
      .update(users)
      .set({ resetPasswordTokenHash: hashToken("reset-demande-avant"), resetPasswordExpiresAt: new Date(Date.now() + 3600_000) })
      .where(eq(users.id, manager.id));

    await request(app).post("/api/auth/google").send({ credential: "fake-id-token" }).expect(200);

    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row.emailVerificationTokenHash).toBeNull();
    expect(row.resetPasswordTokenHash).toBeNull();
    const reset = await request(app).post("/api/auth/reset-password").send({ token: "reset-demande-avant", password: "NouveauPass123!" });
    expect(reset.status).toBe(400);
  });

  it("ne touche pas au mot de passe d'un compte DÉJÀ confirmé qui lie Google", async () => {
    const manager = await createManager({ email: "legitime@test.local" });
    mockGooglePayload({ sub: "google-sub-legitime", email: "legitime@test.local", email_verified: true });

    await request(app).post("/api/auth/google").send({ credential: "fake-id-token" }).expect(200);

    const login = await request(app).post("/api/auth/login").send({ email: "legitime@test.local", password: "Password123!" });
    expect(login.status).toBe(200);
    const [row] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect(row.hasPassword).toBe(true);
  });
});

/**
 * Un compte créé par Google n'a pas de mail de confirmation (Google certifie l'adresse) : un mail de
 * BIENVENUE lui dit que son compte existe, ce que l'essai comprend et par où commencer. Il part à la
 * création du compte seulement — jamais à une reconnexion ni à la liaison d'un compte déjà existant —
 * et son échec ne doit jamais empêcher la connexion.
 */
describe("POST /api/auth/google — email de bienvenue", () => {
  beforeEach(() => {
    env.googleClientId = "test-google-client-id";
  });

  afterEach(() => {
    mockVerifyIdToken.mockReset();
    env.googleClientId = "";
    vi.restoreAllMocks();
  });

  it("envoie un email de bienvenue au nouveau compte, une seule fois", async () => {
    const envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    mockGooglePayload({ sub: "google-sub-bienvenue", email: "bienvenue@test.local", email_verified: true });

    const premiere = await request(app).post("/api/auth/google").send({ credential: "tok-1" });
    expect(premiere.status).toBe(200);

    expect(envoi).toHaveBeenCalledTimes(1);
    const [destinataire, sujet, html] = envoi.mock.calls[0];
    expect(destinataire).toBe("bienvenue@test.local");
    expect(sujet).toContain("Bienvenue");
    expect(html).toContain("15 jours");
    expect(html).toContain(env.frontendUrl);

    // Reconnexion du même compte : aucun second email.
    const seconde = await request(app).post("/api/auth/google").send({ credential: "tok-2" });
    expect(seconde.status).toBe(200);
    expect(envoi).toHaveBeenCalledTimes(1);
  });

  it("l'email de bienvenue suit la langue de la requête (Accept-Language)", async () => {
    const envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    mockGooglePayload({ sub: "google-sub-bienvenue-en", email: "welcome-en@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").set("Accept-Language", "en").send({ credential: "tok-en" });

    expect(res.status).toBe(200);
    expect(envoi).toHaveBeenCalledTimes(1);
    const [, sujet, html] = envoi.mock.calls[0];
    expect(sujet).toContain("Welcome to ImmoPlatform Pro");
    expect(html).toContain("15-day free trial");
  });

  it("le compte créé par Google enregistre la langue de l'interface ; une reconnexion la met à jour", async () => {
    vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    mockGooglePayload({ sub: "google-sub-langue", email: "langue-google@test.local", email_verified: true });

    await request(app).post("/api/auth/google").set("Accept-Language", "es").send({ credential: "tok-1" });
    const lire = async () => (await testDb.select().from(users).where(eq(users.email, "langue-google@test.local")))[0].language;
    expect(await lire()).toBe("es");

    await request(app).post("/api/auth/google").set("Accept-Language", "pt").send({ credential: "tok-2" });
    expect(await lire()).toBe("pt");

    // Une requête qui ne demande aucune langue ne l'écrase pas.
    await request(app).post("/api/auth/google").send({ credential: "tok-3" });
    expect(await lire()).toBe("pt");
  });

  it("n'en envoie pas quand Google se lie à un compte déjà existant", async () => {
    const envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    await createManager({ email: "deja-inscrit@test.local" });
    mockGooglePayload({ sub: "google-sub-liaison-bienvenue", email: "deja-inscrit@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").send({ credential: "tok" });

    expect(res.status).toBe(200);
    expect(envoi).not.toHaveBeenCalled();
  });

  it("n'empêche pas la connexion si l'envoi échoue", async () => {
    vi.spyOn(emailService, "sendEmail").mockRejectedValue(new Error("SMTP indisponible"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockGooglePayload({ sub: "google-sub-smtp-down", email: "smtp-down@test.local", email_verified: true });

    const res = await request(app).post("/api/auth/google").send({ credential: "tok" });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTypeOf("string");
  });
});
