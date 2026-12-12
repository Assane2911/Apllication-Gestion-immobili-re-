import crypto from "crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import { activityLogs, platformSubscriptions, users } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { formaterMontant } from "../utils/montant";
import * as emailService from "./email.service";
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
let courriel: ReturnType<typeof vi.spyOn>;

const reponseStripe = (ok: boolean, corps: unknown = {}, status = ok ? 200 : 500) => ({ ok, status, json: async () => corps });

beforeEach(() => {
  cleAvant = env.payments.stripeSecretKey;
  env.payments.stripeSecretKey = "sk_test_cle_de_test";
  sentryEnvoi = vi.spyOn(sentry, "signalerASentry").mockResolvedValue(undefined);
  courriel = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false } as never);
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
const ligne = (userId: string, extra: Partial<typeof platformSubscriptions.$inferInsert> = {}) =>
  testDb
    .insert(platformSubscriptions)
    .values({ userId, plan: "PRO", amount: 29, currency: "EUR", status: "PAID", paymentMethod: "STRIPE", startDate: new Date(2026, 10, 1), endDate: new Date(2026, 11, 1), ...extra })
    .returning()
    .then((r: Array<typeof platformSubscriptions.$inferSelect>) => r[0]);
const ligneDe = async (id: string) => (await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)))[0];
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

describe("le paiement remboursé sort de l'historique « réglé »", () => {
  it("un remboursement total passe à « remboursé » la ligne la plus récente de ce montant et de cette devise, et elle seule", async () => {
    const manager = await abonne();
    const ancienne = await ligne(manager.id, { createdAt: new Date(2026, 9, 1) });
    const recente = await ligne(manager.id, { createdAt: new Date(2026, 10, 1) });
    const autreMontant = await ligne(manager.id, { amount: 49, createdAt: new Date(2026, 10, 15) });
    const autreDevise = await ligne(manager.id, { currency: "XOF", createdAt: new Date(2026, 10, 20) });

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 2900, montantDebit: 2900, devise: "eur" }));

    expect((await ligneDe(recente.id)).status).toBe("REFUNDED");
    expect((await ligneDe(ancienne.id)).status).toBe("PAID");
    expect((await ligneDe(autreMontant.id)).status).toBe("PAID");
    expect((await ligneDe(autreDevise.id)).status).toBe("PAID");
  });

  it("la ligne d'un AUTRE compte n'est jamais touchée", async () => {
    const manager = await abonne();
    const voisin = await createManager();
    const sienne = await ligne(manager.id);
    const voisine = await ligne(voisin.id);

    await traiterRemboursementAbonnement(remboursement());

    expect((await ligneDe(sienne.id)).status).toBe("REFUNDED");
    expect((await ligneDe(voisine.id)).status).toBe("PAID");
  });

  it("un remboursement partiel ne change aucune ligne", async () => {
    const manager = await abonne();
    const paiement = await ligne(manager.id);

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 1000, montantDebit: 2900 }));

    expect((await ligneDe(paiement.id)).status).toBe("PAID");
  });

  it("sans ligne de ce montant, rien n'est modifié et le remboursement est quand même traité", async () => {
    const manager = await abonne();
    const paiement = await ligne(manager.id, { amount: 49 });

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 2900, montantDebit: 2900 }));

    expect((await ligneDe(paiement.id)).status).toBe("PAID");
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("une ligne déjà remboursée n'est pas remboursée une seconde fois (autre débit de même montant)", async () => {
    const manager = await abonne();
    const premiere = await ligne(manager.id, { createdAt: new Date(2026, 9, 1) });
    const seconde = await ligne(manager.id, { createdAt: new Date(2026, 10, 1) });
    await traiterRemboursementAbonnement(remboursement({ referenceStripe: "ch_a" }));
    await testDb.update(users).set({ subscriptionStatus: "ACTIVE", stripeSubscriptionId: "sub_2" }).where(eq(users.id, manager.id));

    await traiterRemboursementAbonnement(remboursement({ referenceStripe: "ch_b" }));

    expect((await ligneDe(seconde.id)).status).toBe("REFUNDED");
    expect((await ligneDe(premiere.id)).status).toBe("REFUNDED");
  });
});

describe("e-mail au gestionnaire", () => {
  it("un remboursement total lui écrit, dans sa langue, que l'abonnement est arrêté, avec le montant remboursé", async () => {
    const manager = await abonne({ language: "en" });

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 2900, devise: "eur" }));

    expect(courriel).toHaveBeenCalledTimes(1);
    const [destinataire, sujet, html] = courriel.mock.calls[0] as [string, string, string];
    expect(destinataire).toBe(manager.email);
    expect(sujet).toBe("Your subscription payment was refunded: subscription stopped");
    expect(html).toContain("fully refunded");
    expect(html).toContain(`<strong>${formaterMontant(29, "EUR", "en")}</strong>`);
    expect(html).toContain("no further charge");
  });

  it("un remboursement partiel lui écrit que rien n'est coupé", async () => {
    const manager = await abonne({ language: "fr" });

    await traiterRemboursementAbonnement(remboursement({ montantRembourse: 1000, montantDebit: 2900 }));

    const [destinataire, sujet, html] = courriel.mock.calls[0] as [string, string, string];
    expect(destinataire).toBe(manager.email);
    expect(sujet).toBe("Un remboursement partiel de votre abonnement a été effectué");
    expect(html).toContain("inchangés");
  });

  it("sans langue connue, le message est en français", async () => {
    await abonne({ language: null });

    await traiterRemboursementAbonnement(remboursement());

    expect((courriel.mock.calls[0] as [string, string, string])[1]).toBe("Votre paiement d'abonnement a été remboursé : abonnement arrêté");
  });

  it("un e-mail qui ne part pas ne fait pas échouer le traitement : l'accès est coupé et le journal écrit", async () => {
    const manager = await abonne();
    courriel.mockRejectedValue(new Error("SMTP indisponible"));

    await expect(traiterRemboursementAbonnement(remboursement())).resolves.toBe(true);

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect(await journal(manager.id)).toHaveLength(1);
  });

  it("le rejeu d'un remboursement déjà traité n'écrit pas une seconde fois", async () => {
    await abonne();
    await traiterRemboursementAbonnement(remboursement());
    courriel.mockClear();

    await traiterRemboursementAbonnement(remboursement());

    expect(courriel).not.toHaveBeenCalled();
  });

  it("si Stripe refuse la résiliation, aucun e-mail ne part", async () => {
    await abonne();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reponseStripe(false, { error: { code: "api_error" } }, 500)));

    await expect(traiterRemboursementAbonnement(remboursement())).rejects.toBeTruthy();

    expect(courriel).not.toHaveBeenCalled();
  });
});
