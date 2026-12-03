import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { activityLogs, contractGuarantors } from "../db/schema";
import { authHeader, createContract, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de guarantor.controller.ts (les garants d'un bail : saisie validée, plafond de cinq, isolation entre
 * agences, journal d'activité).
 * 133 mutations du contrôleur ont été jouées contre guarantor.test.ts, bail.garantsColocataires.verrou.test.ts,
 * refusUniforme.test.ts, isolationAgences.test.ts et sansCaractereNul.test.ts : 81 survivaient. Ce fichier en tue 66 ; les 15 autres
 * n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - les messages des champs validés par zod autrement que par `.refine()` (prénom, nom, courriel, les trois messages du montant) :
 *    le gestionnaire d'erreurs ne renvoie que les messages des `.refine()` (ici, celui du téléphone) et désigne les autres par le
 *    nom du champ. Le texte de ces messages n'atteint jamais le client ;
 *  - l'exclusion de l'infini du montant (`.finite()`) : « 1e999 » devient `Infinity`, que le plafond (`.max()`) refuse de toute façon ;
 *  - le refus rapide d'un bail signé, avant la transaction (quatre mutations : retrait aux trois endroits, ou condition jamais vraie) :
 *    la transaction relit le bail sous verrou et refuse de la même façon. Le refus rapide ne fait qu'épargner une transaction ;
 *  - la civilité et le montant ajoutés explicitement à l'insertion (`civility: body.civility ?? null`, `maxAmount: ... ?? null`,
 *    quatre mutations) : le corps validé les porte déjà (`...body`), et une colonne absente vaut NULL.
 */

const GARANT = { civility: "M", firstName: "Ibrahima", lastName: "Fall", phone: "+221 77 123 45 67", email: "ibrahima@exemple.test", address: "Dakar", maxAmount: 1500000 };

async function agence(titre = "Studio A") {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const property = await createProperty(manager.id, { title: titre });
  const tenant = await createTenant(manager.id);
  const contract = await createContract(property.id, tenant.id, { status: "ACTIVE" });
  return { manager, property, tenant, contract, h: authHeader(tokenFor(manager)) };
}

/** Un second bail de la même agence (un autre bien, un autre locataire). */
async function autreBail(manager: { id: string }) {
  const property = await createProperty(manager.id, { title: "Studio B" });
  const tenant = await createTenant(manager.id);
  return createContract(property.id, tenant.id, { status: "ACTIVE" });
}

const ajouter = (h: Record<string, string>, contractId: string, corps: Record<string, unknown> = GARANT) =>
  request(app).post(`/api/contracts/${contractId}/guarantors`).set(h).send(corps);
const modifier = (h: Record<string, string>, contractId: string, guarantorId: string, corps: Record<string, unknown>) =>
  request(app).put(`/api/contracts/${contractId}/guarantors/${guarantorId}`).set(h).send(corps);
const retirer = (h: Record<string, string>, contractId: string, guarantorId: string) =>
  request(app).delete(`/api/contracts/${contractId}/guarantors/${guarantorId}`).set(h);

const journal = (managerId: string, action: string) =>
  testDb
    .select()
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action)))
    .orderBy(asc(activityLogs.createdAt));

describe("garants — la saisie", () => {
  it("accepte « M », « MME » et l'absence de civilité (nulle), refuse tout autre texte", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, civility: "X" })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, civility: "Monsieur" })).status).toBe(400);
    const nulle = await ajouter(h, contract.id, { ...GARANT, civility: null });
    expect(nulle.status).toBe(201);
    expect(nulle.body.civility).toBeNull();
    const madame = await ajouter(h, contract.id, { ...GARANT, civility: "MME" });
    expect(madame.status).toBe(201);
    expect(madame.body.civility).toBe("MME");
  });

  it("le prénom : obligatoire, sans espaces autour, cent caractères au plus", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, firstName: "" })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, firstName: "    " })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, firstName: "a".repeat(101) })).status).toBe(400);
    const cent = await ajouter(h, contract.id, { ...GARANT, firstName: "a".repeat(100) });
    expect(cent.status).toBe(201);
    expect(cent.body.firstName).toBe("a".repeat(100));
    const espaces = await ajouter(h, contract.id, { ...GARANT, firstName: "  Awa  " });
    expect(espaces.body.firstName).toBe("Awa");
  });

  it("le nom : obligatoire, sans espaces autour, cent caractères au plus", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, lastName: "" })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, lastName: "    " })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, lastName: "b".repeat(101) })).status).toBe(400);
    const cent = await ajouter(h, contract.id, { ...GARANT, lastName: "b".repeat(100) });
    expect(cent.status).toBe(201);
    expect(cent.body.lastName).toBe("b".repeat(100));
    const espaces = await ajouter(h, contract.id, { ...GARANT, lastName: "  Sow  " });
    expect(espaces.body.lastName).toBe("Sow");
  });

  it("le téléphone invalide répond 400 avec la consigne et le code traduisible", async () => {
    const { contract, h } = await agence();

    const res = await ajouter(h, contract.id, { ...GARANT, phone: "0612345678" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PHONE_INVALID");
    expect(res.body.error).toContain("indicatif du pays");
    const ok = await ajouter(h, contract.id, { ...GARANT, phone: "00221 77 123 45 67" });
    expect(ok.status).toBe(201);
    expect(ok.body.phone).toBe("+221771234567");
  });

  it("le courriel : minuscules, espaces retirés, vide ou nul devient nul, invalide refusé", async () => {
    const { contract, h } = await agence();

    const espaces = await ajouter(h, contract.id, { ...GARANT, email: "  Awa@Exemple.TEST  " });
    expect(espaces.status).toBe(201);
    expect(espaces.body.email).toBe("awa@exemple.test");
    expect((await ajouter(h, contract.id, { ...GARANT, email: "" })).body.email).toBeNull();
    expect((await ajouter(h, contract.id, { ...GARANT, email: null })).body.email).toBeNull();
    expect((await ajouter(h, contract.id, { ...GARANT, email: undefined })).body.email).toBeNull();
    expect((await ajouter(h, contract.id, { ...GARANT, email: "pas-un-email" })).status).toBe(400);
  });

  it("l'adresse : sans espaces autour, vide devient nulle, trois cents caractères au plus", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, address: "a".repeat(301) })).status).toBe(400);
    const trois = await ajouter(h, contract.id, { ...GARANT, address: "a".repeat(300) });
    expect(trois.status).toBe(201);
    expect(trois.body.address).toBe("a".repeat(300));
    expect((await ajouter(h, contract.id, { ...GARANT, address: "  Dakar  " })).body.address).toBe("Dakar");
    expect((await ajouter(h, contract.id, { ...GARANT, address: "" })).body.address).toBeNull();
    expect((await ajouter(h, contract.id, { ...GARANT, address: "   " })).body.address).toBeNull();
  });

  it("les notes : sans espaces autour, vides deviennent nulles, mille caractères au plus", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, notes: "n".repeat(1001) })).status).toBe(400);
    const mille = await ajouter(h, contract.id, { ...GARANT, notes: "n".repeat(1000) });
    expect(mille.status).toBe(201);
    expect(mille.body.notes).toBe("n".repeat(1000));
    expect((await ajouter(h, contract.id, { ...GARANT, notes: "  Caution solidaire  " })).body.notes).toBe("Caution solidaire");
    expect((await ajouter(h, contract.id, { ...GARANT, notes: "" })).body.notes).toBeNull();
  });

  it("le montant garanti : strictement positif, un millier de milliards au plus, nul accepté comme « non précisé »", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, { ...GARANT, maxAmount: 0 })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, maxAmount: -1 })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, maxAmount: "abc" })).status).toBe(400);
    expect((await ajouter(h, contract.id, { ...GARANT, maxAmount: 1_000_000_000_001 })).status).toBe(400);
    const plafond = await ajouter(h, contract.id, { ...GARANT, maxAmount: 1_000_000_000_000 });
    expect(plafond.status).toBe(201);
    expect(plafond.body.maxAmount).toBe(1_000_000_000_000);
    expect((await ajouter(h, contract.id, { ...GARANT, maxAmount: null })).body.maxAmount).toBeNull();
  });
});

describe("garants — le bail visé", () => {
  it("un bail inconnu répond 404 CONTRACT_NOT_FOUND aux quatre routes", async () => {
    const { h } = await agence();

    for (const res of [
      await request(app).get("/api/contracts/inconnu/guarantors").set(h),
      await ajouter(h, "inconnu"),
      await modifier(h, "inconnu", "g", { lastName: "X" }),
      await retirer(h, "inconnu", "g"),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Contrat introuvable", code: "CONTRACT_NOT_FOUND" });
    }
  });

  it("le bail d'une autre agence répond comme un bail inconnu, même avec un corps invalide", async () => {
    const { contract } = await agence();
    const intrus = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
    const h = authHeader(tokenFor(intrus));

    for (const res of [
      await request(app).get(`/api/contracts/${contract.id}/guarantors`).set(h),
      await ajouter(h, contract.id),
      // Corps mal formé : l'appartenance est vérifiée AVANT le corps, donc 404 et non 400.
      await ajouter(h, contract.id, { firstName: "" }),
      await modifier(h, contract.id, "g", { firstName: "" }),
      await retirer(h, contract.id, "g"),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Contrat introuvable", code: "CONTRACT_NOT_FOUND" });
    }
  });

  it("retrouve le bien du bail, même quand le bien d'une autre agence a été créé avant", async () => {
    // Le bien de l'autre agence est créé AVANT : une lecture des biens sans filtre le ramènerait en premier.
    const autre = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
    await createProperty(autre.id, { title: "Bien d'une autre agence" });
    const { contract, h } = await agence();

    const res = await ajouter(h, contract.id);

    expect(res.status).toBe(201);
  });
});

describe("garants — la liste", () => {
  it("ne rend que les garants du bail, du plus ancien au plus récent", async () => {
    const { manager, contract, h } = await agence();
    const autre = await autreBail(manager);
    const base = { phone: "+221700000001", lastName: "Test" };
    await testDb.insert(contractGuarantors).values([
      { ...base, contractId: contract.id, firstName: "Troisième", createdAt: new Date(2026, 5, 3) },
      { ...base, contractId: autre.id, firstName: "Ailleurs", createdAt: new Date(2026, 5, 2) },
      { ...base, contractId: contract.id, firstName: "Premier", createdAt: new Date(2026, 5, 1) },
      { ...base, contractId: contract.id, firstName: "Deuxième", createdAt: new Date(2026, 5, 2) },
    ]);

    const res = await request(app).get(`/api/contracts/${contract.id}/guarantors`).set(h);

    expect(res.status).toBe(200);
    expect(res.body.map((g: { firstName: string }) => g.firstName)).toEqual(["Premier", "Deuxième", "Troisième"]);
  });
});

describe("garants — l'ajout", () => {
  it("le plafond de cinq se compte par bail, et le refus porte son code, son message et le plafond", async () => {
    const { manager, contract, h } = await agence();
    const autre = await autreBail(manager);
    for (let i = 0; i < 3; i++) expect((await ajouter(h, contract.id, { ...GARANT, firstName: `A${i}` })).status).toBe(201);
    // Trois garants sur le premier bail : le second bail en accepte encore cinq, et pas un de plus.
    for (let i = 0; i < 5; i++) expect((await ajouter(h, autre.id, { ...GARANT, firstName: `B${i}` })).status).toBe(201);

    const sixieme = await ajouter(h, autre.id);

    expect(sixieme.status).toBe(409);
    expect(sixieme.body).toEqual({ error: "Un bail compte au plus 5 garants.", code: "GUARANTOR_LIMIT", params: { max: 5 } });
    expect(await testDb.select().from(contractGuarantors).where(eq(contractGuarantors.contractId, autre.id))).toHaveLength(5);
  });

  it("le garant est rattaché au bail visé et journalisé avec son nom, le bail et le bien", async () => {
    const { manager, contract, h } = await agence("Villa Rose");

    const res = await ajouter(h, contract.id);

    expect(res.status).toBe(201);
    expect(res.body.contractId).toBe(contract.id);
    expect(res.body).toMatchObject({ civility: "M", firstName: "Ibrahima", lastName: "Fall", maxAmount: 1500000, address: "Dakar" });
    const [entree, ...reste] = await journal(manager.id, "contract.guarantor_add");
    expect(reste).toHaveLength(0);
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Villa Rose",
      details: "Garant ajouté au bail : Ibrahima Fall.",
    });
  });
});

describe("garants — la modification", () => {
  it("refuse une modification vide avec son code et son message", async () => {
    const { contract, h } = await agence();
    const g = await ajouter(h, contract.id);

    const res = await modifier(h, contract.id, g.body.id, {});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Aucune modification fournie.", code: "NOTHING_TO_UPDATE" });
  });

  it("accepte une modification partielle, et la valide comme à la création", async () => {
    const { contract, h } = await agence();
    const g = await ajouter(h, contract.id);

    expect((await modifier(h, contract.id, g.body.id, { firstName: "" })).status).toBe(400);
    const res = await modifier(h, contract.id, g.body.id, { notes: "Reçu le 3 juin" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ notes: "Reçu le 3 juin", firstName: "Ibrahima", lastName: "Fall", address: "Dakar" });
  });

  it("ne modifie que le garant visé, et jamais celui d'un autre bail", async () => {
    const { manager, contract, h } = await agence();
    const premier = await ajouter(h, contract.id, { ...GARANT, firstName: "Premier" });
    const second = await ajouter(h, contract.id, { ...GARANT, firstName: "Second" });
    const autre = await autreBail(manager);
    const etranger = await ajouter(h, autre.id, { ...GARANT, firstName: "Étranger" });

    // Le garant d'un autre bail, visé par le chemin de ce bail : introuvable, et rien ne bouge.
    const refus = await modifier(h, contract.id, etranger.body.id, { lastName: "Pirate" });
    expect(refus.status).toBe(404);

    const ok = await modifier(h, contract.id, second.body.id, { lastName: "Modifié" });
    expect(ok.status).toBe(200);

    const lignes = await testDb.select().from(contractGuarantors);
    const parNom = Object.fromEntries(lignes.map((g: { firstName: string; lastName: string }) => [g.firstName, g.lastName]));
    expect(parNom).toEqual({ Premier: "Fall", Second: "Modifié", Étranger: "Fall" });
    expect(premier.status).toBe(201);
  });

  it("un garant inconnu répond 404 GUARANTOR_NOT_FOUND", async () => {
    const { contract, h } = await agence();

    const res = await modifier(h, contract.id, "inconnu", { lastName: "X" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Garant introuvable", code: "GUARANTOR_NOT_FOUND" });
  });

  it("journalise la modification avec le nom ACTUEL du garant, le bail et le bien", async () => {
    const { manager, contract, h } = await agence("Villa Rose");
    const g = await ajouter(h, contract.id);

    await modifier(h, contract.id, g.body.id, { firstName: "Mamadou", lastName: "Sy" });

    const [entree, ...reste] = await journal(manager.id, "contract.guarantor_update");
    expect(reste).toHaveLength(0);
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Villa Rose",
      details: "Garant modifié : Mamadou Sy.",
    });
  });
});

describe("garants — la suppression", () => {
  it("retire le garant visé seulement, avec le statut 204 et sans corps", async () => {
    const { manager, contract, h } = await agence();
    const premier = await ajouter(h, contract.id, { ...GARANT, firstName: "Premier" });
    const second = await ajouter(h, contract.id, { ...GARANT, firstName: "Second" });
    const autre = await autreBail(manager);
    const etranger = await ajouter(h, autre.id, { ...GARANT, firstName: "Étranger" });

    expect((await retirer(h, contract.id, etranger.body.id)).status).toBe(404);
    const res = await retirer(h, contract.id, second.body.id);

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    const restants = await testDb.select().from(contractGuarantors);
    expect(restants.map((g: { id: string }) => g.id).sort()).toEqual([premier.body.id, etranger.body.id].sort());
  });

  it("un garant inconnu répond 404 GUARANTOR_NOT_FOUND", async () => {
    const { contract, h } = await agence();

    const res = await retirer(h, contract.id, "inconnu");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Garant introuvable", code: "GUARANTOR_NOT_FOUND" });
  });

  it("journalise le retrait avec le nom du garant retiré, le bail et le bien", async () => {
    const { manager, contract, h } = await agence("Villa Rose");
    const g = await ajouter(h, contract.id);

    await retirer(h, contract.id, g.body.id);

    const [entree, ...reste] = await journal(manager.id, "contract.guarantor_delete");
    expect(reste).toHaveLength(0);
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Villa Rose",
      details: "Garant retiré du bail : Ibrahima Fall.",
    });
  });
});
