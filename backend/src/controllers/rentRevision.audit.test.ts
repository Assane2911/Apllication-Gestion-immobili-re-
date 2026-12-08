import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, rentRevisions } from "../db/schema";
import * as emailService from "../services/email.service";
import { authHeader, createContract, createManager, createProperty, createTeamMember, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

// Audit par sabotage de rentRevision.controller.ts : validation du corps (bornes, messages), 404 uniforme, liste, auteur
// de la révision, contenu exact du journal d'activité (création, annulation) et liste des baux à réviser d'un collaborateur.
// Aujourd'hui (horloge figée) : 12 octobre 2026.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-12T09:00:00Z"));
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const tenant = await createTenant(manager.id, { email: "locataire@example.com", firstName: "Awa", lastName: "Ndiaye" });
  const h = authHeader(tokenFor(manager));
  /** Un bail neuf sur un bien qui lui est propre (une seule révision programmée à la fois par bail). */
  async function bail(extra: Record<string, unknown> = {}) {
    const property = await createProperty(manager.id, { title: "Studio A" });
    return createContract(property.id, tenant.id, { rent: 500, startDate: utc("2026-01-01"), endDate: utc("2027-12-31"), status: "ACTIVE", ...extra });
  }
  return { manager, tenant, h, bail };
}

const reviser = (h: Record<string, string>, id: string, corps: Record<string, unknown>) =>
  request(app).post(`/api/contracts/${id}/rent-revisions`).set(h).send({ effectiveDate: "2026-11-01", ...corps });

const journalDe = async (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));

function expectChampRefuse(res: { status: number; body: { code?: string; params?: { fields?: string } } }, champ: string) {
  expect(res.status).toBe(400);
  expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
  expect(res.body.params).toEqual({ fields: champ });
}

describe("validation du corps — bornes des nombres", () => {
  it("un nouveau loyer nul ou négatif est refusé dès la validation", async () => {
    const { h, bail } = await agence();
    const c = await bail();
    expectChampRefuse(await reviser(h, c.id, { mode: "AMOUNT", newRent: -5 }), "newRent");
    expectChampRefuse(await reviser(h, c.id, { mode: "AMOUNT", newRent: 0 }), "newRent");
  });

  it("un nouveau loyer au-dessus du plafond est refusé, le plafond lui-même est accepté", async () => {
    const { h, bail } = await agence();
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "AMOUNT", newRent: 1_000_000_000_001 }), "newRent");
    expect((await reviser(h, (await bail()).id, { mode: "AMOUNT", newRent: 1_000_000_000_000 })).status).toBe(201);
  });

  it("un pourcentage infini est refusé dès la validation", async () => {
    const { h, bail } = await agence();
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "PERCENT", percent: "Infinity" }), "percent");
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "PERCENT", percent: "-Infinity" }), "percent");
  });

  it("chaque valeur d'indice est bornée et finie", async () => {
    const { h, bail } = await agence();
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "INDEX", indexOld: 1_000_000_000_001, indexNew: 100 }), "indexOld");
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "INDEX", indexOld: 100, indexNew: 1_000_000_000_001 }), "indexNew");
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "INDEX", indexOld: "-Infinity", indexNew: 100 }), "indexOld");
    expectChampRefuse(await reviser(h, (await bail()).id, { mode: "INDEX", indexOld: 100, indexNew: "-Infinity" }), "indexNew");
  });
});

describe("validation du corps — nom d'indice et note", () => {
  it("le nom d'indice est limité à 60 caractères, rogné, et peut être nul", async () => {
    const { h, bail } = await agence();
    const base = { mode: "INDEX", indexOld: 140, indexNew: 144 };

    expectChampRefuse(await reviser(h, (await bail()).id, { ...base, indexName: "x".repeat(61) }), "indexName");

    const soixante = await reviser(h, (await bail()).id, { ...base, indexName: "x".repeat(60) });
    expect(soixante.status).toBe(201);
    expect(soixante.body.indexName).toBe("x".repeat(60));

    // Les espaces autour ne comptent pas dans la limite et ne sont pas conservés.
    const rogne = await reviser(h, (await bail()).id, { ...base, indexName: `  ${"y".repeat(60)}  ` });
    expect(rogne.status).toBe(201);
    expect(rogne.body.indexName).toBe("y".repeat(60));

    const nul = await reviser(h, (await bail()).id, { ...base, indexName: null });
    expect(nul.status).toBe(201);
    expect(nul.body.indexName).toBeNull();
  });

  it("la note accepte 1 000 caractères, est rognée, et peut être nulle", async () => {
    const { h, bail } = await agence();
    const base = { mode: "AMOUNT", newRent: 540 };

    const mille = await reviser(h, (await bail()).id, { ...base, note: "n".repeat(1000) });
    expect(mille.status).toBe(201);
    expect(mille.body.note).toBe("n".repeat(1000));

    const rognee = await reviser(h, (await bail()).id, { ...base, note: `  ${"m".repeat(1000)}  ` });
    expect(rognee.status).toBe(201);
    expect(rognee.body.note).toBe("m".repeat(1000));

    const nulle = await reviser(h, (await bail()).id, { ...base, note: null });
    expect(nulle.status).toBe(201);
    expect(nulle.body.note).toBeNull();
  });
});

describe("champs obligatoires selon le mode", () => {
  it("chaque oubli renvoie son message explicite et son code", async () => {
    const { h, bail } = await agence();
    const c = await bail();

    const montant = await reviser(h, c.id, { mode: "AMOUNT" });
    expect(montant.status).toBe(400);
    expect(montant.body).toMatchObject({ error: "Indiquez le nouveau loyer.", code: "REVISION_NEW_RENT_REQUIRED" });

    const pourcentage = await reviser(h, c.id, { mode: "PERCENT" });
    expect(pourcentage.status).toBe(400);
    expect(pourcentage.body).toMatchObject({ error: "Indiquez le pourcentage.", code: "REVISION_PERCENT_REQUIRED" });

    const indice = await reviser(h, c.id, { mode: "INDEX", indexOld: 140 });
    expect(indice.status).toBe(400);
    expect(indice.body).toMatchObject({ error: "Indiquez l'ancienne et la nouvelle valeur de l'indice.", code: "REVISION_INDEX_REQUIRED" });
  });

  it("une seule valeur d'indice, l'ancienne ou la nouvelle, ne suffit pas", async () => {
    const { h, bail } = await agence();
    const c = await bail();
    expect((await reviser(h, c.id, { mode: "INDEX", indexNew: 144 })).body.code).toBe("REVISION_INDEX_REQUIRED");
    expect((await reviser(h, c.id, { mode: "INDEX", indexOld: 140 })).body.code).toBe("REVISION_INDEX_REQUIRED");
    expect((await reviser(h, c.id, { mode: "INDEX" })).body.code).toBe("REVISION_INDEX_REQUIRED");
  });

  it("le champ d'un autre mode n'est pas exigé : un pourcentage n'a pas besoin de nouveau loyer", async () => {
    const { h, bail } = await agence();
    expect((await reviser(h, (await bail()).id, { mode: "PERCENT", percent: 3 })).status).toBe(201);
    expect((await reviser(h, (await bail()).id, { mode: "AMOUNT", newRent: 540 })).status).toBe(201);
    expect((await reviser(h, (await bail()).id, { mode: "INDEX", indexOld: 140, indexNew: 144 })).status).toBe(201);
  });
});

describe("contrat introuvable", () => {
  it("un identifiant inconnu et le bail d'une autre agence répondent le même 404, sur les trois routes", async () => {
    const { bail } = await agence();
    const c = await bail();
    const autre = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
    const h = authHeader(tokenFor(autre));
    const attendu = { error: "Contrat introuvable", code: "CONTRACT_NOT_FOUND" };

    for (const id of ["inconnu", c.id]) {
      const liste = await request(app).get(`/api/contracts/${id}/rent-revisions`).set(h);
      expect(liste.status).toBe(404);
      expect(liste.body).toEqual(attendu);
      const creation = await reviser(h, id, { mode: "AMOUNT", newRent: 540 });
      expect(creation.status).toBe(404);
      expect(creation.body).toEqual(attendu);
      const annulation = await request(app).delete(`/api/contracts/${id}/rent-revisions/quelconque`).set(h);
      expect(annulation.status).toBe(404);
      expect(annulation.body).toEqual(attendu);
    }
  });

  it("le corps n'est examiné qu'après l'appartenance : un corps invalide sur le bail d'autrui reste un 404", async () => {
    const { bail } = await agence();
    const c = await bail();
    const autre = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
    const res = await reviser(authHeader(tokenFor(autre)), c.id, { mode: "N'IMPORTE QUOI" });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("CONTRACT_NOT_FOUND");
  });
});

describe("liste des révisions d'un bail", () => {
  it("renvoie les révisions de CE bail, pas celles d'un autre", async () => {
    const { h, bail } = await agence();
    const a = await bail();
    const b = await bail();
    const revA = await reviser(h, a.id, { mode: "AMOUNT", newRent: 540 });
    await reviser(h, b.id, { mode: "AMOUNT", newRent: 560 });

    const res = await request(app).get(`/api/contracts/${a.id}/rent-revisions`).set(h);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ id: revA.body.id, contractId: a.id, newRent: 540 });
  });
});

describe("auteur de la révision", () => {
  it("le propriétaire est consigné sous son propre identifiant", async () => {
    const { manager, h, bail } = await agence();
    const res = await reviser(h, (await bail()).id, { mode: "AMOUNT", newRent: 540 });
    expect(res.status).toBe(201);
    expect(res.body.createdBy).toBe(manager.id);
  });

  it("un collaborateur est consigné sous SON identifiant, pas celui du propriétaire", async () => {
    const { manager, bail } = await agence();
    const agent = await createTeamMember(manager.id, { teamRole: "AGENT" });
    const hAgent = authHeader(tokenFor({ id: manager.id, role: "MANAGER" }, null, null, agent.id));

    const res = await reviser(hAgent, (await bail()).id, { mode: "AMOUNT", newRent: 540 });

    expect(res.status).toBe(201);
    expect(res.body.createdBy).toBe(agent.id);
    const [ligne] = await testDb.select().from(rentRevisions).where(eq(rentRevisions.id, res.body.id));
    expect(ligne.createdBy).toBe(agent.id);
  });
});

describe("journal d'activité", () => {
  it("une révision appliquée immédiatement est journalisée avec son contenu exact", async () => {
    const { manager, h, bail } = await agence();
    const c = await bail();

    const res = await reviser(h, c.id, { mode: "PERCENT", percent: 3, effectiveDate: "2026-10-01" });
    expect(res.status).toBe(201);

    const journal = await journalDe(manager.id);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      action: "contract.rent_revision",
      entityType: "contract",
      entityId: c.id,
      entityLabel: "Studio A — Awa Ndiaye",
      details: "Loyer révisé : 500 € → 515 € à compter du 2026-10-01 (+3 %).",
    });
  });

  it("une révision programmée en montant, dans la devise du bail, sans motif entre parenthèses", async () => {
    const { manager, h, bail } = await agence();
    const c = await bail({ currency: "XOF" });

    await reviser(h, c.id, { mode: "AMOUNT", newRent: 540, effectiveDate: "2026-11-01" });

    const [ligne] = await journalDe(manager.id);
    expect(ligne.details).toBe("Loyer révision programmée : 500 FCFA → 540 FCFA à compter du 2026-11-01.");
    expect(ligne.entityLabel).toBe("Studio A — Awa Ndiaye");
  });

  it("une révision par indice rappelle l'indice et ses deux valeurs", async () => {
    const { manager, h, bail } = await agence();
    const c = await bail();

    await reviser(h, c.id, { mode: "INDEX", indexOld: 140, indexNew: 144, indexName: "IRL", effectiveDate: "2026-11-01", note: "Hausse annuelle" });

    const [ligne] = await journalDe(manager.id);
    expect(ligne.details).toBe("Loyer révision programmée : 500 € → 514,29 € à compter du 2026-11-01 (IRL : 140 → 144).");
  });

  it("l'annulation d'une révision programmée est journalisée avec son contenu exact", async () => {
    const { manager, h, bail } = await agence();
    const c = await bail();
    const creee = await reviser(h, c.id, { mode: "AMOUNT", newRent: 540 });
    await testDb.delete(activityLogs).where(eq(activityLogs.managerId, manager.id));

    const res = await request(app).delete(`/api/contracts/${c.id}/rent-revisions/${creee.body.id}`).set(h);

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    const journal = await journalDe(manager.id);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      action: "contract.rent_revision_cancel",
      entityType: "contract",
      entityId: c.id,
      entityLabel: "Studio A",
      details: "Révision de loyer programmée annulée.",
    });
    const [ligne] = await testDb.select().from(rentRevisions).where(eq(rentRevisions.id, creee.body.id));
    expect(ligne.status).toBe("CANCELLED");
  });
});

describe("baux à réviser d'un collaborateur", () => {
  it("un collaborateur voit les baux de l'agence, pas une liste vide", async () => {
    const { manager, tenant } = await agence();
    const property = await createProperty(manager.id, { title: "Studio B" });
    const contrat = await createContract(property.id, tenant.id, { rent: 500, startDate: utc("2025-11-15"), endDate: utc("2028-12-31"), status: "ACTIVE" });
    const agent = await createTeamMember(manager.id, { teamRole: "AGENT" });
    const hAgent = authHeader(tokenFor({ id: manager.id, role: "MANAGER" }, null, null, agent.id));

    const res = await request(app).get("/api/contracts/revisions-due").set(hAgent);

    expect(res.status).toBe(200);
    expect(res.body.map((b: { contractId: string }) => b.contractId)).toEqual([contrat.id]);
  });
});
