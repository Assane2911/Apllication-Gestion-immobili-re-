import crypto from "crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import { activityLogs, platformSubscriptions, users } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import * as sentry from "../utils/signalerASentry";
import * as emailService from "./email.service";
import { TEXTES_SUITE } from "./email.suite.textes";
import * as remboursement from "./remboursementPaiement.service";
import { traiterLitigeAbonnement, type LitigeAbonnement } from "./remboursementPaiement.service";

/**
 * Litige (contestation auprès de sa banque) sur un paiement d'ABONNEMENT à la plateforme. Stripe retire le montant en attendant
 * l'issue, et l'événement ne désigne que le débit : le compte est retrouvé par le client de ce débit. L'abonnement Stripe est résilié
 * tout de suite, l'accès arrêté, le paiement passe à « contesté », et Sentry reçoit la date limite de réponse. Un litige rejoué
 * n'agit qu'une fois.
 */
let cleAvant: string;
let sentryEnvoi: ReturnType<typeof vi.spyOn>;
let appels: Array<{ url: string; methode: string }>;
let courriel: ReturnType<typeof vi.spyOn>;
let clientDuDebit: string | null;

const reponse = (ok: boolean, corps: unknown = {}, status = ok ? 200 : 500) => ({ ok, status, json: async () => corps });

function stubStripe(surDelete?: () => unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string }) => {
      const methode = init?.method ?? "GET";
      appels.push({ url, methode });
      if (methode === "DELETE") return surDelete ? surDelete() : reponse(true, { id: "sub_1", status: "canceled" });
      return reponse(true, { id: "ch_1", customer: clientDuDebit });
    })
  );
}

beforeEach(() => {
  cleAvant = env.payments.stripeSecretKey;
  env.payments.stripeSecretKey = "sk_test_cle_de_test";
  sentryEnvoi = vi.spyOn(sentry, "signalerASentry").mockResolvedValue(undefined);
  courriel = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false } as never);
  appels = [];
  clientDuDebit = "cus_1";
  stubStripe();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  env.payments.stripeSecretKey = cleAvant;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const abonne = (extra: Partial<typeof users.$inferInsert> = {}) =>
  createManager({
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "PRO",
    subscriptionEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: "sub_1",
    ...extra,
  });
const ligne = (userId: string, extra: Partial<typeof platformSubscriptions.$inferInsert> = {}) =>
  testDb
    .insert(platformSubscriptions)
    .values({ userId, plan: "PRO", amount: 29, currency: "EUR", status: "PAID", paymentMethod: "STRIPE", startDate: new Date(2026, 10, 1), endDate: new Date(2026, 11, 1), ...extra })
    .returning()
    .then((r: Array<typeof platformSubscriptions.$inferSelect>) => r[0]);
const ligneDe = async (id: string) => (await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)))[0];
const compteDe = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id)))[0];
const journal = (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));
const litige = (extra: Partial<LitigeAbonnement> = {}): LitigeAbonnement => ({
  referenceStripe: "dp_1",
  debit: "ch_1",
  montantBrut: 2900,
  devise: "eur",
  motif: "fraudulent",
  reponseAvant: new Date(Date.UTC(2027, 0, 5, 12)),
  ...extra,
});

describe("litige sur un paiement d'abonnement", () => {
  it("résilie l'abonnement Stripe, coupe l'accès, passe le paiement à « contesté » et écrit au journal", async () => {
    const manager = await abonne();
    const paiement = await ligne(manager.id);

    const traite = await traiterLitigeAbonnement(litige());

    expect(traite).toBe(true);
    expect(appels.map((a) => `${a.methode} ${a.url}`)).toEqual(["GET https://api.stripe.com/v1/charges/ch_1", "DELETE https://api.stripe.com/v1/subscriptions/sub_1"]);
    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("EXPIRED");
    expect(compte.stripeSubscriptionId).toBeNull();
    expect(compte.subscriptionEndsAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await ligneDe(paiement.id)).status).toBe("DISPUTED");
    const lignes = await journal(manager.id);
    expect(lignes).toHaveLength(1);
    expect(lignes[0].action).toBe("abonnement.litige");
    expect(lignes[0].details).toContain("motif : fraudulent");
    expect(lignes[0].details).toContain("réponse avant le 5 janvier 2027");
    expect(lignes[0].details).toContain("[ABONNEMENT_LITIGE:dp_1:2900]");
  });

  it("prévient Sentry avec le motif, le montant et la date limite de réponse", async () => {
    const manager = await abonne();

    await traiterLitigeAbonnement(litige());

    expect(sentryEnvoi).toHaveBeenCalledTimes(1);
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string>; extra: Record<string, unknown> }];
    expect(message).toContain("contesté (litige)");
    expect(contexte.level).toBe("error");
    expect(contexte.tags).toEqual({ source: "abonnement.remboursement_ou_litige", nature: "LITIGE" });
    expect(contexte.extra).toEqual({
      reference: "dp_1",
      debit: "ch_1",
      montant: 29,
      devise: "EUR",
      motif: "fraudulent",
      reponseAvant: "2027-01-05T12:00:00.000Z",
      compte: manager.id,
    });
  });

  it("sans motif ni date limite, le journal et Sentry n'inventent rien", async () => {
    const manager = await abonne();

    await traiterLitigeAbonnement(litige({ motif: null, reponseAvant: null }));

    const [, contexte] = sentryEnvoi.mock.calls[0] as [string, { extra: Record<string, unknown> }];
    expect(contexte.extra.motif).toBeNull();
    expect(contexte.extra.reponseAvant).toBeNull();
    const details = (await journal(manager.id))[0].details!;
    expect(details).not.toContain("motif");
    expect(details).not.toContain("réponse avant");
  });

  it("ne change que le paiement de ce montant et de cette devise, jamais celui d'un autre compte", async () => {
    const manager = await abonne();
    const voisin = await createManager();
    const bonne = await ligne(manager.id);
    const autreMontant = await ligne(manager.id, { amount: 49 });
    const voisine = await ligne(voisin.id);

    await traiterLitigeAbonnement(litige());

    expect((await ligneDe(bonne.id)).status).toBe("DISPUTED");
    expect((await ligneDe(autreMontant.id)).status).toBe("PAID");
    expect((await ligneDe(voisine.id)).status).toBe("PAID");
  });

  it("un abonnement que Stripe ne connaît plus (resource_missing) n'empêche pas de couper l'accès", async () => {
    const manager = await abonne();
    stubStripe(() => reponse(false, { error: { code: "resource_missing" } }, 404));

    await traiterLitigeAbonnement(litige());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("une fin d'accès déjà passée n'est pas repoussée", async () => {
    const passee = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const manager = await abonne({ subscriptionEndsAt: passee });

    await traiterLitigeAbonnement(litige());

    expect((await compteDe(manager.id)).subscriptionEndsAt!.getTime()).toBe(passee.getTime());
  });
});

describe("litige : ce qui n'est pas un abonnement, et les pannes", () => {
  it("un débit sans client renvoie false et ne touche à rien (paiement d'un loyer)", async () => {
    const manager = await abonne();
    clientDuDebit = null;

    expect(await traiterLitigeAbonnement(litige())).toBe(false);

    expect(appels.map((a) => a.methode)).toEqual(["GET"]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
  });

  it("un client qui n'est celui d'aucun compte renvoie false et ne touche à rien", async () => {
    const manager = await abonne();
    clientDuDebit = "cus_autre";

    expect(await traiterLitigeAbonnement(litige())).toBe(false);

    expect(appels.map((a) => a.methode)).toEqual(["GET"]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
  });

  it("si Stripe refuse de retrouver le débit, l'erreur remonte (Stripe rejouera) et rien n'est modifié", async () => {
    const manager = await abonne();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reponse(false, {}, 500)));

    await expect(traiterLitigeAbonnement(litige())).rejects.toMatchObject({ statusCode: 502 });

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toEqual([]);
  });

  it("si Stripe refuse la résiliation, rien n'est coupé ni journalisé et l'erreur remonte", async () => {
    const manager = await abonne();
    const paiement = await ligne(manager.id);
    stubStripe(() => reponse(false, { error: { code: "api_error", message: "panne" } }, 500));

    await expect(traiterLitigeAbonnement(litige())).rejects.toMatchObject({ statusCode: 502 });

    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("ACTIVE");
    expect(compte.stripeSubscriptionId).toBe("sub_1");
    expect((await ligneDe(paiement.id)).status).toBe("PAID");
    expect(await journal(manager.id)).toEqual([]);
  });

  it("un même litige rejoué n'agit qu'une fois, et ne recoupe pas un compte réabonné entre-temps", async () => {
    const manager = await abonne();
    await traiterLitigeAbonnement(litige());
    await testDb.update(users).set({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), stripeSubscriptionId: "sub_2" }).where(eq(users.id, manager.id));
    appels.length = 0;
    sentryEnvoi.mockClear();

    expect(await traiterLitigeAbonnement(litige())).toBe(true);

    expect(appels.map((a) => a.methode)).toEqual(["GET"]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toHaveLength(1);
  });

  it("le journal d'un AUTRE compte ne compte pas comme « déjà traité »", async () => {
    const voisin = await abonne({ stripeCustomerId: "cus_voisin", stripeSubscriptionId: "sub_voisin" });
    clientDuDebit = "cus_voisin";
    await traiterLitigeAbonnement(litige());
    const manager = await abonne();
    clientDuDebit = "cus_1";

    await traiterLitigeAbonnement(litige());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await compteDe(voisin.id)).subscriptionStatus).toBe("EXPIRED");
  });
});

describe("e-mail au gestionnaire qui a contesté son paiement", () => {
  it("lui explique que son accès est suspendu, dans sa langue, à son adresse", async () => {
    const manager = await abonne({ language: "en" });
    await ligne(manager.id);

    await traiterLitigeAbonnement(litige());

    expect(courriel).toHaveBeenCalledTimes(1);
    expect(courriel.mock.calls[0][0]).toBe(manager.email);
    expect(courriel.mock.calls[0][1]).toBe(TEXTES_SUITE.en.abonnementLitige.sujet);
    expect(String(courriel.mock.calls[0][2])).toContain("29");
  });

  it("par défaut, en français", async () => {
    const manager = await abonne();
    await ligne(manager.id);

    await traiterLitigeAbonnement(litige());

    expect(courriel.mock.calls[0][1]).toBe(TEXTES_SUITE.fr.abonnementLitige.sujet);
  });

  it("un litige rejoué n'envoie pas un second e-mail", async () => {
    const manager = await abonne();
    await ligne(manager.id);
    await traiterLitigeAbonnement(litige());

    await traiterLitigeAbonnement(litige());

    expect(courriel).toHaveBeenCalledTimes(1);
  });

  it("un e-mail qui ne part pas ne fait pas échouer le traitement : l'accès est déjà coupé", async () => {
    const manager = await abonne();
    await ligne(manager.id);
    courriel.mockRejectedValue(new Error("SMTP indisponible"));

    await expect(traiterLitigeAbonnement(litige())).resolves.toBe(true);

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("un débit qui n'est celui d'aucun compte (loyer) n'envoie rien d'abonnement", async () => {
    clientDuDebit = null;

    expect(await traiterLitigeAbonnement(litige())).toBe(false);

    expect(courriel).not.toHaveBeenCalled();
  });
});

describe("par le webhook Stripe (charge.dispute.created)", () => {
  const SECRET = "whsec_test_do_not_use_in_production";
  const livrer = (objet: Record<string, unknown>) => {
    const corps = JSON.stringify({ type: "charge.dispute.created", data: { object: objet } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${crypto.createHmac("sha256", SECRET).update(`${t}.${corps}`).digest("hex")}`;
    return request(app).post("/api/payments/stripe/webhook").set("Content-Type", "application/json").set("stripe-signature", signature).send(corps);
  };

  it("un litige sur le débit d'un client d'abonnement résilie et coupe l'accès, sans passer par la session Checkout", async () => {
    const manager = await abonne();

    const res = await livrer({ id: "dp_9", charge: "ch_9", payment_intent: "pi_9", amount: 2900, currency: "eur", reason: "fraudulent", evidence_details: { due_by: 1800000000 } });

    expect(res.status).toBe(200);
    expect(appels.map((a) => `${a.methode} ${a.url}`)).toEqual(["GET https://api.stripe.com/v1/charges/ch_9", "DELETE https://api.stripe.com/v1/subscriptions/sub_1"]);
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("un litige sur le débit d'un loyer (client inconnu) suit toujours le chemin des loyers", async () => {
    clientDuDebit = null;
    const signaler = vi.spyOn(remboursement, "signalerRemboursementOuLitige").mockResolvedValue(undefined);

    const res = await livrer({ id: "dp_10", charge: "ch_10", payment_intent: "pi_10", amount: 500, currency: "eur", reason: "general" });

    expect(res.status).toBe(200);
    expect(signaler).toHaveBeenCalledWith(expect.objectContaining({ nature: "LITIGE", referenceStripe: "dp_10", paymentIntent: "pi_10", montantBrut: 500 }));
  });

  it("un litige sans débit désigné suit le chemin des loyers sans appeler Stripe pour le client", async () => {
    const signaler = vi.spyOn(remboursement, "signalerRemboursementOuLitige").mockResolvedValue(undefined);

    await livrer({ id: "dp_11", payment_intent: "pi_11", amount: 500, currency: "eur" });

    expect(signaler).toHaveBeenCalledTimes(1);
    expect(appels).toEqual([]);
  });

  it("si Stripe est en panne, le webhook répond en erreur (Stripe rejouera)", async () => {
    await abonne();
    stubStripe(() => reponse(false, { error: { code: "api_error" } }, 500));

    const res = await livrer({ id: "dp_12", charge: "ch_12", payment_intent: "pi_12", amount: 2900, currency: "eur" });

    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});
