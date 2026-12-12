import crypto from "crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import { activityLogs, users } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import * as sentry from "../utils/signalerASentry";
import { traiterRemboursementAbonnement, type RemboursementAbonnement } from "./remboursementPaiement.service";

/**
 * Remboursement d'un paiement d'ABONNEMENT à la plateforme. Rembourser un paiement ne résilie pas l'abonnement chez Stripe (il
 * reprélèverait la carte à l'échéance suivante) et l'accès restait ouvert alors que l'argent était reparti : un compte d'essai
 * remboursé par son propriétaire gardait son abonnement. Un remboursement TOTAL résilie désormais l'abonnement Stripe et coupe
 * l'accès ; un remboursement PARTIEL ne coupe rien ; un remboursement rejoué n'agit qu'une fois.
 */
let cleAvant: string;
let sentryEnvoi: ReturnType<typeof vi.spyOn>;
let appelsStripe: Array<{ url: string; methode: string; autorisation: string }>;

const reponseStripe = (ok: boolean, corps: unknown = {}, status = ok ? 200 : 500) => ({ ok, status, json: async () => corps });

beforeEach(() => {
  cleAvant = env.payments.stripeSecretKey;
  env.payments.stripeSecretKey = "sk_test_cle_de_test";
  sentryEnvoi = vi.spyOn(sentry, "signalerASentry").mockResolvedValue(undefined);
  appelsStripe = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      appelsStripe.push({ url, methode: init?.method ?? "GET", autorisation: init?.headers?.Authorization ?? "" });
      return reponseStripe(true, { id: "sub_1", status: "canceled" });
    })
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  env.payments.stripeSecretKey = cleAvant;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function abonne(extra: Partial<typeof users.$inferInsert> = {}) {
  return createManager({
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "PRO",
    subscriptionEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: "sub_1",
    ...extra,
  });
}
const compteDe = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id)))[0];
const journal = (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));
const remboursement = (extra: Partial<RemboursementAbonnement> = {}): RemboursementAbonnement => ({
  referenceStripe: "ch_1",
  client: "cus_1",
  montantRembourse: 2900,
  montantDebit: 2900,
  devise: "eur",
  ...extra,
});

describe("remboursement TOTAL d'un abonnement", () => {
  it("résilie l'abonnement Stripe tout de suite, coupe l'accès, et le journal le dit", async () => {
    const manager = await abonne();

    const traite = await traiterRemboursementAbonnement(remboursement());

    expect(traite).toBe(true);
    expect(appelsStripe).toEqual([{ url: "https://api.stripe.com/v1/subscriptions/sub_1", methode: "DELETE", autorisation: "Bearer sk_test_cle_de_test" }]);
    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("EXPIRED");
    expect(compte.stripeSubscriptionId).toBeNull();
    expect(compte.stripeCustomerId).toBe("cus_1");
    expect(compte.subscriptionEndsAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const lignes = await journal(manager.id);
    expect(lignes).toHaveLength(1);
    expect(lignes[0].action).toBe("abonnement.rembourse");
    expect(lignes[0].details).toContain("remboursé en totalité");
    expect(lignes[0].details).toContain("[ABONNEMENT_REMBOURSE:ch_1:2900]");
  });

  it("prévient Sentry avec la nature et le montant", async () => {
    const manager = await abonne();

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 2900, devise: "eur" }));

    expect(sentryEnvoi).toHaveBeenCalledTimes(1);
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string>; extra: Record<string, unknown> }];
    expect(message).toContain("remboursé en totalité");
    expect(contexte.level).toBe("warning");
    expect(contexte.tags).toEqual({ source: "abonnement.remboursement_ou_litige", nature: "REMBOURSEMENT", total: "true" });
    expect(contexte.extra).toEqual({ reference: "ch_1", montant: 29, devise: "EUR", compte: manager.id });
  });

  it("un débit que Stripe dit remboursé en totalité (refunded) l'est, même sans montant du débit", async () => {
    const manager = await abonne();

    await traiterRemboursementAbonnement(remboursement({ montantDebit: undefined, rembourseTotalement: true, montantRembourse: 100 }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect(appelsStripe).toHaveLength(1);
  });

  it("une fin d'accès déjà passée n'est pas repoussée à aujourd'hui", async () => {
    const passee = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const manager = await abonne({ subscriptionEndsAt: passee });

    await traiterRemboursementAbonnement(remboursement());

    expect((await compteDe(manager.id)).subscriptionEndsAt!.getTime()).toBe(passee.getTime());
  });

  it("un compte sans abonnement Stripe en cours (déjà résilié) perd son accès sans appeler Stripe", async () => {
    const manager = await abonne({ stripeSubscriptionId: null });

    await traiterRemboursementAbonnement(remboursement());

    expect(appelsStripe).toEqual([]);
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("un abonnement que Stripe ne connaît plus (resource_missing) n'empêche pas de couper l'accès", async () => {
    const manager = await abonne();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reponseStripe(false, { error: { code: "resource_missing" } }, 404)));

    await traiterRemboursementAbonnement(remboursement());

    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("EXPIRED");
    expect(compte.stripeSubscriptionId).toBeNull();
  });

  it("si Stripe refuse la résiliation, rien n'est coupé, rien n'est journalisé, et l'erreur remonte pour que Stripe rejoue l'événement", async () => {
    const manager = await abonne();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reponseStripe(false, { error: { code: "api_error", message: "panne" } }, 500)));

    await expect(traiterRemboursementAbonnement(remboursement())).rejects.toMatchObject({ statusCode: 502 });

    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("ACTIVE");
    expect(compte.stripeSubscriptionId).toBe("sub_1");
    expect(await journal(manager.id)).toEqual([]);
  });
});

describe("remboursement PARTIEL d'un abonnement", () => {
  it("ne coupe rien : abonnement Stripe et accès inchangés, Sentry et journal prévenus", async () => {
    const fin = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    const manager = await abonne({ subscriptionEndsAt: fin });

    const traite = await traiterRemboursementAbonnement(remboursement({ montantRembourse: 1000, montantDebit: 2900 }));

    expect(traite).toBe(true);
    expect(appelsStripe).toEqual([]);
    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("ACTIVE");
    expect(compte.stripeSubscriptionId).toBe("sub_1");
    expect(compte.subscriptionEndsAt!.getTime()).toBe(fin.getTime());
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string> }];
    expect(message).toContain("remboursé en partie");
    expect(contexte.level).toBe("error");
    expect(contexte.tags.total).toBe("false");
    const lignes = await journal(manager.id);
    expect(lignes[0].details).toContain("remboursé en partie");
    expect(lignes[0].details).toContain("abonnement et accès inchangés");
  });

  it("un montant remboursé nul ou un débit de montant nul n'est pas pris pour un remboursement total", async () => {
    const manager = await abonne();

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 0, montantDebit: 0 }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(appelsStripe).toEqual([]);
  });
});

describe("un même remboursement rejoué n'agit qu'une fois", () => {
  it("le rejeu ne rappelle pas Stripe, ne prévient pas deux fois, et ne recoupe pas un compte réabonné entre-temps", async () => {
    const manager = await abonne();
    await traiterRemboursementAbonnement(remboursement());
    // Le gestionnaire se réabonne.
    await testDb.update(users).set({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), stripeSubscriptionId: "sub_2" }).where(eq(users.id, manager.id));
    appelsStripe.length = 0;
    sentryEnvoi.mockClear();

    const traite = await traiterRemboursementAbonnement(remboursement());

    expect(traite).toBe(true);
    expect(appelsStripe).toEqual([]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("ACTIVE");
    expect(compte.stripeSubscriptionId).toBe("sub_2");
    expect(await journal(manager.id)).toHaveLength(1);
  });

  it("un remboursement supplémentaire (autre montant cumulé) du même débit est traité à part", async () => {
    const manager = await abonne();
    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 1000, montantDebit: 2900 }));

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 2900, montantDebit: 2900 }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect(await journal(manager.id)).toHaveLength(2);
  });

  it("le journal d'un AUTRE compte ne compte pas comme « déjà traité »", async () => {
    const voisin = await abonne({ stripeCustomerId: "cus_voisin", stripeSubscriptionId: "sub_voisin" });
    await traiterRemboursementAbonnement(remboursement({ client: "cus_voisin" }));
    const manager = await abonne();

    await traiterRemboursementAbonnement(remboursement());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await compteDe(voisin.id)).subscriptionStatus).toBe("EXPIRED");
  });
});

describe("client Stripe inconnu", () => {
  it("renvoie false et ne touche à rien : ce n'est pas un abonnement à la plateforme", async () => {
    const manager = await abonne();

    const traite = await traiterRemboursementAbonnement(remboursement({ client: "cus_autre" }));

    expect(traite).toBe(false);
    expect(appelsStripe).toEqual([]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toEqual([]);
  });
});

describe("par le webhook Stripe (charge.refunded)", () => {
  const SECRET = "whsec_test_do_not_use_in_production";
  const livrer = (objet: Record<string, unknown>) => {
    const corps = JSON.stringify({ type: "charge.refunded", data: { object: objet } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${crypto.createHmac("sha256", SECRET).update(`${t}.${corps}`).digest("hex")}`;
    return request(app).post("/api/payments/stripe/webhook").set("Content-Type", "application/json").set("stripe-signature", signature).send(corps);
  };

  it("un remboursement total d'un client d'abonnement résilie l'abonnement et coupe l'accès, sans chercher de session Checkout", async () => {
    const manager = await abonne();

    const res = await livrer({ id: "ch_9", customer: "cus_1", amount: 2900, amount_refunded: 2900, refunded: true, currency: "eur", payment_intent: "pi_9" });

    expect(res.status).toBe(200);
    expect(appelsStripe.map((a) => `${a.methode} ${a.url}`)).toEqual(["DELETE https://api.stripe.com/v1/subscriptions/sub_1"]);
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("si Stripe est en panne pour la résiliation, le webhook répond en erreur (Stripe rejouera)", async () => {
    await abonne();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reponseStripe(false, { error: { code: "api_error" } }, 500)));

    const res = await livrer({ id: "ch_9", customer: "cus_1", amount: 2900, amount_refunded: 2900, refunded: true, currency: "eur" });

    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it("un débit sans client connu suit toujours le chemin des loyers (session Checkout retrouvée par le paiement)", async () => {
    await abonne();

    const res = await livrer({ id: "ch_10", customer: "cus_inconnu", payment_intent: "pi_10", amount: 500, amount_refunded: 500, currency: "eur" });

    expect(res.status).toBe(200);
    expect(appelsStripe.some((a) => a.url.includes("/v1/checkout/sessions?payment_intent=pi_10"))).toBe(true);
    expect(appelsStripe.some((a) => a.methode === "DELETE")).toBe(false);
  });
});
