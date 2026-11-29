import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { platformSubscriptions, users } from "../db/schema";
import * as paiement from "../services/payment.service";
import { calculerPeriodeActivation } from "../services/subscriptionPeriod.service";
import { authHeader, createManager, createPlatformSubscription, createProperty, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { tarifPourDevise } from "./subscription.controller";

/**
 * Audit par sabotage de subscription.controller.ts : ce que les tests des abonnements ne verrouillaient pas.
 * Chaque prix de chaque formule, dans chaque devise ; une demande de paiement en attente n'ouvre AUCUN accès ; l'activation et la
 * réclamation de paiement ne touchent que CE compte ; le crédit des jours restants se calcule sur le dernier paiement DE CE
 * compte, dans sa devise ; et les codes d'erreur propres à l'abonnement.
 */
let temps: ReturnType<typeof vi.useFakeTimers> | null = null;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  temps = null;
});
void temps;

const jours = (n: number, depuis: Date = new Date()) => new Date(depuis.getTime() + n * 86_400_000);
const h = (manager: { id: string; role: "MANAGER" | "TENANT" | "ADMIN" | "OWNER" }) => authHeader(tokenFor(manager));
const souscrire = (manager: { id: string; role: "MANAGER" | "TENANT" | "ADMIN" | "OWNER" }, corps: Record<string, unknown>) => request(app).post("/api/subscription/subscribe").set(h(manager)).send(corps);

/** Remplace le prestataire de paiement : le contrôleur reçoit le résultat choisi, `observer` s'exécute pendant l'appel. */
function simulerPaiement(statut: "PAID" | "REQUIRES_ACTION", observer?: () => Promise<unknown>) {
  return vi.spyOn(paiement, "initiatePayment").mockImplementation(async (params) => {
    await observer?.();
    return { method: params.method, status: statut, reference: "ref-test-1", message: "ok" };
  });
}
const relire = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id)))[0];

describe("catalogue : chaque prix de chaque formule", () => {
  const PRIX: Record<string, Record<string, [number, number]>> = {
    EUR: { STARTER: [9, 86], PRO: [29, 278], ENTERPRISE: [49, 470] },
    XOF: { STARTER: [5000, 48000], PRO: [15000, 144000], ENTERPRISE: [25000, 240000] },
  };

  it.each(["EUR", "XOF"])("les prix en %s sont exactement ceux du catalogue, et seule la formule Pro est mise en avant", async (devise) => {
    const res = await request(app).get("/api/subscription/plans").query({ currency: devise });

    const rendu = Object.fromEntries((res.body as Array<{ id: string; monthlyPrice: number; annualPrice: number }>).map((p) => [p.id, [p.monthlyPrice, p.annualPrice]]));
    expect(rendu).toEqual(PRIX[devise]);
    expect((res.body as Array<{ currency: string }>).every((p) => p.currency === devise)).toBe(true);
    expect((res.body as Array<{ id: string; popular?: boolean }>).filter((p) => p.popular).map((p) => p.id)).toEqual(["PRO"]);
  });
});

describe("état de l'abonnement", () => {
  it("la formule Entreprise n'a pas de plafond de biens : jamais en dépassement, quel que soit le nombre de biens", async () => {
    const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", subscriptionEndsAt: jours(20) });
    for (let i = 0; i < 3; i += 1) await createProperty(manager.id);

    const res = await request(app).get("/api/subscription/status").set(h(manager));

    expect(res.body.propertyUsage).toEqual({ count: 3, max: null, exceeded: false });
  });
});

describe("souscription : valeurs par défaut et refus", () => {
  it("sans périodicité, l'abonnement est mensuel", async () => {
    const manager = await createManager();

    const res = await souscrire(manager, { plan: "STARTER", paymentMethod: "DEMO" });

    expect(res.status).toBe(200);
    expect(res.body.record).toMatchObject({ billingCycle: "MONTHLY", amount: 9 });
  });

  it("refuse la reconduction automatique hors carte, un compte à accès illimité, et la résiliation d'un essai, avec leurs codes", async () => {
    const reconduction = await souscrire(await createManager(), { plan: "STARTER", paymentMethod: "DEMO", autoRenew: true });
    const illimite = await createManager({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: null });
    const souscrireIllimite = await souscrire(illimite, { plan: "STARTER", paymentMethod: "DEMO" });
    const resilierIllimite = await request(app).post("/api/subscription/cancel").set(h(illimite));
    const resilierEssai = await request(app).post("/api/subscription/cancel").set(h(await createManager()));

    expect([reconduction.status, reconduction.body.code]).toEqual([400, "AUTORENEW_CARD_ONLY"]);
    expect([souscrireIllimite.status, souscrireIllimite.body.code]).toEqual([409, "UNLIMITED_NO_SUBSCRIBE"]);
    expect([resilierIllimite.status, resilierIllimite.body.code]).toEqual([409, "UNLIMITED_NO_CANCEL"]);
    expect([resilierEssai.status, resilierEssai.body.code]).toEqual([409, "NO_PAID_SUBSCRIPTION"]);
  });
});

describe("réclamation du paiement : elle ne porte que sur CE compte", () => {
  it("pendant l'appel au prestataire, le compte est réclamé et un autre ne l'est pas ; une demande récente en cours est refusée (409)", async () => {
    const a = await createManager();
    const b = await createManager();
    let pendant: { a: Date | null; b: Date | null } | null = null;
    simulerPaiement("PAID", async () => {
      pendant = { a: (await relire(a.id)).subscriptionPaymentAttemptStartedAt, b: (await relire(b.id)).subscriptionPaymentAttemptStartedAt };
    });

    const ok = await souscrire(a, { plan: "STARTER", paymentMethod: "DEMO" });
    await testDb.update(users).set({ subscriptionPaymentAttemptStartedAt: new Date() }).where(eq(users.id, b.id));
    const enCours = await souscrire(b, { plan: "STARTER", paymentMethod: "DEMO" });

    expect(ok.status).toBe(200);
    expect(pendant!.a).not.toBeNull();
    expect(pendant!.b).toBeNull();
    expect((await relire(a.id)).subscriptionPaymentAttemptStartedAt).toBeNull();
    expect([enCours.status, enCours.body.code]).toEqual([409, "SUBSCRIPTION_IN_PROGRESS"]);
  });
});

describe("paiement : confirmé ou en attente", () => {
  it("un paiement en attente d'action n'ouvre AUCUN accès : message d'attente, compte inchangé, enregistrement « en attente » dans la devise du compte", async () => {
    const manager = await createManager({ currency: "XOF" });
    simulerPaiement("REQUIRES_ACTION");

    const res = await souscrire(manager, { plan: "PRO", billingCycle: "ANNUAL", paymentMethod: "PAYDUNYA" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toContain("en attente");
    const compte = await relire(manager.id);
    expect([compte.subscriptionStatus, compte.subscriptionPlan, compte.subscriptionEndsAt]).toEqual(["TRIAL", "STARTER", null]);
    const [ligne] = await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.userId, manager.id));
    expect(ligne).toMatchObject({ status: "PENDING", paymentMethod: "PAYDUNYA", currency: "XOF", amount: 144000, billingCycle: "ANNUAL", paymentRef: "ref-test-1" });
  });

  it("un paiement confirmé active CE compte seulement, avec son moyen de paiement, et l'enregistre dans sa devise", async () => {
    const a = await createManager({ currency: "XOF" });
    const b = await createManager();
    simulerPaiement("PAID");

    const res = await souscrire(a, { plan: "PRO", paymentMethod: "PAYDUNYA" });

    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain("activé");
    const compteA = await relire(a.id);
    expect([compteA.subscriptionStatus, compteA.subscriptionPlan, compteA.subscriptionPaymentMethod]).toEqual(["ACTIVE", "PRO", "PAYDUNYA"]);
    const compteB = await relire(b.id);
    expect([compteB.subscriptionStatus, compteB.subscriptionPlan, compteB.subscriptionPaymentMethod]).toEqual(["TRIAL", "STARTER", null]);
    const [ligne] = await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.userId, a.id));
    expect(ligne).toMatchObject({ status: "PAID", paymentMethod: "PAYDUNYA", currency: "XOF", amount: 15000 });
  });
});

describe("changement de formule : le crédit des jours restants", () => {
  const MAINTENANT = new Date("2026-06-15T12:00:00.000Z");

  async function abonneXof() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(MAINTENANT);
    const finActuelle = jours(15, MAINTENANT);
    const manager = await createManager({ currency: "XOF", subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO", subscriptionEndsAt: finActuelle });
    const debut = jours(-15, MAINTENANT);
    await createPlatformSubscription(manager.id, { plan: "PRO", amount: 15000, currency: "XOF", billingCycle: "MONTHLY", status: "PAID", paymentMethod: "DEMO", startDate: debut, endDate: finActuelle, createdAt: debut });
    const attendue = calculerPeriodeActivation({
      maintenant: MAINTENANT,
      cycle: "MONTHLY",
      changeDePlan: true,
      finActuelle,
      nouveauMontant: 5000,
      nouvelleDevise: "XOF",
      dernierPaiement: { amount: 15000, startDate: debut, billingCycle: "MONTHLY", currency: "XOF", plan: "PRO" },
      tarifPourDevise,
    });
    return { manager, attendue };
  }

  it("passer de Pro à Starter crédite les jours restants au prix de l'ancienne formule, dans la devise du compte", async () => {
    const { manager, attendue } = await abonneXof();

    const res = await souscrire(manager, { plan: "STARTER", paymentMethod: "DEMO" });

    expect(res.status).toBe(200);
    expect(new Date(res.body.record.endDate).toISOString()).toBe(attendue.endDate.toISOString());
    // Le crédit est réel : plus d'un mois neuf, jours restants compris.
    expect(attendue.endDate.getTime()).toBeGreaterThan(jours(45, MAINTENANT).getTime());
  });

  it("un dernier paiement réglé dans une autre devise est converti au tarif de SA formule avant d'être crédité", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(MAINTENANT);
    const finActuelle = jours(15, MAINTENANT);
    const debut = jours(-15, MAINTENANT);
    const manager = await createManager({ currency: "XOF", subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO", subscriptionEndsAt: finActuelle });
    await createPlatformSubscription(manager.id, { plan: "PRO", amount: 29, currency: "EUR", billingCycle: "MONTHLY", status: "PAID", paymentMethod: "DEMO", startDate: debut, endDate: finActuelle, createdAt: debut });
    const attendue = calculerPeriodeActivation({
      maintenant: MAINTENANT,
      cycle: "MONTHLY",
      changeDePlan: true,
      finActuelle,
      nouveauMontant: 5000,
      nouvelleDevise: "XOF",
      dernierPaiement: { amount: 29, startDate: debut, billingCycle: "MONTHLY", currency: "EUR", plan: "PRO" },
      tarifPourDevise,
    });

    const res = await souscrire(manager, { plan: "STARTER", paymentMethod: "DEMO" });

    expect(new Date(res.body.record.endDate).toISOString()).toBe(attendue.endDate.toISOString());
    // Sans conversion (ou avec la mauvaise formule), le crédit serait celui de 29 francs, pas de 15 000.
    expect(attendue.endDate.getTime()).toBeGreaterThan(jours(40, MAINTENANT).getTime());
  });

  it("le dernier paiement pris en compte est celui de CE compte, pas le plus récent de la plateforme", async () => {
    const { manager, attendue } = await abonneXof();
    const autre = await createManager({ currency: "XOF", subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", subscriptionEndsAt: jours(300, MAINTENANT) });
    await createPlatformSubscription(autre.id, { plan: "ENTERPRISE", amount: 240000, currency: "XOF", billingCycle: "ANNUAL", status: "PAID", paymentMethod: "DEMO", startDate: jours(-65, MAINTENANT), endDate: jours(300, MAINTENANT), createdAt: jours(-1, MAINTENANT) });

    const res = await souscrire(manager, { plan: "STARTER", paymentMethod: "DEMO" });

    expect(new Date(res.body.record.endDate).toISOString()).toBe(attendue.endDate.toISOString());
  });
});
