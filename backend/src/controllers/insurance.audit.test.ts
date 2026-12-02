import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { activityLogs, insurancePolicies } from "../db/schema";
import { authHeader, createInsurancePolicy, createManager, createProperty, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de insurance.controller.ts (polices d'assurance des biens : liste, création, modification, suppression).
 * 107 mutations du contrôleur ont été jouées contre insurance.controller.test.ts : 78 survivaient.
 * Ce fichier en tue 74 ; les 4 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - la devise de repli « EUR » (création et modification) : `prop.currency` est NOT NULL en base, le dernier repli n'est jamais lu ;
 *  - `startDate && …` dans le contrôle des dates : comparer à `undefined` donne toujours faux, la garde est redondante ;
 *  - `.finite()` sur la prime : « 1e999 » devient `Infinity`, que le `.max(1_000_000_000_000)` qui suit refuse déjà.
 */
type Manager = Awaited<ReturnType<typeof createManager>>;

const post = (manager: Manager, body: Record<string, unknown>) =>
  request(app).post("/api/insurance-policies").set(authHeader(tokenFor(manager))).send(body);
const put = (manager: Manager, id: string, body: Record<string, unknown>) =>
  request(app).put(`/api/insurance-policies/${id}`).set(authHeader(tokenFor(manager))).send(body);
const supprimer = (manager: Manager, id: string) => request(app).delete(`/api/insurance-policies/${id}`).set(authHeader(tokenFor(manager)));
const lister = (manager: Manager, query = "") => request(app).get(`/api/insurance-policies${query}`).set(authHeader(tokenFor(manager)));
const journal = (managerId: string) =>
  testDb
    .select()
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.entityType, "insurance")))
    .orderBy(asc(activityLogs.createdAt));
const enBase = async (id: string) => (await testDb.select().from(insurancePolicies).where(eq(insurancePolicies.id, id)))[0];

/** Corps minimal valide pour un bien donné. */
const corps = (propertyId: string, extra: Record<string, unknown> = {}) => ({
  propertyId,
  insurerName: "AXA Habitat",
  policyNumber: "AXA-2026-001",
  expiryDate: "2027-01-01",
  ...extra,
});

describe("POST /api/insurance-policies — contenu enregistré", () => {
  it("enregistre chaque champ saisi, texte nettoyé et prime convertie en nombre", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id); // devise EUR par défaut

    const res = await post(manager, {
      propertyId: property.id,
      insurerName: "  AXA Habitat  ",
      policyNumber: "  AXA-2026-001 ",
      premiumAmount: "240.5",
      currency: "XOF",
      startDate: "2026-01-01",
      expiryDate: "2027-01-01",
      notes: "Franchise 100",
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      propertyId: property.id,
      insurerName: "AXA Habitat",
      policyNumber: "AXA-2026-001",
      premiumAmount: 240.5,
      currency: "XOF",
      notes: "Franchise 100",
    });
    expect(new Date(res.body.startDate).getTime()).toBe(new Date("2026-01-01").getTime());
    expect(new Date(res.body.expiryDate).getTime()).toBe(new Date("2027-01-01").getTime());
    const ligne = await enBase(res.body.id);
    expect(ligne).toMatchObject({ propertyId: property.id, insurerName: "AXA Habitat", policyNumber: "AXA-2026-001", premiumAmount: 240.5, currency: "XOF", notes: "Franchise 100" });
    expect(ligne.startDate?.getTime()).toBe(new Date("2026-01-01").getTime());
    expect(ligne.expiryDate.getTime()).toBe(new Date("2027-01-01").getTime());
  });

  it("accepte une police sans prime, sans devise, sans prise d'effet ni notes", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id, { currency: "XOF" });

    const res = await post(manager, corps(property.id));

    expect(res.status).toBe(201);
    expect(res.body.premiumAmount).toBeNull();
    expect(res.body.startDate).toBeNull();
    expect(res.body.notes).toBeNull();
    expect(res.body.currency).toBe("XOF");
  });

  it("refuse le bien d'une autre agence avec le code PROPERTY_NOT_FOUND, sans rien enregistrer", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id);
    const intrus = await createManager();

    const res = await post(intrus, corps(property.id));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("PROPERTY_NOT_FOUND");
    expect(await testDb.select().from(insurancePolicies)).toHaveLength(0);
  });

  it("trace la création : action, entité, libellé et détail", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id, { title: "Villa Ngor" });

    const res = await post(manager, corps(property.id));

    const traces = await journal(manager.id);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      action: "insurance.create",
      entityType: "insurance",
      entityId: res.body.id,
      entityLabel: "AXA Habitat — AXA-2026-001",
      managerId: manager.id,
      details: "Police d'assurance ajoutée : AXA Habitat, n° AXA-2026-001 (Villa Ngor)",
    });
  });
});

describe("POST /api/insurance-policies — bornes", () => {
  it.each([
    { champ: "insurerName", max: 200 },
    { champ: "policyNumber", max: 100 },
    { champ: "notes", max: 5000 },
  ])("accepte $champ jusqu'à $max caractères et refuse au-delà", async ({ champ, max }) => {
    const manager = await createManager();
    const property = await createProperty(manager.id);

    expect((await post(manager, corps(property.id, { [champ]: "x".repeat(max) }))).status).toBe(201);
    expect((await post(manager, corps(property.id, { [champ]: "x".repeat(max + 1) }))).status).toBe(400);
  });

  it.each(["insurerName", "policyNumber"])("refuse %s vide ou fait seulement d'espaces", async (champ) => {
    const manager = await createManager();
    const property = await createProperty(manager.id);

    expect((await post(manager, corps(property.id, { [champ]: "" }))).status).toBe(400);
    expect((await post(manager, corps(property.id, { [champ]: "   " }))).status).toBe(400);
  });

  it("refuse un identifiant de bien vide", async () => {
    const manager = await createManager();
    expect((await post(manager, corps(""))).status).toBe(400);
  });

  it.each([
    { prime: 0, statut: 400 },
    { prime: -5, statut: 400 },
    { prime: "1e999", statut: 400 },
    { prime: 1_000_000_000_000, statut: 201 },
    { prime: 1_000_000_000_001, statut: 400 },
  ])("répond $statut pour une prime de $prime", async ({ prime, statut }) => {
    const manager = await createManager();
    const property = await createProperty(manager.id);

    expect((await post(manager, corps(property.id, { premiumAmount: prime }))).status).toBe(statut);
  });

  it("exige une échéance postérieure à la prise d'effet, avec un code précis", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id);

    const egale = await post(manager, corps(property.id, { startDate: "2026-06-01", expiryDate: "2026-06-01" }));
    const avant = await post(manager, corps(property.id, { startDate: "2026-06-01", expiryDate: "2026-05-31" }));
    const apres = await post(manager, corps(property.id, { startDate: "2026-06-01", expiryDate: "2026-06-02" }));

    expect(egale.status).toBe(400);
    expect(egale.body.code).toBe("INSURANCE_END_BEFORE_START");
    expect(avant.status).toBe(400);
    expect(avant.body.code).toBe("INSURANCE_END_BEFORE_START");
    expect(apres.status).toBe(201);
  });
});

describe("GET /api/insurance-policies", () => {
  it("ne liste que les polices de l'agence, la plus lointaine échéance d'abord, avec leur bien", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    const proche = await createInsurancePolicy(bien.id, { policyNumber: "P-PROCHE", expiryDate: new Date(2026, 5, 1) });
    const lointaine = await createInsurancePolicy(bien.id, { policyNumber: "P-LOINTAINE", expiryDate: new Date(2028, 5, 1) });
    const milieu = await createInsurancePolicy(bien.id, { policyNumber: "P-MILIEU", expiryDate: new Date(2027, 5, 1) });
    const autre = await createManager();
    const bienAutre = await createProperty(autre.id);
    await createInsurancePolicy(bienAutre.id, { policyNumber: "P-AUTRE" });

    const res = await lister(manager);

    expect(res.status).toBe(200);
    expect(res.body.items.map((p: { id: string }) => p.id)).toEqual([lointaine.id, milieu.id, proche.id]);
    expect(res.body.total).toBe(3);
    expect(res.body.items[0].property.title).toBe("Villa Ngor");
    expect(res.body.items[0].policyNumber).toBe("P-LOINTAINE");
  });

  it("filtre par bien, et refuse un filtre vide", async () => {
    const manager = await createManager();
    const bienA = await createProperty(manager.id);
    const bienB = await createProperty(manager.id);
    const a = await createInsurancePolicy(bienA.id, { policyNumber: "P-A" });
    await createInsurancePolicy(bienB.id, { policyNumber: "P-B" });

    const filtre = await lister(manager, `?propertyId=${bienA.id}`);
    const vide = await lister(manager, "?propertyId=");

    expect(filtre.body.items.map((p: { id: string }) => p.id)).toEqual([a.id]);
    expect(filtre.body.total).toBe(1);
    expect(vide.status).toBe(400);
  });

  it("pagine : la taille de page, le décalage et le total sont ceux de l'agence", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const polices = [];
    for (let i = 0; i < 3; i++) polices.push(await createInsurancePolicy(bien.id, { policyNumber: `P-${i}`, expiryDate: new Date(2027, i, 1) }));
    const autre = await createManager();
    const bienAutre = await createProperty(autre.id);
    await createInsurancePolicy(bienAutre.id);
    await createInsurancePolicy(bienAutre.id);

    const page1 = await lister(manager, "?pageSize=2&page=1");
    const page2 = await lister(manager, "?pageSize=2&page=2");

    // Tri décroissant : P-2, P-1 puis P-0.
    expect(page1.body.items.map((p: { id: string }) => p.id)).toEqual([polices[2].id, polices[1].id]);
    expect(page2.body.items.map((p: { id: string }) => p.id)).toEqual([polices[0].id]);
    expect(page1.body).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2 });
    expect(page2.body).toMatchObject({ total: 3, page: 2, pageSize: 2, totalPages: 2 });
  });
});

describe("PUT /api/insurance-policies/:id", () => {
  it("remplace chaque champ, y compris le bien assuré, sans toucher aux autres polices", async () => {
    const manager = await createManager();
    const bienA = await createProperty(manager.id, { title: "Villa A" });
    const bienB = await createProperty(manager.id, { title: "Villa B" });
    const police = await createInsurancePolicy(bienA.id, { insurerName: "Ancien", policyNumber: "OLD-1", premiumAmount: 100, currency: "EUR", expiryDate: new Date(2026, 5, 1) });
    const voisine = await createInsurancePolicy(bienA.id, { insurerName: "Voisine", policyNumber: "VOIS-1" });

    const res = await put(manager, police.id, {
      propertyId: bienB.id,
      insurerName: "  Nouvel assureur ",
      policyNumber: "NEW-9",
      premiumAmount: 333,
      currency: "XOF",
      startDate: "2026-03-01",
      expiryDate: "2027-09-01",
      notes: "Nouvelles notes",
    });

    expect(res.status).toBe(200);
    const ligne = await enBase(police.id);
    expect(ligne).toMatchObject({ propertyId: bienB.id, insurerName: "Nouvel assureur", policyNumber: "NEW-9", premiumAmount: 333, currency: "XOF", notes: "Nouvelles notes" });
    expect(ligne.startDate?.getTime()).toBe(new Date("2026-03-01").getTime());
    expect(ligne.expiryDate.getTime()).toBe(new Date("2027-09-01").getTime());
    expect(res.body.insurerName).toBe("Nouvel assureur");
    const autre = await enBase(voisine.id);
    expect(autre).toMatchObject({ propertyId: bienA.id, insurerName: "Voisine", policyNumber: "VOIS-1" });
  });

  it("garde la devise demandée, sinon prend celle du bien", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id, { currency: "XOF" });
    const police = await createInsurancePolicy(bien.id, { currency: "EUR" });

    const sansDevise = await put(manager, police.id, corps(bien.id));
    const avecDevise = await put(manager, police.id, corps(bien.id, { currency: "EUR" }));

    expect(sansDevise.body.currency).toBe("XOF");
    expect(avecDevise.body.currency).toBe("EUR");
  });

  it("répond 404 avec un code précis pour la police d'une autre agence, même avec un corps mal formé", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const police = await createInsurancePolicy(bien.id);
    const intrus = await createManager();
    const bienIntrus = await createProperty(intrus.id);

    const res = await put(intrus, police.id, corps(bienIntrus.id));
    const malForme = await put(intrus, police.id, { insurerName: "" });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("INSURANCE_POLICY_NOT_FOUND");
    expect(malForme.status).toBe(404);
    expect(malForme.body.code).toBe("INSURANCE_POLICY_NOT_FOUND");
    expect((await enBase(police.id)).insurerName).toBe("Assureur Test");
  });

  it("répond 404 pour un identifiant inconnu, même quand l'agence a des polices", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    await createInsurancePolicy(bien.id);

    const res = await put(manager, "inconnue", corps(bien.id));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("INSURANCE_POLICY_NOT_FOUND");
  });

  it("refuse de déplacer la police vers le bien d'une autre agence (PROPERTY_NOT_FOUND)", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const police = await createInsurancePolicy(bien.id);
    const autre = await createManager();
    const bienAutre = await createProperty(autre.id);

    const res = await put(manager, police.id, corps(bienAutre.id));

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("PROPERTY_NOT_FOUND");
    expect((await enBase(police.id)).propertyId).toBe(bien.id);
  });

  it("refuse une échéance qui ne suit pas la prise d'effet", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const police = await createInsurancePolicy(bien.id);

    const res = await put(manager, police.id, corps(bien.id, { startDate: "2027-03-01", expiryDate: "2027-03-01" }));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INSURANCE_END_BEFORE_START");
  });

  it("ne remet pas le rappel à zéro quand l'échéance recule", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const envoye = new Date(2026, 4, 1);
    const police = await createInsurancePolicy(bien.id, { expiryDate: new Date(2026, 5, 1), reminderSentAt: envoye });

    const res = await put(manager, police.id, corps(bien.id, { expiryDate: "2026-04-01" }));

    expect(res.status).toBe(200);
    expect((await enBase(police.id)).reminderSentAt?.getTime()).toBe(envoye.getTime());
  });

  it("trace la modification avec le titre du bien désormais assuré", async () => {
    const manager = await createManager();
    const bienA = await createProperty(manager.id, { title: "Villa A" });
    const bienB = await createProperty(manager.id, { title: "Villa B" });
    const police = await createInsurancePolicy(bienA.id);

    await put(manager, police.id, corps(bienB.id, { insurerName: "NSIA", policyNumber: "NSIA-7" }));

    const traces = await journal(manager.id);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      action: "insurance.update",
      entityType: "insurance",
      entityId: police.id,
      entityLabel: "NSIA — NSIA-7",
      managerId: manager.id,
      details: "Police d'assurance modifiée : NSIA, n° NSIA-7 (Villa B)",
    });
  });
});

describe("DELETE /api/insurance-policies/:id", () => {
  it("supprime cette police seulement, répond le message attendu et trace la suppression", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    const police = await createInsurancePolicy(bien.id, { insurerName: "AXA", policyNumber: "AXA-1" });
    const voisine = await createInsurancePolicy(bien.id, { policyNumber: "VOIS-1" });

    const res = await supprimer(manager, police.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: "Police d'assurance supprimée" });
    expect(await enBase(police.id)).toBeUndefined();
    expect(await enBase(voisine.id)).toBeDefined();
    const traces = await journal(manager.id);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      action: "insurance.delete",
      entityType: "insurance",
      entityId: police.id,
      entityLabel: "AXA — AXA-1",
      managerId: manager.id,
      details: "Police d'assurance supprimée : AXA, n° AXA-1 (Villa Ngor)",
    });
  });

  it("répond 404 avec un code précis pour la police d'une autre agence, qui reste en place", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const police = await createInsurancePolicy(bien.id);
    const intrus = await createManager();

    const res = await supprimer(intrus, police.id);

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("INSURANCE_POLICY_NOT_FOUND");
    expect(await enBase(police.id)).toBeDefined();
    expect(await journal(manager.id)).toHaveLength(0);
  });

  it("répond 404 pour un identifiant inconnu, même quand l'agence a des polices", async () => {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const police = await createInsurancePolicy(bien.id);

    const res = await supprimer(manager, "inconnue");

    expect(res.status).toBe(404);
    expect(await enBase(police.id)).toBeDefined();
  });
});
