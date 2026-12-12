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
import { signalerRemboursementOuLitige, type EvenementPaiement } from "./remboursementPaiement.service";

/**
 * Remboursement ou litige d'un abonnement à la plateforme payé en PAIEMENT UNIQUE (Stripe Checkout en mode « payment », la formule par
 * défaut quand le renouvellement automatique n'est pas coché). Stripe ne crée alors ni abonnement ni client : le débit n'a pas de
 * `customer`, et seul le paiement (`payment_intent`) relie l'événement à la session Checkout, donc à la ligne d'historique du compte.
 * Avant ce traitement, ce cas ne faisait qu'alerter Sentry : le compte remboursé gardait son accès et son paiement restait « réglé ».
 */
let cleAvant: string;
let sentryEnvoi: ReturnType<typeof vi.spyOn>;
let courriel: ReturnType<typeof vi.spyOn>;
let appels: Array<{ url: string; methode: string }>;
let sessionDuPaiement: string | null;

const reponse = (ok: boolean, corps: unknown = {}, status = ok ? 200 : 500) => ({ ok, status, json: async () => corps });

function stubStripe(surDelete?: () => unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string }) => {
      const methode = init?.method ?? "GET";
      appels.push({ url, methode });
      if (methode === "DELETE") return surDelete ? surDelete() : reponse(true, { id: "sub_1", status: "canceled" });
      return reponse(true, { data: sessionDuPaiement ? [{ id: sessionDuPaiement }] : [] });
    })
  );
}

beforeEach(() => {
  cleAvant = env.payments.stripeSecretKey;
  env.payments.stripeSecretKey = "sk_test_cle_de_test";
  sentryEnvoi = vi.spyOn(sentry, "signalerASentry").mockResolvedValue(undefined);
  courriel = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false } as never);
  appels = [];
  sessionDuPaiement = "cs_unique";
  stubStripe();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  env.payments.stripeSecretKey = cleAvant;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Un compte qui a payé UNE fois (sans renouvellement automatique) : aucun client ni abonnement Stripe. */
const abonneUnique = (extra: Partial<typeof users.$inferInsert> = {}) =>
  createManager({
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "PRO",
    subscriptionEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    ...extra,
  });
const ligne = (userId: string | null, extra: Partial<typeof platformSubscriptions.$inferInsert> = {}) =>
  testDb
    .insert(platformSubscriptions)
    .values({
      userId,
      plan: "PRO",
      amount: 29,
      currency: "EUR",
      status: "PAID",
      paymentMethod: "STRIPE",
      paymentRef: "cs_unique",
      startDate: new Date(2026, 10, 1),
      endDate: new Date(2026, 11, 1),
      ...extra,
    })
    .returning()
    .then((r: Array<typeof platformSubscriptions.$inferSelect>) => r[0]);
const ligneDe = async (id: string) => (await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)))[0];
const compteDe = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id)))[0];
const journal = (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));
const evenement = (extra: Partial<EvenementPaiement> = {}): EvenementPaiement => ({
  nature: "REMBOURSEMENT",
  referenceStripe: "ch_unique",
  paymentIntent: "pi_unique",
  montantBrut: 2900,
  montantDebit: 2900,
  rembourseTotalement: true,
  devise: "eur",
  ...extra,
});

describe("remboursement TOTAL d'un abonnement payé en paiement unique", () => {
  it("coupe l'accès, passe le paiement à « remboursé » et écrit au journal, sans rien résilier chez Stripe (il n'y a pas d'abonnement)", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement());

    expect(appels).toEqual([{ url: "https://api.stripe.com/v1/checkout/sessions?payment_intent=pi_unique&limit=1", methode: "GET" }]);
    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("EXPIRED");
    expect(compte.subscriptionEndsAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await ligneDe(paiement.id)).status).toBe("REFUNDED");
    const lignes = await journal(manager.id);
    expect(lignes).toHaveLength(1);
    expect(lignes[0].action).toBe("abonnement.rembourse");
    expect(lignes[0].details).toContain("abonnement résilié et accès arrêté");
    expect(lignes[0].details).toContain("[ABONNEMENT_REMBOURSE:ch_unique:2900]");
  });

  it("prévient Sentry (niveau avertissement) et le gestionnaire par e-mail", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement());

    expect(sentryEnvoi).toHaveBeenCalledTimes(1);
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string>; extra: Record<string, unknown> }];
    expect(message).toContain("remboursé en totalité");
    expect(contexte.level).toBe("warning");
    expect(contexte.tags).toEqual({ source: "abonnement.remboursement_ou_litige", nature: "REMBOURSEMENT", total: "true" });
    expect(contexte.extra).toEqual({ reference: "ch_unique", montant: 29, devise: "EUR", compte: manager.id });
    expect(courriel).toHaveBeenCalledTimes(1);
    expect(courriel.mock.calls[0][0]).toBe(manager.email);
  });

  it("le total se déduit aussi du montant remboursé quand Stripe ne dit pas « refunded »", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement({ rembourseTotalement: undefined, montantBrut: 2900, montantDebit: 2900 }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("la ligne est celle que la session Checkout désigne, même si son montant n'est pas celui du débit (crédit, réduction)", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id, { amount: 21.5 });

    await signalerRemboursementOuLitige(evenement());

    expect((await ligneDe(paiement.id)).status).toBe("REFUNDED");
  });

  it("« remboursé en totalité » dit par Stripe suffit, même sans le montant du débit", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement({ montantDebit: undefined, rembourseTotalement: true, montantBrut: 2900 }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("l'e-mail dit « abonnement arrêté » pour un remboursement total et « remboursement partiel » pour un partiel", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement({ montantBrut: 1000, rembourseTotalement: false }));
    await signalerRemboursementOuLitige(evenement());

    expect(String(courriel.mock.calls[0][1])).toMatch(/partiel/i);
    expect(String(courriel.mock.calls[1][1])).toMatch(/arrêté/i);
  });

  it("un compte qui avait aussi un abonnement par carte le voit résilié tout de suite", async () => {
    const manager = await abonneUnique({ stripeSubscriptionId: "sub_1" });
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement());

    expect(appels.map((a) => `${a.methode} ${a.url}`)).toContain("DELETE https://api.stripe.com/v1/subscriptions/sub_1");
    expect((await compteDe(manager.id)).stripeSubscriptionId).toBeNull();
  });

  it("si Stripe échoue à résilier, l'erreur remonte (le webhook répondra en erreur et Stripe rejouera) et rien n'est coupé", async () => {
    const manager = await abonneUnique({ stripeSubscriptionId: "sub_1" });
    await ligne(manager.id);
    stubStripe(() => reponse(false, { error: { code: "api_error" } }, 500));

    await expect(signalerRemboursementOuLitige(evenement())).rejects.toBeDefined();

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toEqual([]);
  });

  it("un événement rejoué n'agit qu'une fois (un compte qui s'est réabonné entre-temps garde son accès)", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);
    await signalerRemboursementOuLitige(evenement());
    await testDb.update(users).set({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000) }).where(eq(users.id, manager.id));
    courriel.mockClear();

    await signalerRemboursementOuLitige(evenement());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toHaveLength(1);
    expect(courriel).not.toHaveBeenCalled();
  });

  it("ne touche que le compte du paiement : un autre abonné garde son accès", async () => {
    const concerne = await abonneUnique();
    const autre = await abonneUnique();
    await ligne(concerne.id);
    await ligne(autre.id, { paymentRef: "cs_autre" });

    await signalerRemboursementOuLitige(evenement());

    expect((await compteDe(concerne.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await compteDe(autre.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(autre.id)).toEqual([]);
  });

  it("un ancien paiement remboursé alors qu'un paiement plus récent existe : le paiement passe à « remboursé » mais l'accès est conservé", async () => {
    const manager = await abonneUnique();
    const ancien = await ligne(manager.id, { createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
    const recent = await ligne(manager.id, { paymentRef: "cs_recent" });

    await signalerRemboursementOuLitige(evenement());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect((await ligneDe(ancien.id)).status).toBe("REFUNDED");
    expect((await ligneDe(recent.id)).status).toBe("PAID");
    const [message] = sentryEnvoi.mock.calls[0] as [string];
    expect(message).toContain("accès conservé");
    expect((await journal(manager.id))[0].details).toContain("accès inchangé");
  });
});

describe("remboursement PARTIEL d'un abonnement payé en paiement unique", () => {
  it("ne coupe rien, laisse le paiement « réglé », prévient Sentry (erreur) et le gestionnaire", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement({ montantBrut: 1000, rembourseTotalement: false }));

    const compte = await compteDe(manager.id);
    expect(compte.subscriptionStatus).toBe("ACTIVE");
    expect(compte.subscriptionEndsAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await ligneDe(paiement.id)).status).toBe("PAID");
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string> }];
    expect(message).toContain("remboursé en partie");
    expect(contexte.level).toBe("error");
    expect(contexte.tags.total).toBe("false");
    expect((await journal(manager.id))[0].details).toContain("remboursé en partie");
    expect(courriel).toHaveBeenCalledTimes(1);
  });

  it("deux remboursements partiels différents sont traités chacun, le second qui solde le débit coupe l'accès", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(evenement({ montantBrut: 1000, rembourseTotalement: false }));
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    await signalerRemboursementOuLitige(evenement({ montantBrut: 2900, rembourseTotalement: true }));

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect(await journal(manager.id)).toHaveLength(2);
  });
});

describe("litige sur un abonnement payé en paiement unique", () => {
  const litige = (extra: Partial<EvenementPaiement> = {}) =>
    evenement({ nature: "LITIGE", referenceStripe: "dp_unique", montantBrut: 2900, motif: "fraudulent", reponseAvant: new Date(Date.UTC(2027, 0, 5, 12)), ...extra });

  it("coupe l'accès, passe le paiement à « contesté » et prévient Sentry avec la date limite", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id);

    await signalerRemboursementOuLitige(litige());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await ligneDe(paiement.id)).status).toBe("DISPUTED");
    const [message, contexte] = sentryEnvoi.mock.calls[0] as [string, { level: string; tags: Record<string, string>; extra: Record<string, unknown> }];
    expect(message).toContain("contesté");
    expect(contexte.level).toBe("error");
    expect(contexte.tags).toEqual({ source: "abonnement.remboursement_ou_litige", nature: "LITIGE" });
    expect(contexte.extra).toMatchObject({ reference: "dp_unique", montant: 29, devise: "EUR", motif: "fraudulent", reponseAvant: "2027-01-05T12:00:00.000Z", compte: manager.id });
    const lignes = await journal(manager.id);
    expect(lignes[0].action).toBe("abonnement.litige");
    expect(lignes[0].details).toContain("réponse avant le 5 janvier 2027");
  });

  it("prévient le gestionnaire par e-mail que son accès est suspendu", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await signalerRemboursementOuLitige(litige());

    expect(courriel).toHaveBeenCalledTimes(1);
    expect(courriel.mock.calls[0][0]).toBe(manager.email);
    expect(courriel.mock.calls[0][1]).toBe(TEXTES_SUITE.fr.abonnementLitige.sujet);
  });

  it("un litige rejoué n'agit qu'une fois", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);
    await signalerRemboursementOuLitige(litige());

    await signalerRemboursementOuLitige(litige());

    expect(sentryEnvoi).toHaveBeenCalledTimes(1);
    expect(await journal(manager.id)).toHaveLength(1);
  });

  it("l'ancien paiement contesté alors qu'un plus récent existe : « contesté », accès conservé", async () => {
    const manager = await abonneUnique();
    const ancien = await ligne(manager.id, { createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
    await ligne(manager.id, { paymentRef: "cs_recent" });

    await signalerRemboursementOuLitige(litige());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect((await ligneDe(ancien.id)).status).toBe("DISPUTED");
    expect(courriel).not.toHaveBeenCalled(); // rien n'a changé pour lui : pas d'e-mail de suspension
  });
});

describe("cas limites du paiement unique", () => {
  it("un abonnement dont le compte a été supprimé n'est signalé qu'à Sentry", async () => {
    await ligne(null);

    await signalerRemboursementOuLitige(evenement());

    expect(sentryEnvoi).toHaveBeenCalledTimes(1);
    expect(courriel).not.toHaveBeenCalled();
  });

  it("un paiement qui n'est celui d'aucune session de la plateforme ne change rien", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);
    sessionDuPaiement = null;

    await signalerRemboursementOuLitige(evenement());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
    expect(await journal(manager.id)).toEqual([]);
    expect(sentryEnvoi).not.toHaveBeenCalled();
  });

  it("un paiement qui n'est pas celui du compte (autre session) ne coupe rien", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id, { paymentRef: "cs_autre" });

    await signalerRemboursementOuLitige(evenement());

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
  });

  it("un e-mail qui ne part pas ne fait pas échouer le traitement (le compte est déjà coupé)", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);
    courriel.mockRejectedValue(new Error("SMTP indisponible"));

    await expect(signalerRemboursementOuLitige(evenement())).resolves.toBeUndefined();

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });
});

describe("par le webhook Stripe (débit sans client)", () => {
  const SECRET = "whsec_test_do_not_use_in_production";
  const livrer = (type: string, objet: Record<string, unknown>) => {
    const corps = JSON.stringify({ type, data: { object: objet } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${crypto.createHmac("sha256", SECRET).update(`${t}.${corps}`).digest("hex")}`;
    return request(app).post("/api/payments/stripe/webhook").set("Content-Type", "application/json").set("stripe-signature", signature).send(corps);
  };

  it("charge.refunded sans client : le paiement unique remboursé en totalité coupe l'accès", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id);

    const res = await livrer("charge.refunded", { id: "ch_w", payment_intent: "pi_w", customer: null, amount: 2900, amount_refunded: 2900, refunded: true, currency: "eur" });

    expect(res.status).toBe(200);
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await ligneDe(paiement.id)).status).toBe("REFUNDED");
  });

  it("charge.refunded : « refunded » dit par Stripe suffit, même sans montant du débit", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await livrer("charge.refunded", { id: "ch_w5", payment_intent: "pi_w5", refunded: true, amount_refunded: 2900, currency: "eur" });

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("charge.refunded : un remboursement partiel du débit ne coupe pas (le webhook transmet bien le montant du débit)", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await livrer("charge.refunded", { id: "ch_w2", payment_intent: "pi_w2", customer: null, amount: 2900, amount_refunded: 1000, refunded: false, currency: "eur" });

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("ACTIVE");
  });

  it("charge.refunded : le total se déduit du montant du débit quand `refunded` est absent", async () => {
    const manager = await abonneUnique();
    await ligne(manager.id);

    await livrer("charge.refunded", { id: "ch_w3", payment_intent: "pi_w3", amount: 2900, amount_refunded: 2900, currency: "eur" });

    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
  });

  it("charge.dispute.created sans client : le paiement unique contesté coupe l'accès", async () => {
    const manager = await abonneUnique();
    const paiement = await ligne(manager.id);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string }) => {
        appels.push({ url, methode: init?.method ?? "GET" });
        if (url.includes("/v1/charges/")) return reponse(true, { id: "ch_d", customer: null });
        return reponse(true, { data: [{ id: "cs_unique" }] });
      })
    );

    const res = await livrer("charge.dispute.created", { id: "dp_w", charge: "ch_d", payment_intent: "pi_d", amount: 2900, currency: "eur", reason: "fraudulent" });

    expect(res.status).toBe(200);
    expect((await compteDe(manager.id)).subscriptionStatus).toBe("EXPIRED");
    expect((await ligneDe(paiement.id)).status).toBe("DISPUTED");
  });

  it("si Stripe échoue à résilier un abonnement par carte associé, le webhook répond en erreur", async () => {
    const manager = await abonneUnique({ stripeSubscriptionId: "sub_1" });
    await ligne(manager.id);
    stubStripe(() => reponse(false, {}, 500));

    const res = await livrer("charge.refunded", { id: "ch_w4", payment_intent: "pi_w4", amount: 2900, amount_refunded: 2900, refunded: true, currency: "eur" });

    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});
