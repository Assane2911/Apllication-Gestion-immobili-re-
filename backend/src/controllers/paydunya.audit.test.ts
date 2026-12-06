import crypto from "crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { invoices, platformSubscriptions } from "../db/schema";
import * as comptePaiement from "../services/comptePaiementAgence.service";
import * as emailService from "../services/email.service";
import * as nonRapproche from "../services/paiementNonRapproche.service";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de paydunya.controller.ts — 120 mutations jouées, 110 attrapées par les tests existants, 10 survivantes :
 * 7 tuées par ce fichier, 3 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (3) :
 *  - `Number(data.invoice?.total_amount)` à la place du test d'absence : `Number(undefined)` vaut `NaN`, comme la valeur de repli.
 *  - `Number.isFinite(paidAmount) &&` de amountMatches : toute comparaison avec `NaN` ou `Infinity` est fausse, `Math.abs(...) < 0.01` refuse déjà.
 *  - `|| !receivedHash` de isAuthentic : un hash vide ne passe de toute façon pas la comparaison de longueur avec le SHA-512 attendu.
 */
const MASTER_KEY = "test-paydunya-master-key-do-not-use-in-production";
const sha512 = (valeur: string) => crypto.createHash("sha512").update(valeur).digest("hex");
const VALID_HASH = sha512(MASTER_KEY);
const JETON = "pd_jeton";

const ipn = (jeton: string | undefined, reference: string | undefined) =>
  request(app)
    .post("/api/payments/paydunya/ipn")
    .send({
      data: JSON.stringify({
        status: "completed",
        hash: VALID_HASH,
        invoice: jeton === undefined ? {} : { token: jeton },
        custom_data: reference === undefined ? {} : { reference },
      }),
    });

function confirmer(options: { total?: number; reference?: string; status?: string } = {}) {
  const corps = {
    response_code: "00",
    status: options.status ?? "completed",
    invoice: { total_amount: options.total ?? 500 },
    ...(options.reference === undefined ? {} : { custom_data: { reference: options.reference } }),
  };
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => corps });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

let signalerAbonnement: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.spyOn(nonRapproche, "signalerPaiementNonRapproche").mockResolvedValue(undefined as never);
  signalerAbonnement = vi.spyOn(nonRapproche, "signalerAbonnementNonRapproche").mockResolvedValue(undefined);
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function loyer(extra: Partial<typeof invoices.$inferInsert> = {}) {
  const manager = await createManager();
  const property = await createProperty(manager.id);
  const tenant = await createTenant(manager.id);
  const contract = await createContract(property.id, tenant.id);
  const invoice = await createInvoice(contract.id, { status: "PENDING", paymentMethod: "PAYDUNYA", paymentRef: JETON, amount: 500, ...extra });
  return { manager, invoice };
}
const facture = async (id: string) => (await testDb.select().from(invoices).where(eq(invoices.id, id)))[0];

async function abonnement(montant: number, paymentRef: string) {
  const manager = await createManager({ subscriptionStatus: "EXPIRED" });
  const [ligne] = await testDb
    .insert(platformSubscriptions)
    .values({ userId: manager.id, plan: "STARTER", amount: montant, status: "PENDING", paymentMethod: "PAYDUNYA", paymentRef, startDate: new Date(2026, 5, 1), endDate: new Date(2026, 6, 1) })
    .returning();
  return { manager, ligne };
}
const abonnementEn = async (id: string) => (await testDb.select().from(platformSubscriptions).where(eq(platformSubscriptions.id, id)))[0];

describe("PayDunya : réponses de succès des notifications ignorées (audit)", () => {
  it("une notification authentique mais incomplète répond 200 { success: true }", async () => {
    const res = await ipn(undefined, "ref");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });

  it("une notification d'agence qui porte une référence d'abonnement répond 200 { success: true }", async () => {
    const CLE_AGENCE = "cle-maitre-de-l-agence";
    vi.spyOn(comptePaiement, "lireIdentifiantsAgence").mockResolvedValue({ masterKey: CLE_AGENCE, privateKey: "p", token: "t", mode: "test" } as never);

    const res = await request(app)
      .post("/api/payments/paydunya/ipn/agence/agence-1")
      .send({ data: JSON.stringify({ hash: sha512(CLE_AGENCE), invoice: { token: JETON }, custom_data: { reference: "sub_utilisateur_1" } }) });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });

  it("une confirmation dont la référence diffère de celle reçue répond 200 { success: true } sans rien solder", async () => {
    const { invoice } = await loyer();
    confirmer({ reference: "autre-reference" });

    const res = await ipn(JETON, invoice.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect((await facture(invoice.id)).status).toBe("PENDING");
  });

  it("une confirmation qui n'est pas « completed » répond 200 { success: true } sans rien solder", async () => {
    const { invoice } = await loyer();
    confirmer({ reference: invoice.id, status: "pending" });

    const res = await ipn(JETON, invoice.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect((await facture(invoice.id)).status).toBe("PENDING");
  });
});

describe("PayDunya : abonnement (audit)", () => {
  it("active l'abonnement qui porte le jeton, pas le premier de la table", async () => {
    const autre = await abonnement(15, "pd_autre_jeton");
    const cible = await abonnement(15, JETON);
    confirmer({ total: 15, reference: `sub_${cible.manager.id}_1` });

    const res = await ipn(JETON, `sub_${cible.manager.id}_1`);

    expect(res.status).toBe(200);
    expect((await abonnementEn(cible.ligne.id)).status).toBe("PAID");
    expect((await abonnementEn(autre.ligne.id)).status).toBe("PENDING");
  });

  it("un écart d'exactement 0,01 est refusé : la tolérance est stricte", async () => {
    const { manager, ligne } = await abonnement(0.01, JETON);
    confirmer({ total: 0.02, reference: `sub_${manager.id}_1` });

    await ipn(JETON, `sub_${manager.id}_1`);

    expect((await abonnementEn(ligne.id)).status).toBe("PENDING");
    expect(signalerAbonnement).toHaveBeenCalledWith({ prestataire: "PAYDUNYA", referencePrestataire: JETON, montant: 0.02, raison: "montant différent de l'abonnement attendu" });
  });
});

describe("PayDunya : loyer au prorata (audit)", () => {
  it("le reste dû d'un loyer au prorata est attendu arrondi au franc entier : 54 838,71 se règle avec 54 839", async () => {
    const { invoice } = await loyer({ amount: 54838.71 });
    confirmer({ total: 54839, reference: invoice.id });

    const res = await ipn(JETON, invoice.id);

    expect(res.status).toBe(200);
    expect((await facture(invoice.id)).status).toBe("PAID");
  });
});
