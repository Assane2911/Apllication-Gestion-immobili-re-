import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { contractGuarantors, contracts } from "../db/schema";
import * as emailService from "../services/email.service";
import { authHeader, createContract, createInspection, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de contract.controller.ts : ce que les tests des baux ne vérifiaient pas.
 * Les bornes de la saisie (dépôt négatif, clauses, droit applicable, durée de renouvellement, nombre de retenues), la fiche d'un bail
 * qui ne montre que SES factures, la suppression qu'aucune facture d'un autre bail ne bloque, la restitution du dépôt qui n'écrit que
 * dans CE bail, et les courses entre la lecture et l'écriture (bail disparu, bail déjà clos, facture réglée arrivée entre-temps).
 */
beforeEach(() => {
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false, messageId: "m1" } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function agence() {
  const manager = await createManager();
  const property = await createProperty(manager.id);
  const tenant = await createTenant(manager.id);
  return { manager, property, tenant, h: authHeader(tokenFor(manager)) };
}
const corps = (propertyId: string, tenantId: string, plus: Record<string, unknown> = {}) => ({
  propertyId,
  tenantId,
  rent: 500,
  deposit: 1000,
  startDate: "2026-01-01",
  endDate: "2027-01-01",
  ...plus,
});

const TRANSACTION_REELLE = testDb.transaction.bind(testDb);
/** Fait arriver un changement dans la base JUSTE avant l'ouverture de la première transaction : une autre requête est passée avant. */
function avantTransaction(action: () => Promise<unknown>) {
  let fait = false;
  vi.spyOn(testDb, "transaction").mockImplementation((async (rappel: never, config?: never) => {
    if (!fait) {
      fait = true;
      await action();
    }
    return TRANSACTION_REELLE(rappel, config);
  }) as never);
}

describe("bornes de la saisie d'un bail", () => {
  it("refuse un dépôt négatif ; accepte des clauses de 10 000 caractères et un droit applicable de 300 caractères", async () => {
    const { property, tenant, h } = await agence();

    const negatif = await request(app).post("/api/contracts").set(h).send(corps(property.id, tenant.id, { deposit: -1 }));
    const clauses = await request(app).post("/api/contracts").set(h).send(corps(property.id, tenant.id, { terms: "x".repeat(10000), applicableLaw: "d".repeat(300) }));

    expect(negatif.status).toBe(400);
    expect(clauses.status).toBe(201);
    expect([clauses.body.terms.length, clauses.body.applicableLaw.length]).toEqual([10000, 300]);
  });

  it("un renouvellement peut durer 60 mois, pas 61", async () => {
    const { property, tenant, h } = await agence();
    const bail = await createContract(property.id, tenant.id, { status: "ACTIVE", startDate: new Date(2026, 0, 1), endDate: new Date(2026, 11, 31) });

    const trop = await request(app).post(`/api/contracts/${bail.id}/renew`).set(h).send({ months: 61 });
    const limite = await request(app).post(`/api/contracts/${bail.id}/renew`).set(h).send({ months: 60 });

    expect(trop.status).toBe(400);
    expect(limite.status).toBe(201);
  });
});

describe("fiche d'un bail", () => {
  it("ne rend que les factures de CE bail", async () => {
    const { manager, property, tenant, h } = await agence();
    const autreBien = await createProperty(manager.id);
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    const autre = await createContract(autreBien.id, tenant.id, { status: "ENDED" });
    const a1 = await createInvoice(bail.id, { periodMonth: 6 });
    const a2 = await createInvoice(bail.id, { periodMonth: 7, dueDate: new Date(2026, 6, 20) });
    await createInvoice(autre.id, { periodMonth: 6 });

    const res = await request(app).get(`/api/contracts/${bail.id}`).set(h);

    expect((res.body.invoices as Array<{ id: string }>).map((f) => f.id)).toEqual([a2.id, a1.id]);
  });

  it("ne rend que les garants de CE bail", async () => {
    const { manager, property, tenant, h } = await agence();
    const autreBien = await createProperty(manager.id);
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    const autre = await createContract(autreBien.id, tenant.id, { status: "ENDED" });
    await testDb.insert(contractGuarantors).values([
      { contractId: bail.id, firstName: "Awa", lastName: "Diop", phone: "+221770000001" },
      { contractId: autre.id, firstName: "Moussa", lastName: "Ba", phone: "+221770000002" },
    ]);

    const res = await request(app).get(`/api/contracts/${bail.id}`).set(h);

    expect((res.body.guarantors as Array<{ firstName: string }>).map((g) => g.firstName)).toEqual(["Awa"]);
  });
});

describe("suppression d'un bail", () => {
  it("une facture réglée d'un AUTRE bail ne la bloque pas", async () => {
    const { manager, property, tenant, h } = await agence();
    const autreBien = await createProperty(manager.id);
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    const autre = await createContract(autreBien.id, tenant.id, { status: "ENDED" });
    await createInvoice(autre.id, { status: "PAID", amountPaid: 500, paidAt: new Date(2026, 5, 2) });

    const res = await request(app).delete(`/api/contracts/${bail.id}`).set(h);

    expect(res.status).toBe(204);
  });

  it("un bail supprimé par une autre requête entre la lecture et l'écriture : 404, pas une panne", async () => {
    const { property, tenant, h } = await agence();
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    avantTransaction(() => testDb.delete(contracts).where(eq(contracts.id, bail.id)));

    const res = await request(app).delete(`/api/contracts/${bail.id}`).set(h);

    expect([res.status, res.body.code]).toEqual([404, "CONTRACT_NOT_FOUND"]);
  });

  it.each([
    ["réglée sans montant encaissé", { status: "PAID" as const, amountPaid: 0 }],
    ["en retard sans montant encaissé", { status: "LATE" as const, amountPaid: 0 }],
    ["en attente avec un paiement partiel", { status: "PENDING" as const, amountPaid: 50 }],
  ])("une facture %s arrivée entre la lecture et l'écriture empêche la suppression (409) et est conservée", async (_nom, facture) => {
    const { property, tenant, h } = await agence();
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    avantTransaction(() => createInvoice(bail.id, facture));

    const res = await request(app).delete(`/api/contracts/${bail.id}`).set(h);

    expect([res.status, res.body.code]).toEqual([409, "CONTRACT_HAS_SETTLED_INVOICES"]);
    expect(await testDb.select().from(contracts).where(eq(contracts.id, bail.id))).toHaveLength(1);
  });
});

describe("modification et renouvellement : courses entre la lecture et l'écriture", () => {
  it("un bail supprimé entre la lecture et l'écriture d'une modification : 404, pas une panne", async () => {
    const { property, tenant, h } = await agence();
    const bail = await createContract(property.id, tenant.id, { status: "ENDED" });
    avantTransaction(() => testDb.delete(contracts).where(eq(contracts.id, bail.id)));

    const res = await request(app).put(`/api/contracts/${bail.id}`).set(h).send({ terms: "Nouvelles clauses" });

    expect([res.status, res.body.code]).toEqual([404, "CONTRACT_NOT_FOUND"]);
  });

  it("un bail clos entre la lecture et la clôture d'un renouvellement n'est pas renouvelé : 409 et aucun nouveau bail", async () => {
    const { property, tenant, h } = await agence();
    const bail = await createContract(property.id, tenant.id, { status: "ACTIVE", startDate: new Date(2026, 0, 1), endDate: new Date(2026, 11, 31) });
    avantTransaction(() => testDb.update(contracts).set({ status: "ENDED" }).where(eq(contracts.id, bail.id)));

    const res = await request(app).post(`/api/contracts/${bail.id}/renew`).set(h).send({ months: 12 });

    expect([res.status, res.body.code]).toEqual([409, "LEASE_RENEWED_OR_CLOSED"]);
    expect(await testDb.select().from(contracts).where(eq(contracts.propertyId, property.id))).toHaveLength(1);
  });
});

describe("restitution du dépôt de garantie", () => {
  it("accepte 20 retenues, et n'écrit que dans CE bail", async () => {
    const { manager, property, tenant, h } = await agence();
    const autreBien = await createProperty(manager.id);
    const bail = await createContract(property.id, tenant.id, { status: "ENDED", deposit: 1000 });
    const autre = await createContract(autreBien.id, tenant.id, { status: "ENDED", deposit: 800 });
    await createInspection(bail, manager.id, { type: "EXIT", status: "COMPLETED" });
    const retenues = Array.from({ length: 20 }, (_, i) => ({ label: `Retenue ${i + 1}`, amount: 1 }));

    const res = await request(app).put(`/api/contracts/${bail.id}/deposit-refund`).set(h).send({ deductions: retenues });

    expect(res.status).toBe(200);
    expect(res.body.depositDeductions).toHaveLength(20);
    const [intact] = await testDb.select().from(contracts).where(eq(contracts.id, autre.id));
    expect([intact.depositRefundedAt, intact.depositDeductions]).toEqual([null, null]);
  });
});
