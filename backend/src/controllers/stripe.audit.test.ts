import crypto from "crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, platformSubscriptions, users } from "../db/schema";
import * as emailService from "../services/email.service";
import * as paiementNonRapproche from "../services/paiementNonRapproche.service";
import * as remboursementPaiement from "../services/remboursementPaiement.service";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { formaterMontant } from "../utils/montant";

/**
 * Audit par sabotage de stripe.controller.ts (le webhook Stripe : signature, paiement des loyers et des abonnements,
 * renouvellements, échecs de prélèvement, remboursements et litiges).
 * 240 mutations du contrôleur ont été jouées contre les 5 fichiers de tests qui l'exercent (stripe.controller.test.ts,
 * stripe.cas.test.ts, stripe.webhook.garde.test.ts, stripe.webhook.robustesse.test.ts, paiementEnLigne.prorataXof.test.ts) :
 * 34 survivaient. Ce fichier en tue 19 ; les 15 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - une valeur `v1=` vide, l'absence d'horodatage ou l'absence de toute signature, dans l'en-tête de signature : la comparaison
 *    des longueurs (une valeur vide n'a pas celle de l'empreinte) ou la fenêtre d'horloge (un horodatage absent vaut 0, donc
 *    très ancien) les refuse déjà ;
 *  - le « return » qui suit le traitement d'une facture payée, d'un échec de prélèvement, d'un remboursement ou d'une
 *    suppression d'abonnement : sans lui, l'exécution tombe sur le test suivant (« ce n'est pas une session ») qui répond la
 *    même chose ;
 *  - le montant d'une facture lu sans vérifier qu'il est un nombre (`amount_total`, `amount_paid`, `amount_due`) : un montant
 *    absent donne NaN par la division, ce qui est exactement ce que la vérification renvoyait ; et un montant déjà fini
 *    n'a pas besoin d'être revérifié ;
 *  - la quittance envoyée pour la facture lue plutôt que pour la facture retournée par le solde : c'est la même ligne ;
 *  - la lecture de l'abonnement d'une facture qui rend `undefined` plutôt que `null` : les deux sont « absent » ;
 *  - la vérification que le montant payé est un nombre, dans la comparaison d'arrondi : `Math.abs(NaN - x) < 0.01` est déjà faux ;
 *  - le rattachement du client Stripe sans compte (`abonnement.userId`) : un abonnement orphelin n'a aucun compte à mettre à jour.
 *
 * Ce que les tests existants ne voyaient pas : les 300 secondes de la fenêtre d'horloge à la seconde près, un en-tête qui ne porte
 * que des signatures d'un autre schéma que v1, le motif d'un litige absent (null et non undefined), une session payée sans
 * référence ou sans devise (réponse 200, pas 500), la priorité de la référence du client sur celle des métadonnées, le préfixe
 * `sub_` qui ne vaut qu'en minuscules, la recherche de l'abonnement par SA session, le contenu des signalements d'un abonnement
 * ou d'une facture non rapprochés, le renouvellement dans une devise sans centimes, la lecture de l'abonnement d'une facture
 * qui en porte deux, et la tolérance d'arrondi de 0,01.
 */

const SECRET = "whsec_test_do_not_use_in_production"; // celui que setupTestDb.ts force
const URL = "/api/payments/stripe/webhook";

const hmac = (t: number | string, corps: string) => crypto.createHmac("sha256", SECRET).update(`${t}.${corps}`).digest("hex");
const signer = (corps: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${hmac(t, corps)}`;
const livrer = (corps: string, entete?: string) =>
  request(app).post(URL).set("Content-Type", "application/json").set("stripe-signature", entete ?? signer(corps)).send(corps);
const evenement = (type: string, objet?: unknown) => JSON.stringify({ type, data: { object: objet } });

beforeEach(() => {
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false } as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function abonnementAPayer(amount: number, paymentRef: string, extra: Partial<typeof platformSubscriptions.$inferInsert> = {}) {
  const manager = await createManager({ subscriptionStatus: "EXPIRED" });
  const [abonnement] = await testDb
    .insert(platformSubscriptions)
    .values({ userId: manager.id, plan: "PRO", amount, currency: "EUR", status: "PENDING", paymentMethod: "STRIPE", paymentRef, startDate: new Date(2026, 8, 1), endDate: new Date(2026, 9, 1), ...extra })
    .returning();
  return { manager, abonnement };
}
const statutAbonnement = async (id: string) => (await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)))[0].status;

describe("fenêtre d'horloge de la signature", () => {
  it("compare les SECONDES entières : 300,5 s d'écart sont acceptées (300 s), 301,5 s sont refusées (301 s)", async () => {
    const t = 1_800_000_000;
    const corps = evenement("customer.created", { id: "cus_1" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((t + 300.5) * 1000);
    const limite = await livrer(corps, signer(corps, t));
    vi.setSystemTime((t + 301.5) * 1000);
    const trop = await livrer(corps, signer(corps, t));

    expect(limite.status).toBe(200);
    expect(trop.status).toBe(401);
  });
});

describe("en-tête de signature", () => {
  it("n'accepte que les signatures du schéma v1 : une signature exacte étiquetée v0 ne suffit pas", async () => {
    const t = Math.floor(Date.now() / 1000);
    const corps = evenement("customer.created", { id: "cus_1" });

    const res = await livrer(corps, `t=${t},v0=${hmac(t, corps)}`);

    expect(res.status).toBe(401);
  });
});

describe("litige sans motif", () => {
  it("transmet un motif null (et non absent) et une date limite null", async () => {
    const signaler = vi.spyOn(remboursementPaiement, "signalerRemboursementOuLitige").mockResolvedValue(undefined as never);

    const res = await livrer(evenement("charge.dispute.created", { id: "dp_1", payment_intent: "pi_1", amount: 2900, currency: "eur" }));

    expect(res.status).toBe(200);
    expect(signaler).toHaveBeenCalledTimes(1);
    expect(signaler).toHaveBeenCalledWith(expect.objectContaining({ nature: "LITIGE", motif: null, reponseAvant: null }));
  });
});

describe("session payée incomplète", () => {
  it("une session payée sans référence répond 200 (Stripe ne la rejouera pas), sans rien toucher", async () => {
    const res = await livrer(evenement("checkout.session.completed", { id: "cs_sans_reference", payment_status: "paid", amount_total: 2900, currency: "eur" }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
  });

  it("une session payée sans devise répond 200 : le montant ne correspond à rien, le paiement est signalé", async () => {
    const signaler = vi.spyOn(paiementNonRapproche, "signalerPaiementNonRapproche").mockResolvedValue(undefined as never);

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_sans_devise", payment_status: "paid", amount_total: 2900, client_reference_id: "facture-inconnue" }));

    expect(res.status).toBe(200);
    expect(signaler).toHaveBeenCalledTimes(1);
    expect(signaler.mock.calls[0][0].devise).toBe("");
  });
});

describe("référence de la session", () => {
  it("la référence du client prime sur celle des métadonnées quand les deux existent", async () => {
    const { manager, abonnement } = await abonnementAPayer(29, "cs_abo_priorite");

    const res = await livrer(
      evenement("checkout.session.completed", { id: "cs_abo_priorite", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: `sub_${manager.id}_1`, metadata: { reference: "facture-quelconque" } })
    );

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PAID");
  });

  it("une référence du client VIDE laisse la place à celle des métadonnées", async () => {
    const { manager, abonnement } = await abonnementAPayer(29, "cs_abo_meta");

    const res = await livrer(
      evenement("checkout.session.completed", { id: "cs_abo_meta", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: "", metadata: { reference: `sub_${manager.id}_1` } })
    );

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PAID");
  });
});

describe("paiement d'un abonnement de la plateforme", () => {
  it("le préfixe `sub_` ne vaut qu'en minuscules : « SUB_ » n'active pas l'abonnement", async () => {
    const { manager, abonnement } = await abonnementAPayer(29, "cs_abo_majuscules");

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_abo_majuscules", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: `SUB_${manager.id}_1` }));

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PENDING");
  });

  it("retrouve l'abonnement par SA session : un autre abonnement en attente n'est pas pris pour lui", async () => {
    const autre = await abonnementAPayer(99, "cs_abo_autre");
    const { manager, abonnement } = await abonnementAPayer(29, "cs_abo_cible");

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_abo_cible", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: `sub_${manager.id}_1` }));

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PAID");
    expect(await statutAbonnement(autre.abonnement.id)).toBe("PENDING");
  });

  it("signale un montant différent de l'attendu avec Stripe, la session, le montant PAYÉ et sa raison", async () => {
    const signaler = vi.spyOn(paiementNonRapproche, "signalerAbonnementNonRapproche").mockResolvedValue(undefined as never);
    const { manager, abonnement } = await abonnementAPayer(59, "cs_abo_montant");

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_abo_montant", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: `sub_${manager.id}_1` }));

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PENDING");
    expect(signaler).toHaveBeenCalledTimes(1);
    expect(signaler).toHaveBeenCalledWith({ prestataire: "STRIPE", referencePrestataire: "cs_abo_montant", montant: 29, raison: "montant différent de l'abonnement attendu" });
  });

  it("accepte un écart d'arrondi de moins de 0,01 entre le montant payé et le montant attendu", async () => {
    const { manager, abonnement } = await abonnementAPayer(29.004, "cs_abo_arrondi");

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_abo_arrondi", payment_status: "paid", amount_total: 2900, currency: "eur", client_reference_id: `sub_${manager.id}_1` }));

    expect(res.status).toBe(200);
    expect(await statutAbonnement(abonnement.id)).toBe("PAID");
  });
});

describe("paiement d'un loyer introuvable", () => {
  it("signale avec sa raison une session qu'aucune facture ne porte plus", async () => {
    const signaler = vi.spyOn(paiementNonRapproche, "signalerPaiementNonRapproche").mockResolvedValue(undefined as never);

    const res = await livrer(evenement("checkout.session.completed", { id: "cs_inconnue", payment_status: "paid", amount_total: 50000, currency: "eur", client_reference_id: "facture-1" }));

    expect(res.status).toBe(200);
    expect(signaler).toHaveBeenCalledTimes(1);
    expect(signaler.mock.calls[0][0]).toMatchObject({
      prestataire: "STRIPE",
      referenceFacture: "facture-1",
      referencePrestataire: "cs_inconnue",
      montant: 500,
      devise: "EUR",
      raison: "la facture ne porte plus cette session de paiement : elle a été réglée autrement ou un autre paiement a été lancé depuis",
    });
  });
});

describe("renouvellement d'un abonnement", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 7, 15));
  });

  async function compteAbonne(stripeSubscriptionId: string, amount: number, currency: string) {
    const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO", subscriptionEndsAt: new Date(2026, 8, 1), stripeSubscriptionId });
    await testDb.insert(platformSubscriptions).values({ userId: manager.id, plan: "PRO", amount, currency, status: "PAID", paymentMethod: "STRIPE", paymentRef: `cs_premier_${stripeSubscriptionId}`, startDate: new Date(2026, 7, 1), endDate: new Date(2026, 8, 1) });
    return manager;
  }
  const lignesDeLaFacture = (factureId: string) => testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.paymentRef, factureId));

  it("lit le montant dans la devise de la facture : 5 000 francs CFA (sans centimes) renouvellent un abonnement de 5 000 XOF", async () => {
    await compteAbonne("sub_xof", 5000, "XOF");

    const res = await livrer(evenement("invoice.paid", { id: "in_xof", subscription: "sub_xof", billing_reason: "subscription_cycle", amount_paid: 5000, currency: "xof" }));

    expect(res.status).toBe(200);
    expect(await lignesDeLaFacture("in_xof")).toHaveLength(1);
  });

  it("quand la facture porte l'abonnement sous DEUX formes, la forme ancienne prime sur la récente", async () => {
    await compteAbonne("sub_ancien", 29, "EUR");
    await compteAbonne("sub_recent", 29, "EUR");

    const res = await livrer(
      evenement("invoice.paid", { id: "in_deux_formes", subscription: "sub_ancien", parent: { subscription_details: { subscription: "sub_recent" } }, billing_reason: "subscription_cycle", amount_paid: 2900, currency: "eur" })
    );

    expect(res.status).toBe(200);
    const [ligne] = await lignesDeLaFacture("in_deux_formes");
    const [ancien] = await testDb.select().from(users).where(eq(users.stripeSubscriptionId, "sub_ancien"));
    expect(ligne.userId).toBe(ancien.id);
  });

  it("un `subscription` VIDE laisse la place à la forme récente", async () => {
    const recent = await compteAbonne("sub_recent_vide", 29, "EUR");

    const res = await livrer(
      evenement("invoice.paid", { id: "in_vide", subscription: "", parent: { subscription_details: { subscription: "sub_recent_vide" } }, billing_reason: "subscription_cycle", amount_paid: 2900, currency: "eur" })
    );

    expect(res.status).toBe(200);
    const [ligne] = await lignesDeLaFacture("in_vide");
    expect(ligne?.userId).toBe(recent.id);
  });
});

describe("échec de prélèvement au montant démesuré", () => {
  it("un montant qui n'est pas fini (1e999) est ramené à 0 dans le journal du gestionnaire", async () => {
    const manager = await createManager({ stripeSubscriptionId: "sub_infini" });
    const corps = '{"type":"invoice.payment_failed","data":{"object":{"id":"in_infini","subscription":"sub_infini","billing_reason":"subscription_cycle","attempt_count":1,"amount_due":1e999,"currency":"eur"}}}';

    const res = await livrer(corps);

    expect(res.status).toBe(200);
    const [ligne] = (await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id))).filter((l: { action: string }) => l.action === "abonnement.prelevement_echoue");
    expect(ligne.details).toContain(`Prélèvement de ${formaterMontant(0, "EUR")} refusé`);
  });
});
