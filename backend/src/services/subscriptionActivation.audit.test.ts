import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tarifPourDevise } from "../controllers/subscription.controller";
import { platformSubscriptions, users } from "../db/schema";
import { createManager, createPlatformSubscription } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { ApiError } from "../utils/asyncHandler";
import { activateSubscriptionRecord, renewSubscriptionFromStripeInvoice } from "./subscriptionActivation.service";
import { calculerPeriodeActivation } from "./subscriptionPeriod.service";

/**
 * Audit par sabotage de subscriptionActivation.service.ts — 100 mutations jouées, 66 attrapées par les tests existants, 34 survivantes :
 * 21 tuées par ce fichier, 13 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (13) :
 *  - rejeu d'un enregistrement déjà PAID (1) : sans le retour anticipé, la réclamation `WHERE status = 'PENDING'` ne trouve rien et la
 *    relecture rend la même ligne.
 *  - compte supprimé (`!record.userId`) et compte introuvable (`!compte`) (2) : une clé nulle ne trouve aucun compte, et la clé étrangère
 *    `ON DELETE SET NULL` empêche un `userId` orphelin.
 *  - garde-fous recalculés par calculerPeriodeActivation (6) : l'ancien paiement n'est lu que quand le plan change ET qu'il reste des jours,
 *    mais la fonction de période refait elle-même ce test (`changeDePlan && joursRestants > 0`) et ignore l'ancien paiement sinon — jours
 *    restants sans fin de période, jours exprimés en millisecondes, dernier paiement lu sans changement de plan, sans jours restants, `&&`→`||`,
 *    `> 0` → `>= 0`.
 *  - seconde lecture du renouvellement, après le verrou (1) : n'a d'effet que si une autre livraison de la même facture s'insère entre les deux
 *    lectures, c'est-à-dire en concurrence réelle, ce que la base de test (une seule connexion) ne peut pas reproduire.
 *  - montant et devise de la période d'un renouvellement (2) : transmis à calculerPeriodeActivation avec `changeDePlan: false`, qui ne lit ni
 *    l'un ni l'autre.
 *  - `userId: dernierPaiement.userId` d'un renouvellement (1) : le dernier paiement est déjà filtré sur ce compte.
 */
const JOUR = 24 * 3600 * 1000;
const MAINTENANT = new Date(2026, 7, 15, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MAINTENANT);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const compte = (id: string) => testDb.select().from(users).where(eq(users.id, id)).then((r: Array<typeof users.$inferSelect>) => r[0]);
const ligne = (id: string) => testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)).then((r: Array<typeof platformSubscriptions.$inferSelect>) => r[0]);
const demande = (userId: string, o: Partial<typeof platformSubscriptions.$inferInsert> = {}) =>
  createPlatformSubscription(userId, { status: "PENDING", paymentMethod: "PAYDUNYA", plan: "PRO", amount: 29, currency: "EUR", ...o });

describe("activateSubscriptionRecord : paiement rejeté (audit)", () => {
  it("le refus dit pourquoi : message, code et statut 400", async () => {
    const m = await createManager({ subscriptionStatus: "EXPIRED", subscriptionPlan: "STARTER" });
    const v = await demande(m.id, { status: "REJECTED" });

    const erreur = await activateSubscriptionRecord(v.id).catch((e) => e);

    expect(erreur).toBeInstanceOf(ApiError);
    expect(erreur.statusCode).toBe(400);
    expect(erreur.code).toBe("SUBSCRIPTION_REJECTED_CANNOT_CONFIRM");
    expect(erreur.message).toBe("Cette demande a été rejetée : impossible de la confirmer");
  });
});

describe("activateSubscriptionRecord : le bon compte, le bon dernier paiement (audit)", () => {
  it("part de la fin d'accès de SON compte, pas de celle d'un autre compte enregistré avant", async () => {
    await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO", subscriptionEndsAt: new Date(MAINTENANT.getTime() + 200 * JOUR) });
    const m = await createManager({ subscriptionStatus: "EXPIRED", subscriptionPlan: "PRO", subscriptionEndsAt: new Date(MAINTENANT.getTime() - 10 * JOUR) });
    const v = await demande(m.id, { plan: "PRO" });
    const attendu = calculerPeriodeActivation({
      maintenant: MAINTENANT, cycle: "MONTHLY", changeDePlan: false, finActuelle: new Date(MAINTENANT.getTime() - 10 * JOUR),
      nouveauMontant: 29, nouvelleDevise: "EUR", dernierPaiement: null, tarifPourDevise,
    });

    const res = await activateSubscriptionRecord(v.id);

    expect(res?.endDate.getTime()).toBe(attendu.endDate.getTime());
    expect((await compte(m.id)).subscriptionEndsAt?.getTime()).toBe(attendu.endDate.getTime());
  });

  async function changementDePlan(dernier: Partial<typeof platformSubscriptions.$inferInsert>, record: Partial<typeof platformSubscriptions.$inferInsert>) {
    const fin = new Date(MAINTENANT.getTime() + 20 * JOUR);
    const m = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "STARTER", subscriptionEndsAt: fin });
    const autre = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "STARTER" });
    // Un très vieux paiement du même compte, inséré AVANT : ni l'ordre d'insertion ni l'ordre croissant ne doivent le choisir.
    await createPlatformSubscription(m.id, { plan: "STARTER", amount: 1, currency: "EUR", billingCycle: "MONTHLY", status: "PAID", startDate: new Date(2025, 0, 1), createdAt: new Date(2025, 0, 1) });
    await createPlatformSubscription(m.id, { plan: "STARTER", status: "PAID", createdAt: new Date(2026, 0, 1), ...dernier });
    // Le paiement confirmé d'un AUTRE compte, enregistré en dernier : il ne doit pas servir de modèle.
    await createPlatformSubscription(autre.id, { plan: "STARTER", amount: 7, currency: "EUR", billingCycle: "MONTHLY", status: "PAID", startDate: new Date(2026, 5, 1), createdAt: new Date(2026, 5, 1) });
    const v = await demande(m.id, record);
    return { m, v, fin };
  }

  it("un changement de plan reconvertit les droits restants depuis le DERNIER paiement de CE compte : montant, début, périodicité, devise, plan et tarifs", async () => {
    const { v, fin, m } = await changementDePlan(
      { amount: 100000, currency: "EUR", billingCycle: "ANNUAL", startDate: new Date(2023, 8, 1) },
      { plan: "PRO", currency: "XOF", amount: 15000, billingCycle: "MONTHLY" }
    );
    const attendu = calculerPeriodeActivation({
      maintenant: MAINTENANT, cycle: "MONTHLY", changeDePlan: true, finActuelle: fin, nouveauMontant: 15000, nouvelleDevise: "XOF",
      dernierPaiement: { amount: 100000, startDate: new Date(2023, 8, 1), billingCycle: "ANNUAL", currency: "EUR", plan: "STARTER" },
      tarifPourDevise,
    });
    // Le crédit est réel : sans lui, la période se terminerait un mois plus tard.
    expect(attendu.endDate.getTime()).toBeGreaterThan(MAINTENANT.getTime() + 365 * JOUR);

    const res = await activateSubscriptionRecord(v.id);

    expect(res?.startDate.getTime()).toBe(attendu.startDate.getTime());
    expect(res?.endDate.getTime()).toBe(attendu.endDate.getTime());
    expect((await compte(m.id)).subscriptionEndsAt?.getTime()).toBe(attendu.endDate.getTime());
  });

  it("la devise du dernier paiement est celle qu'il a réellement payée : 48 000 FCFA ne valent pas 48 000 €", async () => {
    const { v, fin } = await changementDePlan(
      { amount: 48000, currency: "XOF", billingCycle: "ANNUAL", startDate: new Date(2026, 0, 1) },
      { plan: "PRO", currency: "EUR", amount: 29, billingCycle: "MONTHLY" }
    );
    const attendu = calculerPeriodeActivation({
      maintenant: MAINTENANT, cycle: "MONTHLY", changeDePlan: true, finActuelle: fin, nouveauMontant: 29, nouvelleDevise: "EUR",
      dernierPaiement: { amount: 48000, startDate: new Date(2026, 0, 1), billingCycle: "ANNUAL", currency: "XOF", plan: "STARTER" },
      tarifPourDevise,
    });

    const res = await activateSubscriptionRecord(v.id);

    expect(res?.endDate.getTime()).toBe(attendu.endDate.getTime());
  });
});

describe("activateSubscriptionRecord : réclamation perdue contre une autre livraison (audit)", () => {
  /** Client dont l'écriture de la réclamation « perd la course » : elle ne touche aucune ligne, et `apresPerte` dit ce que l'autre livraison a fait. */
  function clientQuiPerdLaCourse(apresPerte: () => Promise<void>) {
    return {
      select: (...args: unknown[]) => (testDb.select as (...a: unknown[]) => unknown)(...args),
      update: (table: unknown) =>
        table === platformSubscriptions
          ? { set: () => ({ where: () => ({ returning: async () => { await apresPerte(); return []; } }) }) }
          : testDb.update(table as never),
    } as never;
  }

  it("l'autre livraison a gagné : la ligne relue, la sienne, est rendue — pas la première de la table", async () => {
    const autre = await createManager();
    await createPlatformSubscription(autre.id, { status: "PAID", plan: "STARTER" });
    const m = await createManager({ subscriptionStatus: "EXPIRED", subscriptionPlan: "STARTER" });
    const v = await demande(m.id);
    const client = clientQuiPerdLaCourse(async () => {
      await testDb.update(platformSubscriptions).set({ status: "PAID" }).where(eq(platformSubscriptions.id, v.id));
    });

    const res = await activateSubscriptionRecord(v.id, client);

    expect(res?.id).toBe(v.id);
    expect(res?.status).toBe("PAID");
  });

  it("personne n'a gagné : 409 PAYMENT_PROCESSED_CONCURRENTLY avec son message, et non la première ligne confirmée de la table", async () => {
    const autre = await createManager();
    await createPlatformSubscription(autre.id, { status: "PAID", plan: "STARTER" });
    const m = await createManager({ subscriptionStatus: "EXPIRED", subscriptionPlan: "STARTER" });
    const v = await demande(m.id);
    const client = clientQuiPerdLaCourse(async () => {});

    const erreur = await activateSubscriptionRecord(v.id, client).catch((e) => e);

    expect(erreur).toBeInstanceOf(ApiError);
    expect(erreur.statusCode).toBe(409);
    expect(erreur.code).toBe("PAYMENT_PROCESSED_CONCURRENTLY");
    expect(erreur.message).toBe("Ce paiement vient d'être traité par une autre requête. Veuillez réessayer.");
    expect((await ligne(v.id)).status).toBe("PENDING");
  });
});

describe("renewSubscriptionFromStripeInvoice (audit)", () => {
  const renouveler = (stripeSubscriptionId: string, montantPaye: number, devise: string, stripeInvoiceId = "in_audit") =>
    renewSubscriptionFromStripeInvoice({ stripeSubscriptionId, stripeInvoiceId, montantPaye, devise });

  it("se règle sur le DERNIER paiement de CE compte (pas celui d'un autre), garde son montant et sa devise exacts, tolère l'écart d'arrondi et la casse", async () => {
    const m = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "STARTER", stripeSubscriptionId: "sub_a", subscriptionEndsAt: new Date(MAINTENANT.getTime() + 5 * JOUR) });
    const autre = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO" });
    await createPlatformSubscription(m.id, { plan: "STARTER", amount: 5000, currency: "xof", status: "PAID", createdAt: new Date(2026, 0, 1) });
    await createPlatformSubscription(autre.id, { plan: "PRO", amount: 15000, currency: "XOF", status: "PAID", createdAt: new Date(2026, 5, 1) });

    const res = await renouveler("sub_a", 5000.004, "XOF");

    expect(res).not.toBeNull();
    expect(res?.userId).toBe(m.id);
    expect(res?.amount).toBe(5000);
    expect(res?.currency).toBe("xof");
  });

  it("un écart d'exactement 0,01 est refusé : la tolérance est stricte", async () => {
    const m = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "STARTER", stripeSubscriptionId: "sub_b" });
    await createPlatformSubscription(m.id, { plan: "STARTER", amount: 0.01, currency: "EUR", status: "PAID" });

    const res = await renouveler("sub_b", 0.02, "EUR");

    expect(res).toBeNull();
    expect((await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.userId, m.id))).length).toBe(1);
  });

  it("ne modifie que le compte renouvelé : un autre compte garde son statut et sa fin d'accès", async () => {
    const fin = new Date(MAINTENANT.getTime() + 3 * JOUR);
    const m = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "STARTER", stripeSubscriptionId: "sub_c", subscriptionEndsAt: new Date(MAINTENANT.getTime() + 5 * JOUR) });
    const autre = await createManager({ subscriptionStatus: "TRIAL", subscriptionPlan: "STARTER", subscriptionEndsAt: fin });
    await createPlatformSubscription(m.id, { plan: "STARTER", amount: 9, currency: "EUR", status: "PAID" });

    const res = await renouveler("sub_c", 9, "EUR");

    expect(res).not.toBeNull();
    const intact = await compte(autre.id);
    expect(intact.subscriptionStatus).toBe("TRIAL");
    expect(intact.subscriptionEndsAt?.getTime()).toBe(fin.getTime());
  });
});
