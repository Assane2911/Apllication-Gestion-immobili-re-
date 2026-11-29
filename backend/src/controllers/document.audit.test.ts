import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { agencySettings, contractGuarantors, rentRevisions } from "../db/schema";
import { authHeader, createContract, createInspection, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de document.controller.ts : ce que les tests des documents rendus ne vérifiaient pas.
 * Chaque document (quittance, bail, état des lieux, avenant) porte le nom de l'agence DU BIEN, jamais celui de la première agence
 * de la plateforme, et le bail comme l'avenant ne listent que les garants de CE bail. Les refus d'un identifiant inconnu portent
 * aussi leur message.
 */
async function agence(nom: string) {
  const manager = await createManager();
  await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: nom });
  const property = await createProperty(manager.id);
  const tenant = await createTenant(manager.id);
  return { manager, property, tenant, h: authHeader(tokenFor(manager)) };
}
const lire = (url: string, h: Record<string, string>) => request(app).get(url).set(h);

describe("le nom de l'agence est celui de l'agence du bien", () => {
  async function deuxAgences() {
    // La première agence de la plateforme n'est PAS celle du dossier lu : un document qui lirait « la première » se trompe de nom.
    await agence("Agence Alpha");
    return agence("Agence Beta");
  }

  it("quittance", async () => {
    const { property, tenant, h } = await deuxAgences();
    const contract = await createContract(property.id, tenant.id);
    const invoice = await createInvoice(contract.id, { status: "PAID", amountPaid: 500, paidAt: new Date(2026, 5, 2) });

    const html = (await lire(`/api/documents/receipt/${invoice.id}`, h)).text;

    expect(html).toContain("Agence Beta");
    expect(html).not.toContain("Agence Alpha");
  });

  it("bail", async () => {
    const { property, tenant, h } = await deuxAgences();
    const contract = await createContract(property.id, tenant.id);

    const html = (await lire(`/api/documents/lease/${contract.id}`, h)).text;

    expect(html).toContain("Agence Beta");
    expect(html).not.toContain("Agence Alpha");
  });

  it("état des lieux", async () => {
    const { manager, property, tenant, h } = await deuxAgences();
    const contract = await createContract(property.id, tenant.id);
    const inspection = await createInspection(contract, manager.id, { status: "COMPLETED", type: "ENTRY" });

    const html = (await lire(`/api/documents/inspection/${inspection.id}`, h)).text;

    expect(html).toContain("Agence Beta");
    expect(html).not.toContain("Agence Alpha");
  });

  it("avenant de révision de loyer", async () => {
    const { property, tenant, h } = await deuxAgences();
    const contract = await createContract(property.id, tenant.id, { rent: 520 });
    const [revision] = await testDb
      .insert(rentRevisions)
      .values({ contractId: contract.id, previousRent: 480, newRent: 520, effectiveDate: new Date("2026-12-01T00:00:00Z"), method: "AMOUNT", status: "APPLIED" })
      .returning();

    const html = (await lire(`/api/documents/rent-revision/${revision.id}`, h)).text;

    expect(html).toContain("Agence Beta");
    expect(html).not.toContain("Agence Alpha");
  });
});

describe("les garants rendus sont ceux de CE bail", () => {
  async function deuxBaux() {
    const { manager, property, tenant, h } = await agence("Agence Garants");
    const autreBien = await createProperty(manager.id);
    const bail = await createContract(property.id, tenant.id);
    const autre = await createContract(autreBien.id, tenant.id, { status: "ENDED" });
    await testDb.insert(contractGuarantors).values([
      { contractId: bail.id, firstName: "Awa", lastName: "Garantnotre", phone: "+221770000001" },
      { contractId: autre.id, firstName: "Moussa", lastName: "Garantautre", phone: "+221770000002" },
    ]);
    return { bail, h };
  }

  it("bail", async () => {
    const { bail, h } = await deuxBaux();

    const html = (await lire(`/api/documents/lease/${bail.id}`, h)).text;

    expect(html).toContain("Garantnotre");
    expect(html).not.toContain("Garantautre");
  });

  it("avenant de révision de loyer", async () => {
    const { bail, h } = await deuxBaux();
    const [revision] = await testDb
      .insert(rentRevisions)
      .values({ contractId: bail.id, previousRent: 480, newRent: 520, effectiveDate: new Date("2026-12-01T00:00:00Z"), method: "AMOUNT", status: "APPLIED" })
      .returning();

    const html = (await lire(`/api/documents/rent-revision/${revision.id}`, h)).text;

    expect(html).toContain("Garantnotre");
    expect(html).not.toContain("Garantautre");
  });
});

describe("identifiant inconnu : le refus porte son texte", () => {
  it.each([
    ["/api/documents/receipt/inconnu", "INVOICE_NOT_FOUND", "Facture introuvable"],
    ["/api/documents/lease/inconnu", "CONTRACT_NOT_FOUND", "Contrat introuvable"],
    ["/api/documents/inspection/inconnu", "INSPECTION_NOT_FOUND", "État des lieux introuvable"],
    ["/api/documents/rent-revision/inconnu", "REVISION_NOT_FOUND", "Révision introuvable"],
  ])("%s", async (url, code, message) => {
    const { h } = await agence("Agence Refus");

    const res = await lire(url, h);

    expect([res.status, res.body.code, res.body.error]).toEqual([404, code, message]);
  });
});
