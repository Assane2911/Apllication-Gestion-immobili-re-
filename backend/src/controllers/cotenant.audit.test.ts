import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { activityLogs, contractCotenants, contracts } from "../db/schema";
import { authHeader, createContract, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de cotenant.controller.ts : 87 variantes du code ont été introduites une à une.
 * Les tests existants (cotenant.test.ts, cotenant.portail.test.ts, …) en attrapaient 45. Les 42 autres
 * se répartissent ainsi :
 *
 *  - 38 tuées par ce fichier : refus d'un identifiant vide, messages et codes de tous les refus (contrat, locataire,
 *    anonymisé, titulaire, plafond avec son paramètre, colocataire introuvable), contrat introuvable sans plantage,
 *    bien lu pour CE contrat, ordre des refus (bail signé avant le locataire), liste limitée au bail, triée par date
 *    d'ajout, avec l'identifiant du lien, plafond compté sur CE bail, retrait limité au lien visé, journal de l'ajout
 *    et du retrait (type, entité, libellé, détail, nom du locataire retiré).
 *  - 4 équivalentes, non testables :
 *      · le texte « Choisissez un locataire. » : message par défaut de zod (`too_small`), masqué par le gestionnaire d'erreurs ;
 *      · `assertBailNonSigne` au retrait : le verrou de ligne pris juste après dans la transaction refuse déjà le même bail
 *        signé, avec la même réponse (à l'ajout, la garde rapide compte : elle passe avant la recherche du locataire) ;
 *      · le repli du journal de retrait quand la fiche du locataire a disparu (2 variantes, `lien.tenantId` et la garde) : la
 *        fiche est lue après le retrait du lien et la contrainte de clé étrangère l'empêche de manquer.
 */
async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const property = await createProperty(manager.id, { title: "Appartement T3" });
  const titulaire = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow", email: "awa@example.com" });
  const coloc = await createTenant(manager.id, { firstName: "Binta", lastName: "Kane", email: "binta@example.com" });
  const contract = await createContract(property.id, titulaire.id, { status: "ACTIVE" });
  return { manager, property, titulaire, coloc, contract, h: authHeader(tokenFor(manager)) };
}

const ajouter = (h: Record<string, string>, contractId: string, tenantId: unknown) =>
  request(app).post(`/api/contracts/${contractId}/cotenants`).set(h).send({ tenantId });

const retirer = (h: Record<string, string>, contractId: string, cotenantId: string) =>
  request(app).delete(`/api/contracts/${contractId}/cotenants/${cotenantId}`).set(h);

const lister = (h: Record<string, string>, contractId: string) => request(app).get(`/api/contracts/${contractId}/cotenants`).set(h);

async function lier(contractId: string, tenantId: string, createdAt?: Date) {
  const [lien] = await testDb
    .insert(contractCotenants)
    .values({ contractId, tenantId, ...(createdAt ? { createdAt } : {}) })
    .returning();
  return lien;
}

async function journal(managerId: string, action: string) {
  const lignes = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));
  return lignes.filter((l: { action: string }) => l.action === action);
}

describe("refus : réponses complètes", () => {
  it("contrat inconnu : 404 « Contrat introuvable » sur les trois routes", async () => {
    const { coloc, h } = await agence();
    const attendu = { error: "Contrat introuvable", code: "CONTRACT_NOT_FOUND" };

    for (const res of [await lister(h, "inconnu"), await ajouter(h, "inconnu", coloc.id), await retirer(h, "inconnu", "x")]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(attendu);
    }
  });

  it("contrat d'une autre agence : même réponse qu'un contrat inconnu", async () => {
    const { contract } = await agence();
    const autre = await createManager({ subscriptionStatus: "ACTIVE" });

    const res = await lister(authHeader(tokenFor(autre)), contract.id);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Contrat introuvable", code: "CONTRACT_NOT_FOUND" });
  });

  it("identifiant de locataire vide : refusé (400) avant toute recherche", async () => {
    const { contract, h } = await agence();

    expect((await ajouter(h, contract.id, "")).status).toBe(400);
    expect((await ajouter(h, contract.id, undefined)).status).toBe(400);
  });

  it("locataire inconnu ou d'une autre agence : 404 « Locataire introuvable »", async () => {
    const { contract, h } = await agence();
    const autre = await createManager({ subscriptionStatus: "ACTIVE" });
    const etranger = await createTenant(autre.id);
    const attendu = { error: "Locataire introuvable", code: "TENANT_NOT_FOUND" };

    for (const res of [await ajouter(h, contract.id, etranger.id), await ajouter(h, contract.id, "inconnu")]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(attendu);
    }
  });

  it("locataire anonymisé : 409 avec son message et son code", async () => {
    const { manager, contract, h } = await agence();
    const anonyme = await createTenant(manager.id, { anonymizedAt: new Date() });

    const res = await ajouter(h, contract.id, anonyme.id);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Ce locataire a été anonymisé : il ne peut pas rejoindre un bail.", code: "TENANT_ANONYMIZED_NO_COTENANT" });
  });

  it("titulaire du bail : 409 avec son message et son code", async () => {
    const { titulaire, contract, h } = await agence();

    const res = await ajouter(h, contract.id, titulaire.id);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Ce locataire est déjà le titulaire du bail.", code: "TENANT_IS_HOLDER" });
  });

  it("doublon : 409 avec son message et son code", async () => {
    const { coloc, contract, h } = await agence();
    await ajouter(h, contract.id, coloc.id);

    const res = await ajouter(h, contract.id, coloc.id);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Ce locataire est déjà colocataire de ce bail.", code: "TENANT_ALREADY_COTENANT" });
  });

  it("plafond atteint : 409 avec son code et le maximum en paramètre", async () => {
    const { manager, contract, h } = await agence();
    for (let i = 0; i < 5; i++) await lier(contract.id, (await createTenant(manager.id, { email: `p${i}@example.com` })).id);
    const sixieme = await createTenant(manager.id, { email: "sixieme@example.com" });

    const res = await ajouter(h, contract.id, sixieme.id);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Un bail compte au plus 5 colocataires en plus du titulaire.", code: "COTENANT_LIMIT", params: { max: 5 } });
  });

  it("retrait d'un lien inconnu : 404 « Colocataire introuvable »", async () => {
    const { contract, h } = await agence();

    const res = await retirer(h, contract.id, "inconnu");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Colocataire introuvable", code: "COTENANT_NOT_FOUND" });
  });
});

describe("ordre des contrôles", () => {
  it("un bail signé est refusé avant même de chercher le locataire", async () => {
    const { contract, h } = await agence();
    await testDb.update(contracts).set({ signedByTenantAt: new Date() }).where(eq(contracts.id, contract.id));

    const res = await ajouter(h, contract.id, "locataire-inconnu");

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("LEASE_SIGNED_COTENANTS_LOCKED");
  });
});

describe("le bien lu est celui du contrat", () => {
  it("un bien d'une autre agence, créé avant, ne fait pas refuser le contrat de la nôtre", async () => {
    const etranger = await createManager({ subscriptionStatus: "ACTIVE" });
    await createProperty(etranger.id, { title: "Bien étranger créé en premier" });
    const { manager, coloc, contract, h } = await agence();

    expect((await lister(h, contract.id)).status).toBe(200);
    expect((await ajouter(h, contract.id, coloc.id)).status).toBe(201);

    const [ligne] = await journal(manager.id, "contract.cotenant_add");
    expect(ligne.entityLabel).toBe("Appartement T3");
  });
});

describe("liste", () => {
  it("ne montre que les colocataires de CE bail, dans l'ordre d'ajout, avec l'identifiant du lien", async () => {
    const { manager, property, coloc, contract, h } = await agence();
    const seconde = await createTenant(manager.id, { firstName: "Mamadou", lastName: "Ba", email: "mamadou@example.com" });
    const voisin = await createTenant(manager.id, { email: "voisin@example.com" });
    const autreBail = await createContract(property.id, (await createTenant(manager.id, { email: "autre-titulaire@example.com" })).id, { status: "ENDED" });
    // Fiches créées et liens insérés dans l'ordre « Binta » puis « Mamadou », mais datés à l'inverse : seul le tri par
    // date d'ajout donne « Mamadou » puis « Binta » (ni l'ordre des fiches ni celui des insertions n'y mène).
    const lienColoc = await lier(contract.id, coloc.id, new Date("2026-01-02T10:00:00Z"));
    const lienSeconde = await lier(contract.id, seconde.id, new Date("2026-01-01T10:00:00Z"));
    await lier(autreBail.id, voisin.id, new Date("2026-01-03T10:00:00Z"));

    const res = await lister(h, contract.id);

    expect(res.status).toBe(200);
    expect(res.body.map((l: { id: string; tenant: { firstName: string } }) => [l.id, l.tenant.firstName])).toEqual([
      [lienSeconde.id, "Mamadou"],
      [lienColoc.id, "Binta"],
    ]);
  });
});

describe("plafond", () => {
  it("compte les colocataires de CE bail, pas ceux des autres baux de l'agence", async () => {
    const { manager, property, coloc, contract, h } = await agence();
    const autreBail = await createContract(property.id, (await createTenant(manager.id, { email: "autre-titulaire@example.com" })).id, { status: "ENDED" });
    for (let i = 0; i < 5; i++) await lier(autreBail.id, (await createTenant(manager.id, { email: `v${i}@example.com` })).id);

    expect((await ajouter(h, contract.id, coloc.id)).status).toBe(201);
  });
});

describe("retrait", () => {
  it("ne retire que le lien visé, et ne touche pas aux autres colocataires du bail", async () => {
    const { manager, coloc, contract, h } = await agence();
    const seconde = await createTenant(manager.id, { email: "seconde@example.com" });
    const premier = await lier(contract.id, coloc.id, new Date("2026-01-01T10:00:00Z"));
    const second = await lier(contract.id, seconde.id, new Date("2026-01-02T10:00:00Z"));

    const res = await retirer(h, contract.id, second.id);

    expect(res.status).toBe(204);
    const restants = await testDb.select().from(contractCotenants);
    expect(restants.map((l: { id: string }) => l.id)).toEqual([premier.id]);
  });
});

describe("journal d'activité", () => {
  it("l'ajout est journalisé : type, bail, libellé du bien et nom du colocataire", async () => {
    const { manager, coloc, contract, h } = await agence();
    await ajouter(h, contract.id, coloc.id);

    const lignes = await journal(manager.id, "contract.cotenant_add");

    expect(lignes).toHaveLength(1);
    expect(lignes[0]).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement T3",
      details: "Colocataire ajouté au bail : Binta Kane.",
    });
  });

  it("le retrait est journalisé : action, type, bail, libellé du bien et nom du colocataire retiré (pas du titulaire)", async () => {
    const { manager, coloc, contract, h } = await agence();
    const lien = await ajouter(h, contract.id, coloc.id);

    await retirer(h, contract.id, lien.body.id);
    const lignes = await journal(manager.id, "contract.cotenant_remove");

    expect(lignes).toHaveLength(1);
    expect(lignes[0]).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement T3",
      details: "Colocataire retiré du bail : Binta Kane.",
    });
  });
});
