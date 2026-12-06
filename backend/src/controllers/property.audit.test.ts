import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, properties, storedDocuments } from "../db/schema";
import * as storageService from "../services/storage.service";
import { authHeader, createContract, createExpense, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { MONTANT_MAXIMUM, SURFACE_MAXIMUM } from "../utils/montant";

/**
 * Second audit par sabotage de property.controller.ts : 116 variantes introduites une à une. 93 étaient attrapées par les tests
 * existants (property.controller.test.ts, property.cas.test.ts, bien.proprietaire.durcissement.test.ts, bornesSaisie.test.ts,
 * nettoyageStockage.test.ts, fichiersDeposes.test.ts, equipePlafondFormule.test.ts, isolationAgences.test.ts…) ; ce fichier tue
 * 15 des 23 survivantes :
 *
 *  - les plafonds de surface et de loyer sont stricts à la décimale près (le plafond + 0,5 est refusé, pas seulement le plafond + 1) ;
 *  - les textes des refus que le gestionnaire d'erreurs renvoie tels quels : « Bien introuvable » (détail, modification,
 *    suppression), « Propriétaire invalide », les trois refus de suppression (contrat actif, historique, dépenses) et les deux
 *    refus de modification (statut, devise) ;
 *  - le journal d'activité range la création sous le type « property » ;
 *  - la modification ne touche QUE le bien visé (sans sa clause WHERE, le titre de tous les biens de la base changeait) ;
 *  - la suppression d'un bien retire du stockage les fichiers de ses documents rangés.
 *
 * Huit variantes restent vivantes et sont ÉQUIVALENTES :
 *  - les cinq textes de refus de zod (titre, adresse, surface, loyer, description ≤ …) : ce sont des messages `too_big`, que le
 *    gestionnaire d'erreurs masque (il ne renvoie tel quel que ceux des `.refine()`, marqués `custom`) : la réponse nomme le champ
 *    et rien d'autre, quel que soit le texte ;
 *  - `.finite()` retiré de la surface et du loyer : « 1e999 » devient Infinity, que `.max(...)` refuse tout autant, et sur le
 *    même champ, donc avec la même réponse ;
 *  - `.set({ ...body, imageUrl })` au lieu de ne l'ajouter que s'il existe : drizzle ignore une valeur `undefined` dans `.set`,
 *    l'image enregistrée reste donc intacte.
 */
afterEach(() => {
  vi.restoreAllMocks();
});

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  return { manager, h: authHeader(tokenFor(manager)) };
}

describe("plafonds de saisie, au-delà de la décimale", () => {
  const base = { title: "Studio A", address: "12 rue des Écoles", surface: 28, rent: 250000 };

  it("une surface de plafond + 0,5 est refusée, le plafond lui-même est accepté", async () => {
    const { h } = await agence();

    const refusee = await request(app).post("/api/properties").set(h).send({ ...base, surface: SURFACE_MAXIMUM + 0.5 });
    const acceptee = await request(app).post("/api/properties").set(h).send({ ...base, surface: SURFACE_MAXIMUM });

    expect(refusee.status).toBe(400);
    expect(acceptee.status).toBe(201);
  });

  it("un loyer de plafond + 0,5 est refusé, le plafond lui-même est accepté", async () => {
    const { h } = await agence();

    const refuse = await request(app).post("/api/properties").set(h).send({ ...base, rent: MONTANT_MAXIMUM + 0.5 });
    const accepte = await request(app).post("/api/properties").set(h).send({ ...base, rent: MONTANT_MAXIMUM });

    expect(refuse.status).toBe(400);
    expect(accepte.status).toBe(201);
  });
});

describe("textes des refus", () => {
  it("détail, modification et suppression d'un bien inconnu : « Bien introuvable »", async () => {
    const { h } = await agence();

    const detail = await request(app).get("/api/properties/inconnu").set(h);
    const modif = await request(app).put("/api/properties/inconnu").set(h).send({ title: "Nouveau" });
    const suppr = await request(app).delete("/api/properties/inconnu").set(h);

    expect(detail.body.error).toBe("Bien introuvable");
    expect(modif.body.error).toBe("Bien introuvable");
    expect(suppr.body.error).toBe("Bien introuvable");
  });

  it("un propriétaire inconnu : « Propriétaire invalide »", async () => {
    const { h } = await agence();

    const res = await request(app)
      .post("/api/properties")
      .set(h)
      .send({ title: "Studio A", address: "12 rue des Écoles", surface: 28, rent: 250000, ownerId: "inconnu" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Propriétaire invalide");
  });

  it("modifier le statut ou la devise sous bail actif : le texte du refus nomme le contrat à clôturer", async () => {
    const { manager, h } = await agence();
    const property = await createProperty(manager.id, { status: "OCCUPIED", currency: "XOF" });
    const tenant = await createTenant(manager.id);
    await createContract(property.id, tenant.id, { status: "ACTIVE" });

    const statut = await request(app).put(`/api/properties/${property.id}`).set(h).send({ status: "AVAILABLE" });
    const devise = await request(app).put(`/api/properties/${property.id}`).set(h).send({ currency: "EUR" });

    expect(statut.body.error).toBe("Impossible de changer le statut d'un bien ayant un contrat de location actif. Clôturez d'abord le contrat.");
    expect(devise.body.error).toBe(
      "Impossible de changer la devise d'un bien ayant un contrat de location actif : le contrat et ses factures resteraient dans l'ancienne devise. Clôturez d'abord le contrat."
    );
  });

  it("supprimer un bien : le texte du refus pour un bail actif, un historique de baux, des dépenses", async () => {
    const { manager, h } = await agence();
    const tenant = await createTenant(manager.id);
    const sousBail = await createProperty(manager.id);
    await createContract(sousBail.id, tenant.id, { status: "ACTIVE" });
    const avecHistorique = await createProperty(manager.id);
    await createContract(avecHistorique.id, tenant.id, { status: "ENDED" });
    const avecDepense = await createProperty(manager.id);
    await createExpense(avecDepense.id);

    const actif = await request(app).delete(`/api/properties/${sousBail.id}`).set(h);
    const historique = await request(app).delete(`/api/properties/${avecHistorique.id}`).set(h);
    const depense = await request(app).delete(`/api/properties/${avecDepense.id}`).set(h);

    expect(actif.body.error).toBe("Impossible de supprimer un bien ayant un contrat actif");
    expect(historique.body.error).toBe(
      "Impossible de supprimer un bien ayant un historique de contrats. Veuillez d'abord supprimer les contrats associés."
    );
    expect(depense.body.error).toBe(
      "Impossible de supprimer un bien ayant des dépenses enregistrées : elles disparaîtraient de vos bilans. Supprimez d'abord ces dépenses si c'est une erreur."
    );
  });
});

describe("journal d'activité", () => {
  it("la création d'un bien est rangée sous le type « property »", async () => {
    const { manager, h } = await agence();

    const res = await request(app).post("/api/properties").set(h).send({ title: "Studio A", address: "12 rue des Écoles", surface: 28, rent: 250000 });

    expect(res.status).toBe(201);
    const [ligne] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id));
    expect(ligne).toMatchObject({ action: "property.create", entityType: "property", entityId: res.body.id });
  });
});

describe("modification — le bien visé, et lui seul", () => {
  it("changer le titre d'un bien laisse les autres biens de la base intacts", async () => {
    const { manager, h } = await agence();
    const cible = await createProperty(manager.id, { title: "Villa Ngor" });
    const voisin = await createProperty(manager.id, { title: "Studio Plateau" });
    const autreAgence = await createManager();
    const etranger = await createProperty(autreAgence.id, { title: "Immeuble Almadies" });

    const res = await request(app).put(`/api/properties/${cible.id}`).set(h).send({ title: "Villa Ngor rénovée" });

    expect(res.status).toBe(200);
    const titres = await testDb.select({ id: properties.id, title: properties.title }).from(properties);
    const titreDe = (id: string) => titres.find((p: { id: string }) => p.id === id)?.title;
    expect(titreDe(cible.id)).toBe("Villa Ngor rénovée");
    expect(titreDe(voisin.id)).toBe("Studio Plateau");
    expect(titreDe(etranger.id)).toBe("Immeuble Almadies");
  });
});

describe("suppression — les fichiers des documents rangés partent avec le bien", () => {
  it("chaque fichier des documents du bien est retiré du stockage, pas ceux d'un autre bien", async () => {
    const nettoyage = vi.spyOn(storageService, "deleteStorageObjectBestEffort").mockResolvedValue(undefined);
    const { manager, h } = await agence();
    const bien = await createProperty(manager.id);
    const autre = await createProperty(manager.id);
    const document = (propertyId: string, filePath: string) => ({
      managerId: manager.id,
      propertyId,
      title: "Diagnostic",
      filePath,
      fileName: "diagnostic.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1200,
    });
    await testDb.insert(storedDocuments).values([
      document(bien.id, "documents/diagnostic-1.pdf"),
      document(bien.id, "documents/diagnostic-2.pdf"),
      document(autre.id, "documents/autre-bien.pdf"),
    ]);

    const res = await request(app).delete(`/api/properties/${bien.id}`).set(h);

    expect(res.status).toBe(204);
    const retires = nettoyage.mock.calls.map((appel) => appel[0]);
    expect(retires).toContain("documents/diagnostic-1.pdf");
    expect(retires).toContain("documents/diagnostic-2.pdf");
    expect(retires).not.toContain("documents/autre-bien.pdf");
  });
});
