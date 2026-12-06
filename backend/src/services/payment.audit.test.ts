import crypto from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { ApiError } from "../utils/asyncHandler";
import { initiatePayment, montantEncaisseParLePrestataire, versPlusPetiteUnite } from "./payment.service";

/**
 * Audit par sabotage de payment.service.ts : 242 variantes introduites une à une (unités de la devise, règles d'indisponibilité, forme
 * de la requête Stripe et PayDunya, codes d'erreur, résultat simulé). 219 étaient déjà attrapées par les tests existants ; ce fichier
 * tue les 21 qui survivaient, toutes sur des choses que l'utilisateur ou le prestataire voit réellement :
 *
 *  - l'arrondi d'un montant à trois décimales (dinar koweïtien) et l'aller-retour de montantEncaisseParLePrestataire ;
 *  - le texte et la cause de chaque refus (mode démo, clé Stripe absente, devise refusée, agence sans compte) : le texte part à
 *    l'utilisateur, la cause dans le journal d'exploitation ;
 *  - la requête envoyée à Stripe (méthode POST, type de contenu, clé d'idempotence en SHA-256) et à PayDunya (méthode, type de contenu) :
 *    un prestataire qui reçoit un PUT ou un JSON mal annoncé répond par un refus, que les tests de réponse ne voyaient pas ;
 *  - le texte des erreurs réseau, de réponse illisible et de refus ;
 *  - le résultat d'un paiement réussi, réel ou simulé : moyen, référence, message.
 *
 * Deux variantes restent vivantes et sont ÉQUIVALENTES : la valeur par défaut de `autoRenew` (false) et de `billingCycle` ("MONTHLY")
 * dans la fonction privée initiateStripePayment. Son seul appelant, initiatePayment, passe toujours `autoRenew ?? false` et
 * `billingCycle ?? "MONTHLY"` : le défaut de la fonction privée n'est jamais lu.
 */
const original = {
  demoMode: env.payments.demoMode,
  stripeSecretKey: env.payments.stripeSecretKey,
  stripeWebhookSecret: env.payments.stripeWebhookSecret,
  stripeCurrencies: [...env.payments.stripeCurrencies],
  paydunya: { ...env.payments.paydunya },
};

afterEach(() => {
  env.payments.demoMode = original.demoMode;
  env.payments.stripeSecretKey = original.stripeSecretKey;
  env.payments.stripeWebhookSecret = original.stripeWebhookSecret;
  env.payments.stripeCurrencies = [...original.stripeCurrencies];
  env.payments.paydunya = { ...original.paydunya };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MESSAGE_NEUTRE = "Ce moyen de paiement est momentanément indisponible. Merci d'en choisir un autre ou de réessayer plus tard.";

async function refus(promesse: Promise<unknown>): Promise<ApiError> {
  try {
    await promesse;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("Le paiement aurait dû être refusé");
}

function silencieux() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

function configurerStripe() {
  env.payments.demoMode = false;
  env.payments.stripeSecretKey = "sk_test_fake_key";
  env.payments.stripeWebhookSecret = "whsec_test";
  env.payments.stripeCurrencies = ["EUR"];
}

function configurerPaydunya() {
  env.payments.demoMode = false;
  env.payments.paydunya.masterKey = "master-key";
  env.payments.paydunya.privateKey = "private-key";
  env.payments.paydunya.token = "token";
}

const payerStripe = (email = "test@test.local") =>
  initiatePayment({ method: "STRIPE", currency: "EUR", amount: 29, invoiceId: "inv-1", usage: "ABONNEMENT", payerEmail: email });
const payerPaydunya = () =>
  initiatePayment({ method: "PAYDUNYA", currency: "XOF", amount: 15000, invoiceId: "inv-1", usage: "ABONNEMENT", payerEmail: "test@test.local" });

describe("montants — arrondi à la plus petite unité de la devise", () => {
  it("trois décimales : un montant qui n'est pas au millième près est ARRONDI, jamais envoyé fractionnaire", () => {
    // 12,3456 KWD × 1000 = 12345,6 : Stripe n'accepte qu'un entier.
    expect(versPlusPetiteUnite(12.3456, "KWD")).toBe(12346);
  });

  it("l'aller-retour arrondit à ce que le prestataire encaisse réellement (euro : au centime)", () => {
    expect(montantEncaisseParLePrestataire(12.346, "EUR")).toBe(12.35);
  });
});

describe("refus d'un moyen de paiement — texte pour l'utilisateur, cause pour le journal", () => {
  it("mode démo désactivé : 400, texte, code, et cause journalisée", async () => {
    env.payments.demoMode = false;
    const journal = silencieux();

    const erreur = await refus(initiatePayment({ method: "DEMO", currency: "EUR", amount: 1, invoiceId: "inv-1", usage: "ABONNEMENT", payerEmail: "a@b.c" }));

    expect(erreur.statusCode).toBe(400);
    expect(erreur.message).toBe("Le mode démo n'est pas disponible sur cette plateforme.");
    expect(erreur.code).toBe("PAYMENT_DEMO_UNAVAILABLE");
    expect(journal).toHaveBeenCalledWith("[paiement] DEMO refusé : mode démo désactivé.");
  });

  it("clé Stripe absente : 503 avec le texte neutre (sans révéler la configuration), cause dans le journal", async () => {
    configurerStripe();
    env.payments.stripeSecretKey = "";
    const journal = silencieux();

    const erreur = await refus(payerStripe());

    expect(erreur.statusCode).toBe(503);
    expect(erreur.message).toBe(MESSAGE_NEUTRE);
    expect(erreur.code).toBe("PAYMENT_METHOD_UNAVAILABLE");
    expect(journal).toHaveBeenCalledWith("[paiement] STRIPE refusé : STRIPE_SECRET_KEY absente.");
  });

  it("devise non acceptée par Stripe : texte avec la devise, paramètre pour la traduction, cause avec la liste autorisée", async () => {
    configurerStripe();
    const journal = silencieux();

    const erreur = await refus(initiatePayment({ method: "STRIPE", currency: "USD", amount: 29, invoiceId: "inv-1", usage: "ABONNEMENT", payerEmail: "a@b.c" }));

    expect(erreur.statusCode).toBe(503);
    expect(erreur.message).toBe("Ce moyen de paiement n'accepte pas les règlements en USD. Merci d'en choisir un autre.");
    expect(erreur.code).toBe("PAYMENT_CURRENCY_UNSUPPORTED");
    expect(erreur.params).toEqual({ currency: "USD" });
    expect(journal).toHaveBeenCalledWith("[paiement] STRIPE refusé : devise USD absente de STRIPE_CURRENCIES (EUR).");
  });

  it("loyer par PayDunya sans compte d'agence : 400, texte qui renvoie vers l'agence, cause dans le journal", async () => {
    configurerPaydunya();
    const journal = silencieux();

    const erreur = await refus(
      initiatePayment({ method: "PAYDUNYA", currency: "XOF", amount: 15000, invoiceId: "inv-1", usage: "LOYER", payerEmail: "a@b.c", compteAgence: null })
    );

    expect(erreur.statusCode).toBe(400);
    expect(erreur.message).toBe(
      "Le paiement du loyer par Mobile Money ou carte n'est pas activé par votre agence. Contactez-la : elle pourra enregistrer votre règlement."
    );
    expect(erreur.code).toBe("RENT_ONLINE_PAYMENT_DISABLED");
    expect(journal).toHaveBeenCalledWith("[paiement] PAYDUNYA refusé : l'agence n'a pas de compte PayDunya actif.");
  });
});

describe("Stripe — requête envoyée et réponses", () => {
  it("POST en formulaire, avec une clé d'idempotence SHA-256 (référence, montant en centimes, 12 premiers signes du hash du payeur)", async () => {
    configurerStripe();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" }) });
    vi.stubGlobal("fetch", fetchMock);

    await payerStripe("Test@Test.Local");

    const [adresse, requete] = fetchMock.mock.calls[0];
    expect(adresse).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(requete.method).toBe("POST");
    expect(requete.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const hashPayeur = crypto.createHash("sha256").update("test@test.local").digest("hex").slice(0, 12);
    expect(requete.headers["Idempotency-Key"]).toBe(`checkout_inv-1_2900_${hashPayeur}`);
  });

  it("paiement accepté : redirection vers Stripe, session enregistrée comme référence", async () => {
    configurerStripe();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" }) }));

    expect(await payerStripe()).toEqual({
      method: "STRIPE",
      status: "REQUIRES_ACTION",
      reference: "cs_1",
      redirectUrl: "https://checkout.stripe.com/c/cs_1",
      message: "Redirection vers Stripe pour finaliser le paiement.",
    });
  });

  it("Stripe injoignable : 502 avec son texte et son code", async () => {
    configurerStripe();
    silencieux();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));

    const erreur = await refus(payerStripe());

    expect(erreur.statusCode).toBe(502);
    expect(erreur.message).toBe("Impossible de contacter Stripe pour le moment. Réessayez plus tard.");
    expect(erreur.code).toBe("PAYMENT_PROVIDER_UNREACHABLE");
  });

  it("réponse de Stripe illisible : 502 avec son texte et son code", async () => {
    configurerStripe();
    silencieux();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => Promise.reject(new SyntaxError("Unexpected token <")) }));

    const erreur = await refus(payerStripe());

    expect(erreur.statusCode).toBe(502);
    expect(erreur.message).toBe("Réponse inattendue de Stripe. Réessayez plus tard.");
    expect(erreur.code).toBe("PAYMENT_PROVIDER_BAD_RESPONSE");
  });

  it("Stripe refuse la session : texte traduit, jamais celui de Stripe", async () => {
    configurerStripe();
    silencieux();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: { message: "Invalid API Key provided: sk_live_****abcd" } }) }));

    const erreur = await refus(payerStripe());

    expect(erreur.statusCode).toBe(502);
    expect(erreur.message).toBe("Échec de l'initialisation du paiement par carte.");
    expect(erreur.message).not.toContain("sk_live");
    expect(erreur.code).toBe("CARD_PAYMENT_INIT_FAILED");
  });
});

describe("PayDunya — requête envoyée et réponse", () => {
  it("POST en JSON vers la création de facture", async () => {
    configurerPaydunya();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ response_code: "00", token: "tok_1", response_text: "https://paydunya.com/checkout/tok_1" }) });
    vi.stubGlobal("fetch", fetchMock);

    await payerPaydunya();

    const [adresse, requete] = fetchMock.mock.calls[0];
    expect(String(adresse)).toMatch(/\/checkout-invoice\/create$/);
    expect(requete.method).toBe("POST");
    expect(requete.headers["Content-Type"]).toBe("application/json");
  });

  it("paiement accepté : redirection vers PayDunya, jeton enregistré comme référence", async () => {
    configurerPaydunya();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ response_code: "00", token: "tok_1", response_text: "https://paydunya.com/checkout/tok_1" }) })
    );

    expect(await payerPaydunya()).toEqual({
      method: "PAYDUNYA",
      status: "REQUIRES_ACTION",
      reference: "tok_1",
      redirectUrl: "https://paydunya.com/checkout/tok_1",
      message: "Redirection vers PayDunya pour finaliser le paiement.",
    });
  });
});

describe("mode démo — résultat simulé de chaque moyen de paiement", () => {
  it("Stripe : moyen STRIPE, payé, message démo, référence demo_stripe_<facture>_<horodatage>", async () => {
    env.payments.demoMode = true;

    const resultat = await payerStripe();

    expect(resultat.method).toBe("STRIPE");
    expect(resultat.status).toBe("PAID");
    expect(resultat.message).toBe("Mode démo — paiement Stripe simulé.");
    expect(resultat.reference).toMatch(/^demo_stripe_inv-1_\d+$/);
  });

  it("PayDunya : moyen PAYDUNYA (et non DEMO), payé, message démo, référence demo_paydunya_<facture>_<horodatage>", async () => {
    env.payments.demoMode = true;

    const resultat = await payerPaydunya();

    expect(resultat.method).toBe("PAYDUNYA");
    expect(resultat.status).toBe("PAID");
    expect(resultat.message).toBe("Mode démo — paiement PayDunya simulé.");
    expect(resultat.reference).toMatch(/^demo_paydunya_inv-1_\d+$/);
  });
});
