import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { Request, Response } from "express";
import { env } from "../config/env";
import { db } from "../db/client";
import { invoices, platformSubscriptions, users } from "../db/schema";
import { ETATS_MODIFIABLES } from "./invoice.controller";
import { signalerEchecPrelevement } from "../services/echecPrelevement.service";
import { solderEnLigne } from "../services/paiementEnLigne.service";
import { signalerAbonnementNonRapproche, signalerPaiementNonRapproche } from "../services/paiementNonRapproche.service";
import { sendPaymentReceiptEmail } from "../services/receipt.service";
import { signalerRemboursementOuLitige, traiterLitigeAbonnement, traiterRemboursementAbonnement } from "../services/remboursementPaiement.service";
import { resteDu } from "../utils/montants";
import { depuisPlusPetiteUnite, montantEncaisseParLePrestataire } from "../services/payment.service";
import {
  activateSubscriptionRecord,
  expireStripeSubscription,
  renewSubscriptionFromStripeInvoice,
} from "../services/subscriptionActivation.service";
import { asyncHandler } from "../utils/asyncHandler";

/** Tolérance d'horloge acceptée entre l'émission de l'événement et sa réception. */
const FENETRE_SECONDES = 5 * 60;

interface SessionCheckout {
  id?: string;
  payment_status?: string;
  amount_total?: number;
  currency?: string;
  client_reference_id?: string | null;
  metadata?: { reference?: string };
  /** Présents seulement pour une session créée en mode "subscription" (renouvellement automatique réel). */
  customer?: string | null;
  subscription?: string | null;
}

/** Facture Stripe (objet "invoice") — reçue sur chaque cycle de renouvellement d'un abonnement réel. */
interface StripeInvoice {
  id?: string;
  subscription?: string | null;
  amount_paid?: number;
  currency?: string;
  // "subscription_create" pour la toute première facture (déjà traitée via
  // checkout.session.completed ci-dessous) ; "subscription_cycle" pour
  // chaque renouvellement automatique suivant — le seul cas qui nous
  // intéresse ici.
  billing_reason?: string;
  /**
   * Versions d'API récentes de Stripe (2025-03-31 et suivantes) : `subscription` n'existe plus sur la facture,
   * l'abonnement se lit ici. Voir `abonnementDeLaFacture`.
   */
  parent?: { subscription_details?: { subscription?: string | null } | null } | null;
  /** Présents sur `invoice.payment_failed` : numéro de l'essai, prochain essai automatique (timestamp, ou null). */
  attempt_count?: number;
  next_payment_attempt?: number | null;
  amount_due?: number;
}

/** Débit Stripe (objet "charge") — reçu sur `charge.refunded`. */
interface StripeCharge {
  id?: string;
  payment_intent?: string | null;
  /** Total remboursé jusqu'ici, en plus petite unité de la devise (cumulatif en cas de remboursements partiels). */
  amount_refunded?: number;
  /** Montant du débit, en plus petite unité de la devise. */
  amount?: number;
  /** Stripe l'indique lui-même : le débit est remboursé en totalité. */
  refunded?: boolean;
  /** Client Stripe du débit (présent pour un abonnement) : voir traiterRemboursementAbonnement. */
  customer?: string | null;
  currency?: string;
}

/** Contestation d'un paiement auprès de la banque du client — reçu sur `charge.dispute.created`. */
interface StripeDispute {
  id?: string;
  /** Le débit contesté (`ch_…`) : par son client, on retrouve le compte d'un abonnement. */
  charge?: string | null;
  payment_intent?: string | null;
  amount?: number;
  currency?: string;
  reason?: string;
  evidence_details?: { due_by?: number | null };
}

/** Objet "subscription" Stripe — reçu quand un abonnement cesse d'exister côté Stripe. */
interface StripeSubscriptionObject {
  id?: string;
}

/**
 * Webhook Stripe : confirmation asynchrone d'un paiement par carte.
 *
 * Route volontairement publique (pas de JWT) — Stripe ne peut pas s'authentifier
 * avec notre système de connexion. La sécurité repose entièrement sur la
 * vérification de l'en-tête `Stripe-Signature` ci-dessous : sans elle,
 * n'importe qui pourrait appeler cette URL pour marquer une facture payée sans
 * avoir rien réglé. Même raisonnement que le hash de l'IPN PayDunya.
 *
 * Le corps doit arriver BRUT (voir le montage express.raw dans app.ts) : la
 * signature porte sur les octets exacts envoyés par Stripe. Un corps
 * re-sérialisé après analyse JSON ne redonne pas la même empreinte.
 */
export const handleStripeWebhook = asyncHandler(async (req: Request, res: Response) => {
  const corpsBrut = Buffer.isBuffer(req.body) ? (req.body as Buffer) : null;

  if (!corpsBrut) {
    console.warn("[stripe] Webhook reçu sans corps brut — vérifier le montage express.raw.");
    return res.status(400).json({ error: "Requête invalide" });
  }

  if (!signatureValide(corpsBrut, req.header("stripe-signature"))) {
    console.warn("[stripe] Webhook rejeté : signature invalide ou expirée.");
    return res.status(401).json({ error: "Signature invalide" });
  }

  const evenement = analyser(corpsBrut);
  if (!evenement) {
    console.warn("[stripe] Webhook authentique mais corps illisible.");
    return res.status(400).json({ error: "Requête invalide" });
  }

  // Stripe envoie des dizaines de types d'événements ; seuls ceux liés au
  // paiement ponctuel et au renouvellement automatique réel nous intéressent.
  // On répond 200 aux autres, sinon Stripe les rejouerait indéfiniment.
  if (evenement.type === "invoice.paid") {
    await traiterFactureRenouvellement((evenement.data?.object ?? {}) as StripeInvoice);
    return res.json({ received: true });
  }

  if (evenement.type === "invoice.payment_failed") {
    await traiterEchecPrelevement((evenement.data?.object ?? {}) as StripeInvoice);
    return res.json({ received: true });
  }

  if (evenement.type === "charge.refunded") {
    const debit = (evenement.data?.object ?? {}) as StripeCharge;
    // Un client Stripe connu d'un compte = un paiement d'ABONNEMENT à la plateforme (traité à part : un remboursement total
    // résilie l'abonnement et coupe l'accès). Sinon, c'est le chemin des loyers : on signale, sans rien modifier.
    const abonnementTraite =
      debit.id && debit.customer && typeof debit.amount_refunded === "number"
        ? await traiterRemboursementAbonnement({
            referenceStripe: debit.id,
            client: debit.customer,
            montantRembourse: debit.amount_refunded,
            montantDebit: debit.amount,
            rembourseTotalement: debit.refunded,
            devise: debit.currency ?? "",
          })
        : false;
    if (!abonnementTraite && debit.id && debit.payment_intent && typeof debit.amount_refunded === "number") {
      await signalerRemboursementOuLitige({
        nature: "REMBOURSEMENT",
        referenceStripe: debit.id,
        paymentIntent: debit.payment_intent,
        montantBrut: debit.amount_refunded,
        montantDebit: debit.amount,
        rembourseTotalement: debit.refunded,
        devise: debit.currency ?? "",
      });
    }
    return res.json({ received: true });
  }

  if (evenement.type === "charge.dispute.created") {
    const litige = (evenement.data?.object ?? {}) as StripeDispute;
    // Un débit dont le client est celui d'un compte = un paiement d'ABONNEMENT à la plateforme (résilié et accès coupé, voir
    // traiterLitigeAbonnement). Sinon, c'est le chemin des loyers : on signale, sans rien modifier.
    const abonnementTraite =
      litige.id && litige.charge && typeof litige.amount === "number"
        ? await traiterLitigeAbonnement({
            referenceStripe: litige.id,
            debit: litige.charge,
            montantBrut: litige.amount,
            devise: litige.currency ?? "",
            motif: litige.reason ?? null,
            reponseAvant: typeof litige.evidence_details?.due_by === "number" ? new Date(litige.evidence_details.due_by * 1000) : null,
          })
        : false;
    if (!abonnementTraite && litige.id && litige.payment_intent && typeof litige.amount === "number") {
      await signalerRemboursementOuLitige({
        nature: "LITIGE",
        referenceStripe: litige.id,
        paymentIntent: litige.payment_intent,
        montantBrut: litige.amount,
        devise: litige.currency ?? "",
        motif: litige.reason ?? null,
        reponseAvant: typeof litige.evidence_details?.due_by === "number" ? new Date(litige.evidence_details.due_by * 1000) : null,
      });
    }
    return res.json({ received: true });
  }

  if (evenement.type === "customer.subscription.deleted") {
    const abonnementStripe = (evenement.data?.object ?? {}) as StripeSubscriptionObject;
    if (abonnementStripe.id) await expireStripeSubscription(abonnementStripe.id);
    return res.json({ received: true });
  }

  // `async_payment_succeeded` : un moyen de paiement à confirmation différée (prélèvement SEPA…) laisse
  // la session « completed » mais « unpaid » ; l'argent n'arrive que plus tard, annoncé par cet événement — dont
  // l'objet est la même session, désormais « paid ». Sans lui, le locataire avait payé et la facture restait due.
  if (evenement.type !== "checkout.session.completed" && evenement.type !== "checkout.session.async_payment_succeeded") {
    return res.json({ received: true });
  }

  const session = (evenement.data?.object ?? {}) as SessionCheckout;
  const sessionId = session.id;
  const notreReference = session.client_reference_id || session.metadata?.reference;

  if (!sessionId || !notreReference) {
    console.warn("[stripe] Événement authentique mais incomplet (session ou référence manquante).");
    return res.json({ received: true });
  }

  // Une session peut être « completed » sans être réglée (paiement différé,
  // échec au dernier moment). Seul payment_status fait foi.
  if (session.payment_status !== "paid") {
    console.log(`[stripe] Session ${sessionId} : payment_status '${session.payment_status}', aucune mise à jour.`);
    return res.json({ received: true });
  }

  // La signature prouve que l'appel vient de Stripe, jamais que le montant
  // réglé correspond à ce qui était dû. On compare donc toujours — même
  // précaution que pour l'IPN PayDunya.
  const devise = (session.currency ?? "").toUpperCase();
  const montantPaye =
    typeof session.amount_total === "number" ? depuisPlusPetiteUnite(session.amount_total, devise) : NaN;

  if (notreReference.startsWith("sub_")) {
    const [abonnement] = await db
      .select()
      .from(platformSubscriptions)
      .where(eq(platformSubscriptions.paymentRef, sessionId));

    if (!abonnement) {
      console.warn(`[stripe] Abonnement introuvable pour la session ${sessionId}`);
      await signalerAbonnementNonRapproche({ prestataire: "STRIPE", referencePrestataire: sessionId, montant: montantPaye, raison: "abonnement introuvable pour cette session" });
    } else if (!montantCorrespond(montantPaye, abonnement.amount)) {
      console.warn(
        `[stripe] Webhook rejeté pour l'abonnement ${abonnement.id} : montant confirmé (${montantPaye}) ≠ montant attendu (${abonnement.amount}).`
      );
      await signalerAbonnementNonRapproche({ prestataire: "STRIPE", referencePrestataire: sessionId, montant: montantPaye, raison: "montant différent de l'abonnement attendu" });
    } else {
      // Idempotent : un abonnement déjà PAID est renvoyé tel quel. Stripe
      // rejoue ses webhooks en cas de doute, et un double clic ne doit pas
      // prolonger l'abonnement deux fois.
      await activateSubscriptionRecord(abonnement.id);

      // Renouvellement automatique réel (session créée en mode
      // "subscription", voir payment.service.ts::initiateStripePayment) :
      // Stripe renvoie alors un Customer et une Subscription, qu'on
      // rattache au compte pour pouvoir les résilier plus tard
      // (cancelSubscription) et reconnaître ses renouvellements
      // (traiterFactureRenouvellement ci-dessous).
      if (session.customer && session.subscription && abonnement.userId) {
        await db
          .update(users)
          .set({ stripeCustomerId: session.customer, stripeSubscriptionId: session.subscription })
          .where(eq(users.id, abonnement.userId));
      }
    }
  } else {
    // Rapprochement restreint aux factures réglées PAR STRIPE : paymentRef
    // sert aussi de référence libre pour les encaissements saisis à la main
    // par le gestionnaire, et n'a aucune contrainte d'unicité. Sans ce filtre,
    // la confirmation d'un paiement pouvait solder la mauvaise facture —
    // quittance légale émise pour un loyer non réglé, pendant que celle
    // réellement payée restait due.
    const [facture] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.paymentRef, sessionId), eq(invoices.paymentMethod, "STRIPE")));

    // Un paiement réellement encaissé par Stripe que la facture ne peut plus recevoir ne doit pas disparaître en
    // silence : le gestionnaire est prévenu (voir paiementNonRapproche.service.ts) pour rembourser ou régulariser.
    const signaler = (raison: string) =>
      signalerPaiementNonRapproche({
        prestataire: "STRIPE",
        referenceFacture: notreReference,
        referencePrestataire: sessionId,
        montant: Number.isFinite(montantPaye) ? montantPaye : 0,
        devise,
        raison,
      });

    if (!facture) {
      console.warn(`[stripe] Facture introuvable pour la session ${sessionId}`);
      await signaler("la facture ne porte plus cette session de paiement : elle a été réglée autrement ou un autre paiement a été lancé depuis");
    } else if (facture.status === "PAID") {
      // Rejeu de la livraison qui a soldé la facture (la session en est la référence) : rien à faire.
      console.log(`[stripe] Facture ${facture.id} déjà réglée, rien à faire.`);
    } else if (!ETATS_MODIFIABLES.includes(facture.status as (typeof ETATS_MODIFIABLES)[number])) {
      // Régression corrigée : une facture CANCELLED tombait dans le `else` suivant et repassait PAID.
      // Stripe rejoue ses webhooks (doute réseau, redémarrage) — un paiement
      // confirmé APRÈS l'annulation d'une facture (contrat résilié pendant
      // qu'un paiement était en cours, ou simple rejeu tardif) ne doit jamais
      // ressusciter une facture que le gestionnaire a explicitement annulée.
      console.warn(
        `[stripe] Facture ${facture.id} dans un état non modifiable (${facture.status}) : confirmation de paiement ignorée.`
      );
      await signaler("la facture a été annulée");
    } else if (!montantCorrespond(montantPaye, montantEncaisseParLePrestataire(resteDu(facture), devise))) {
      console.warn(
        `[stripe] Webhook rejeté pour la facture ${facture.id} : montant confirmé (${montantPaye}) ≠ montant attendu (${montantEncaisseParLePrestataire(resteDu(facture), devise)}).`
      );
      await signaler("le montant payé ne correspond plus au reste dû, qui a changé depuis le début du paiement");
    } else {
      // Condition de statut portée par le WHERE, et pas seulement par le
      // garde lu plus haut : entre le SELECT et cet UPDATE, la facture a pu
      // être annulée par le gestionnaire ou déjà soldée par une autre
      // livraison du même événement (Stripe rejoue, et la plateforme tourne
      // sur plusieurs instances). Sans elle, deux livraisons simultanées
      // écrivaient toutes deux et envoyaient chacune une quittance — un
      // document légal, en double, pour un seul loyer. C'est la forme
      // qu'emploie déjà tout le reste du projet (invoice.controller.ts).
      // Le paiement couvre le RESTE DÛ (voir paiementEnLigne.service.ts) : il est
      // enregistré comme un encaissement, puis la facture est soldée. La
      // transaction à ligne verrouillée remplace le WHERE conditionnel d'avant.
      const misAJour = await solderEnLigne(facture.id, { methode: "STRIPE" });
      if (misAJour) {
        await sendPaymentReceiptEmail(misAJour.id).catch((err) =>
          console.error("[stripe] Échec de l'envoi de la quittance après confirmation:", err)
        );
      }
    }
  }

  res.json({ received: true });
});

/**
 * Traite une facture Stripe de renouvellement automatique (`invoice.paid`).
 * Ignore silencieusement tout ce qui n'est pas un cycle de reconduction
 * (`billing_reason !== "subscription_cycle"`, facture sans `subscription`,
 * ou événement incomplet) — la toute première facture d'un abonnement est
 * déjà traitée via `checkout.session.completed` ci-dessus.
 */
async function traiterFactureRenouvellement(facture: StripeInvoice): Promise<void> {
  if (facture.billing_reason !== "subscription_cycle" || !facture.id) return;
  const abonnement = abonnementDeLaFacture(facture);
  if (!abonnement) {
    // Pas d'abonnement lisible sur une facture de renouvellement : le dire, plutôt que d'ignorer en silence un
    // prélèvement dont l'accès ne sera jamais prolongé.
    console.warn(`[stripe] Facture de renouvellement ${facture.id} sans abonnement lisible, ignorée.`);
    return;
  }

  const devise = (facture.currency ?? "").toUpperCase();
  const montantPaye = typeof facture.amount_paid === "number" ? depuisPlusPetiteUnite(facture.amount_paid, devise) : NaN;
  if (!Number.isFinite(montantPaye)) {
    console.warn(`[stripe] Facture de renouvellement ${facture.id} sans montant exploitable, ignorée.`);
    return;
  }

  const resultat = await renewSubscriptionFromStripeInvoice({
    stripeSubscriptionId: abonnement,
    stripeInvoiceId: facture.id,
    montantPaye,
    devise,
  });
  if (!resultat) {
    console.warn(`[stripe] Renouvellement non appliqué pour la facture ${facture.id} (abonnement introuvable ou montant/devise incohérents).`);
    await signalerAbonnementNonRapproche({ prestataire: "STRIPE", referencePrestataire: facture.id, montant: montantPaye, raison: "renouvellement non appliqué (abonnement introuvable ou montant/devise incohérents)" });
  }
}

/**
 * Traite l'échec du prélèvement d'un renouvellement automatique (`invoice.payment_failed`) : le gestionnaire en
 * est prévenu (voir echecPrelevement.service.ts). Seul un CYCLE de renouvellement compte : la toute première
 * facture d'un abonnement se règle dans la page de paiement Stripe, où le client voit lui-même l'échec.
 */
async function traiterEchecPrelevement(facture: StripeInvoice): Promise<void> {
  const abonnement = abonnementDeLaFacture(facture);
  if (facture.billing_reason !== "subscription_cycle" || !abonnement || !facture.id) return;

  const devise = (facture.currency ?? "").toUpperCase();
  const montant = typeof facture.amount_due === "number" ? depuisPlusPetiteUnite(facture.amount_due, devise) : 0;
  await signalerEchecPrelevement({
    stripeSubscriptionId: abonnement,
    stripeInvoiceId: facture.id,
    tentative: facture.attempt_count ?? 1,
    prochainEssai: typeof facture.next_payment_attempt === "number" ? new Date(facture.next_payment_attempt * 1000) : null,
    montant: Number.isFinite(montant) ? montant : 0,
    devise,
  });
}

/**
 * Identifiant de l'abonnement Stripe d'une facture, quelle que soit la version d'API de l'endpoint de webhook :
 * `invoice.subscription` (anciennes versions) ou `invoice.parent.subscription_details.subscription` (récentes).
 * Ne lire que la première forme revenait à ignorer TOUS les renouvellements dès que le compte Stripe passait à une
 * version récente — le client était prélevé, son accès jamais prolongé.
 */
function abonnementDeLaFacture(facture: StripeInvoice): string | null {
  return facture.subscription || facture.parent?.subscription_details?.subscription || null;
}

/** Tolère un léger écart d'arrondi (montants en `doublePrecision`). */
function montantCorrespond(montantPaye: number, montantAttendu: number): boolean {
  return Number.isFinite(montantPaye) && Math.abs(montantPaye - montantAttendu) < 0.01;
}

/**
 * Vérifie l'en-tête `Stripe-Signature`, de la forme :
 *     t=1492774577,v1=5257a869e7ec...,v1=...
 *
 * La signature attendue est un HMAC-SHA256 de « <t>.<corps brut> » avec le
 * secret du webhook. Trois précautions, chacune nécessaire :
 *
 *  - l'horodatage est comparé à l'heure courante : sans cette fenêtre, une
 *    requête authentique interceptée pourrait être rejouée des mois plus tard ;
 *  - la comparaison est à temps constant (timingSafeEqual), pour ne pas laisser
 *    deviner la signature octet par octet ;
 *  - plusieurs `v1` peuvent coexister pendant une rotation de secret, donc on
 *    accepte si l'un d'eux correspond.
 */
function signatureValide(corpsBrut: Buffer, entete: string | undefined): boolean {
  const secret = env.payments.stripeWebhookSecret;
  if (!secret || !entete) return false;

  let horodatage: string | null = null;
  const signatures: string[] = [];

  for (const partie of entete.split(",")) {
    const [cle, valeur] = partie.split("=", 2);
    if (cle === "t") horodatage = valeur;
    else if (cle === "v1" && valeur) signatures.push(valeur);
  }

  if (!horodatage || signatures.length === 0) return false;

  const emisA = Number(horodatage);
  if (!Number.isFinite(emisA)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - emisA) > FENETRE_SECONDES) return false;

  const attendue = crypto
    .createHmac("sha256", secret)
    .update(`${horodatage}.${corpsBrut.toString("utf8")}`)
    .digest("hex");
  const attendueBuf = Buffer.from(attendue, "utf8");

  return signatures.some((recue) => {
    const recueBuf = Buffer.from(recue, "utf8");
    return recueBuf.length === attendueBuf.length && crypto.timingSafeEqual(recueBuf, attendueBuf);
  });
}

function analyser(corpsBrut: Buffer): { type?: string; data?: { object?: unknown } } | null {
  try {
    return JSON.parse(corpsBrut.toString("utf8"));
  } catch {
    return null;
  }
}
