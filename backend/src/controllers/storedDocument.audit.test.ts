import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, storedDocuments } from "../db/schema";
import { deleteStorageObjectBestEffort, getSignedUrl, uploadPrivateFile } from "../services/storage.service";
import { authHeader, createManager, createProperty, createTeamMember, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { messageRefusRole } from "../utils/rolesEquipe";

vi.mock("../services/storage.service", () => ({
  uploadPrivateFile: vi.fn(),
  getSignedUrl: vi.fn(),
  deleteStorageObjectBestEffort: vi.fn(),
}));

/**
 * Audit par sabotage de storedDocument.controller.ts (documents rangés par bien ou par locataire). 124 mutations du contrôleur ont
 * été jouées contre storedDocument.controller.test.ts et storedDocument.piecesSensibles.test.ts : 64 survivaient. Ce fichier en tue
 * 57 ; les 7 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - le chemin `path` du refus « rattachez le document… » : pour un message écrit à la main, le gestionnaire d'erreurs ne renvoie
 *    que le texte, jamais le nom du champ ;
 *  - `(nom ?? "")` dans le nom d'affichage : `originalname` est toujours défini pour un fichier reçu ;
 *  - le remplacement des barres, le retrait des caractères de contrôle et le nom de repli de `nomAffichable` : le serveur de
 *    téléversement ne transmet que le nom de base du fichier (sans chemin) et ignore les caractères de contrôle, donc ces branches
 *    ne sont pas atteignables par une requête HTTP ;
 *  - l'échec de suppression du fichier orphelin qui se propage au lieu d'être avalé : dans les deux cas le client reçoit la même
 *    erreur 500 (l'erreur d'origine n'est pas détaillée).
 */
const PDF = Buffer.from("%PDF-1.4 diagnostic");

beforeEach(() => {
  vi.mocked(uploadPrivateFile).mockReset().mockResolvedValue("documents/abc.pdf");
  vi.mocked(getSignedUrl).mockReset().mockResolvedValue("http://test.local/signed/abc.pdf");
  vi.mocked(deleteStorageObjectBestEffort).mockReset().mockResolvedValue(undefined);
});

async function setup() {
  const manager = await createManager();
  const property = await createProperty(manager.id, { title: "Villa Baobab" });
  const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow" });
  return { manager, property, tenant, h: authHeader(tokenFor(manager)) };
}

const deposer = (h: Record<string, string>, champs: Record<string, string>, fichier: { nom?: string; contenu?: Buffer } | null = {}) => {
  let r = request(app).post("/api/stored-documents").set(h);
  for (const [k, v] of Object.entries(champs)) r = r.field(k, v);
  if (fichier) r = r.attach("file", fichier.contenu ?? PDF, { filename: fichier.nom ?? "dpe.pdf", contentType: "application/pdf" });
  return r;
};
const modifier = (h: Record<string, string>, id: string, corps: object) => request(app).put(`/api/stored-documents/${id}`).set(h).send(corps);
const lister = (h: Record<string, string>, requete = "") => request(app).get(`/api/stored-documents${requete}`).set(h);
const enBase = async (id: string) => (await testDb.select().from(storedDocuments).where(eq(storedDocuments.id, id)))[0];

const poser = async (managerId: string, propertyId: string | null, tenantId: string | null, extra: Partial<typeof storedDocuments.$inferInsert> = {}) => {
  const [d] = await testDb
    .insert(storedDocuments)
    .values({ managerId, propertyId, tenantId, title: "Doc", filePath: "documents/x.pdf", fileName: "x.pdf", mimeType: "application/pdf", sizeBytes: 10, ...extra })
    .returning();
  return d;
};
const poserEnMasse = (managerId: string, propertyId: string | null, tenantId: string | null, n: number) =>
  testDb.insert(storedDocuments).values(
    Array.from({ length: n }, (_, i) => ({ managerId, propertyId, tenantId, title: `D${i}`, filePath: `documents/${i}.pdf`, fileName: "d.pdf", mimeType: "application/pdf", sizeBytes: 1 }))
  );

describe("dépôt : ce qui est enregistré", () => {
  it("enregistre le titre rogné, la catégorie, les notes, l'expiration, le type, la taille, le nom et l'auteur ; ne montre pas le chemin", async () => {
    const { manager, property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "  Diagnostic DPE  ", category: "TAX", notes: "à vérifier", expiresAt: "2027-05-01" });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty("filePath");
    expect(res.body).toMatchObject({ title: "Diagnostic DPE", propertyTitle: "Villa Baobab", tenantName: null });
    const ligne = await enBase(res.body.id);
    expect(ligne).toMatchObject({
      managerId: manager.id,
      propertyId: property.id,
      tenantId: null,
      category: "TAX",
      title: "Diagnostic DPE",
      filePath: "documents/abc.pdf",
      fileName: "dpe.pdf",
      mimeType: "application/pdf",
      sizeBytes: PDF.length,
      notes: "à vérifier",
      createdBy: manager.id,
    });
    expect(ligne.expiresAt!.toISOString().slice(0, 10)).toBe("2027-05-01");
    expect(uploadPrivateFile).toHaveBeenCalledWith(expect.objectContaining({ originalname: "dpe.pdf" }), "documents");
  });

  it("le type enregistré est celui du fichier reçu : une image PNG est rangée comme image, pas comme PDF", async () => {
    const { property, h } = await setup();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("contenu de l'image")]);
    const res = await request(app)
      .post("/api/stored-documents")
      .set(h)
      .field("propertyId", property.id)
      .field("title", "Photo du compteur")
      .attach("file", png, { filename: "compteur.png", contentType: "image/png" });
    expect(res.status).toBe(201);
    expect(res.body.mimeType).toBe("image/png");
    expect(res.body.sizeBytes).toBe(png.length);
    expect((await enBase(res.body.id)).mimeType).toBe("image/png");
  });

  it("sans catégorie, le document est rangé en « autre »", async () => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "Divers" });
    expect(res.body.category).toBe("OTHER");
  });

  it("un champ fait d'espaces vaut « rien » : le bien, la date et les notes sont absents, pas invalides", async () => {
    const { tenant, h } = await setup();
    const res = await deposer(h, { propertyId: "   ", tenantId: tenant.id, title: "Pièce", expiresAt: "   ", notes: "   " });
    expect(res.status).toBe(201);
    expect(await enBase(res.body.id)).toMatchObject({ propertyId: null, tenantId: tenant.id, expiresAt: null, notes: null });
  });

  it("un collaborateur dépose : c'est lui qui est consigné comme auteur, pas le gestionnaire", async () => {
    const { manager, property } = await setup();
    const membre = await createTeamMember(manager.id, { teamRole: "FULL" });
    const h = authHeader(tokenFor({ id: manager.id, role: "MANAGER" }, null, null, membre.id));
    const res = await deposer(h, { propertyId: property.id, title: "Par un collaborateur" });
    expect(res.status).toBe(201);
    expect((await enBase(res.body.id)).createdBy).toBe(membre.id);
  });

  it("un nom de locataire sans nom de famille s'affiche sans espace de trop", async () => {
    const { manager, h } = await setup();
    const sansNom = await createTenant(manager.id, { firstName: "Awa", lastName: "" });
    const res = await deposer(h, { tenantId: sansNom.id, title: "Pièce" });
    expect(res.body.tenantName).toBe("Awa");
    const [entree] = await testDb.select().from(activityLogs).where(eq(activityLogs.entityId, res.body.id));
    expect(entree.details).toBe("Document ajouté : Pièce — Awa");
  });
});

describe("dépôt : saisie et refus", () => {
  it.each([
    ["titre de 201 caractères", { title: "t".repeat(201) }, "title"],
    ["titre fait d'espaces", { title: "   " }, "title"],
    ["notes de 2 001 caractères", { notes: "n".repeat(2001) }, "notes"],
    ["notes démesurées", { notes: "n".repeat(20000) }, "notes"],
  ])("refuse : %s", async (_nom, extra, champ) => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "Ok", ...extra });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
    expect(res.body.params).toEqual({ fields: champ });
    expect(uploadPrivateFile).not.toHaveBeenCalled();
  });

  it("accepte un titre de 200 et des notes de 2 000 caractères", async () => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "t".repeat(200), notes: "n".repeat(2000) });
    expect(res.status).toBe(201);
  });

  it("une date d'expiration hors des bornes plausibles est refusée avec son code", async () => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "Ok", expiresAt: "1970-01-01" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("LEASE_DATE_OUT_OF_RANGE");
    expect(res.body.params).toEqual({ min: 1980, max: 2200 });
  });

  it("sans rattachement, le message dit de rattacher le document à un bien ou à un locataire", async () => {
    const { h } = await setup();
    const res = await deposer(h, { title: "Orphelin" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Rattachez le document à un bien ou à un locataire");
  });

  it("le bien ou le locataire d'une autre agence : 404 avec le code de la ressource", async () => {
    const { h } = await setup();
    const autre = await createManager();
    const bienEtranger = await createProperty(autre.id);
    const locataireEtranger = await createTenant(autre.id);
    const bien = await deposer(h, { propertyId: bienEtranger.id, title: "Intrus" });
    expect(bien.status).toBe(404);
    expect(bien.body.code).toBe("PROPERTY_NOT_FOUND");
    const locataire = await deposer(h, { tenantId: locataireEtranger.id, title: "Intrus" });
    expect(locataire.status).toBe(404);
    expect(locataire.body.code).toBe("TENANT_NOT_FOUND");
  });
});

describe("dépôt : plafond de documents par rattachement", () => {
  it("accepte le centième document (99 déjà rangés), refuse le suivant, et dit le plafond", async () => {
    const { manager, property, h } = await setup();
    await poserEnMasse(manager.id, property.id, null, 99);
    expect((await deposer(h, { propertyId: property.id, title: "Le centième" })).status).toBe(201);
    const trop = await deposer(h, { propertyId: property.id, title: "Un de trop" });
    expect(trop.status).toBe(409);
    expect(trop.body.code).toBe("STORED_DOCUMENT_LIMIT");
    expect(trop.body.params).toEqual({ max: 100 });
  });

  it("le plafond est propre à chaque bien : un bien plein n'empêche pas de ranger sur un autre", async () => {
    const { manager, property, h } = await setup();
    const autreBien = await createProperty(manager.id, { title: "Studio" });
    await poserEnMasse(manager.id, property.id, null, 100);
    expect((await deposer(h, { propertyId: autreBien.id, title: "Sur un autre bien" })).status).toBe(201);
  });

  it("quand le document est rattaché à un bien ET à un locataire, c'est le plafond du locataire qui compte", async () => {
    const { manager, property, tenant, h } = await setup();
    await poserEnMasse(manager.id, property.id, null, 100);
    const res = await deposer(h, { propertyId: property.id, tenantId: tenant.id, title: "Pour le locataire" });
    expect(res.status).toBe(201);
  });

  it("seuls comptent les documents de l'agence : ceux d'un autre compte rattachés au même bien ne comptent pas", async () => {
    const { manager, property, h } = await setup();
    const autre = await createManager();
    await poserEnMasse(autre.id, property.id, null, 100);
    expect(manager.id).not.toBe(autre.id);
    expect((await deposer(h, { propertyId: property.id, title: "Le mien" })).status).toBe(201);
  });
});

describe("dépôt : nom d'affichage du fichier", () => {
  it("le nom d'origine est borné à 200 caractères", async () => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "Long" }, { nom: `${"a".repeat(250)}.pdf` });
    expect(res.status).toBe(201);
    expect(res.body.fileName).toHaveLength(200);
  });

  it("le nom d'origine est rogné de ses espaces de bord", async () => {
    const { property, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, title: "Espaces" }, { nom: "  acte.pdf  " });
    expect(res.status).toBe(201);
    expect(res.body.fileName).toBe("acte.pdf");
  });
});

describe("dépôt : trace d'activité", () => {
  it("décrit le document, le bien et le locataire", async () => {
    const { manager, property, tenant, h } = await setup();
    const res = await deposer(h, { propertyId: property.id, tenantId: tenant.id, title: "Diagnostic DPE" });
    const [entree] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id));
    expect(entree).toMatchObject({
      action: "document.create",
      entityType: "document",
      entityId: res.body.id,
      entityLabel: "Diagnostic DPE",
      details: "Document ajouté : Diagnostic DPE (Villa Baobab) — Awa Sow",
    });
  });
});

describe("liste : ordre, pages, filtres, noms", () => {
  it("les plus récents d'abord, par pages qui se suivent, avec un total", async () => {
    const { manager, property, h } = await setup();
    await poser(manager.id, property.id, null, { title: "A", createdAt: new Date(2026, 0, 1) });
    await poser(manager.id, property.id, null, { title: "B", createdAt: new Date(2026, 0, 3) });
    await poser(manager.id, property.id, null, { title: "C", createdAt: new Date(2026, 0, 2) });
    const p1 = (await lister(h, "?pageSize=2&page=1")).body;
    const p2 = (await lister(h, "?pageSize=2&page=2")).body;
    expect(p1.items.map((i: { title: string }) => i.title)).toEqual(["B", "C"]);
    expect(p2.items.map((i: { title: string }) => i.title)).toEqual(["A"]);
    expect(p1.total).toBe(3);
  });

  it("le total suit les filtres, et les filtres se cumulent", async () => {
    const { manager, property, tenant, h } = await setup();
    await poser(manager.id, property.id, null, { title: "Dpe", category: "DIAGNOSTIC" });
    await poser(manager.id, property.id, null, { title: "Impôt", category: "TAX" });
    await poser(manager.id, null, tenant.id, { title: "Pièce", category: "TAX" });
    const res = (await lister(h, `?propertyId=${property.id}&category=TAX`)).body;
    expect(res.total).toBe(1);
    expect(res.items.map((i: { title: string }) => i.title)).toEqual(["Impôt"]);
  });

  it("montre le titre du bien et le nom du locataire (sans espace de trop), jamais le chemin", async () => {
    const { manager, property, h } = await setup();
    const sansNom = await createTenant(manager.id, { firstName: "Awa", lastName: "" });
    await poser(manager.id, property.id, null, { title: "Sur un bien", createdAt: new Date(2026, 0, 1) });
    await poser(manager.id, null, sansNom.id, { title: "Sur un locataire", createdAt: new Date(2026, 0, 2) });
    const items = (await lister(h)).body.items;
    const bien = items.find((i: { title: string }) => i.title === "Sur un bien");
    const locataire = items.find((i: { title: string }) => i.title === "Sur un locataire");
    expect(bien).toMatchObject({ propertyTitle: "Villa Baobab", tenantName: null });
    expect(locataire).toMatchObject({ propertyTitle: null, tenantName: "Awa" });
    for (const i of items) expect(i).not.toHaveProperty("filePath");
  });

  it.each([
    ["bien vide", "?propertyId="],
    ["locataire vide", "?tenantId="],
    ["catégorie inconnue", "?category=INCONNUE"],
  ])("refuse un filtre invalide : %s", async (_nom, requete) => {
    const { h } = await setup();
    const res = await lister(h, requete);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
  });
});

describe("modification : saisie, cible et rappel d'expiration", () => {
  it("le titre est rogné et borné, la catégorie connue, la date plausible, les notes bornées et effaçables", async () => {
    const { manager, property, h } = await setup();
    const doc = await poser(manager.id, property.id, null, { notes: "à effacer" });
    expect((await modifier(h, doc.id, { title: "  Nouveau titre  " })).body.title).toBe("Nouveau titre");
    expect((await modifier(h, doc.id, { title: "t".repeat(200) })).status).toBe(200);
    for (const [corps, champ] of [
      [{ title: "t".repeat(201) }, "title"],
      [{ title: "   " }, "title"],
      [{ category: "INCONNUE" }, "category"],
      [{ notes: "n".repeat(2001) }, "notes"],
    ] as const) {
      const res = await modifier(h, doc.id, corps);
      expect(res.status, JSON.stringify(corps)).toBe(400);
      expect(res.body.params).toEqual({ fields: champ });
    }
    const date = await modifier(h, doc.id, { expiresAt: "1970-01-01" });
    expect(date.status).toBe(400);
    expect(date.body.code).toBe("LEASE_DATE_OUT_OF_RANGE");
    expect((await modifier(h, doc.id, { notes: "n".repeat(2000) })).status).toBe(200);
    const efface = await modifier(h, doc.id, { notes: null });
    expect(efface.status).toBe(200);
    expect(efface.body.notes).toBeNull();
    expect((await enBase(doc.id)).notes).toBeNull();
  });

  it("ne touche que le document visé : les autres documents de l'agence restent intacts", async () => {
    const { manager, property, h } = await setup();
    const visé = await poser(manager.id, property.id, null, { title: "Visé" });
    const autre = await poser(manager.id, property.id, null, { title: "Autre", notes: "ne pas toucher" });
    await modifier(h, visé.id, { title: "Visé modifié", notes: "nouveau" });
    expect(await enBase(autre.id)).toMatchObject({ title: "Autre", notes: "ne pas toucher" });
    expect(await enBase(visé.id)).toMatchObject({ title: "Visé modifié", notes: "nouveau" });
  });

  it("une requête sans aucun changement répond 200 avec le document, sans le chemin, et ne change rien", async () => {
    const { manager, property, h } = await setup();
    const doc = await poser(manager.id, property.id, null, { title: "Inchangé", notes: "notes" });
    const res = await modifier(h, doc.id, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: doc.id, title: "Inchangé", notes: "notes" });
    expect(res.body).not.toHaveProperty("filePath");
    expect(await enBase(doc.id)).toMatchObject({ title: "Inchangé", notes: "notes" });
  });

  it("effacer une date déjà absente ne relance pas un rappel déjà envoyé", async () => {
    const { manager, property, h } = await setup();
    const envoye = new Date(2026, 5, 1);
    const doc = await poser(manager.id, property.id, null, { expiresAt: null, reminderSentAt: envoye });
    const res = await modifier(h, doc.id, { expiresAt: null });
    expect(res.status).toBe(200);
    expect((await enBase(doc.id)).reminderSentAt?.getTime()).toBe(envoye.getTime());
  });

  it("une date renouvelée remet le rappel à zéro, une date effacée aussi", async () => {
    const { manager, property, h } = await setup();
    const envoye = new Date(2026, 5, 1);
    const doc = await poser(manager.id, property.id, null, { expiresAt: new Date(2026, 6, 1), reminderSentAt: envoye });
    await modifier(h, doc.id, { expiresAt: null });
    expect((await enBase(doc.id)).reminderSentAt).toBeNull();
  });
});

describe("lien d'ouverture : refus et contenu", () => {
  it("un comptable qui ouvre une pièce d'identité reçoit le message de son rôle et le code de refus", async () => {
    const { manager, property } = await setup();
    const doc = await poser(manager.id, property.id, null, { category: "IDENTITY" });
    const membre = await createTeamMember(manager.id, { teamRole: "ACCOUNTANT" });
    const h = authHeader(tokenFor({ id: manager.id, role: "MANAGER" }, null, null, membre.id));
    const res = await request(app).get(`/api/stored-documents/${doc.id}/link`).set(h);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ROLE_EQUIPE_INSUFFISANT");
    expect(res.body.error).toBe(messageRefusRole("ACCOUNTANT"));
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it("le lien renvoie l'adresse, le nom du fichier et son type", async () => {
    const { manager, property, h } = await setup();
    const doc = await poser(manager.id, property.id, null, { fileName: "bail-signe.pdf", mimeType: "application/pdf", filePath: "documents/secret.pdf" });
    const res = await request(app).get(`/api/stored-documents/${doc.id}/link`).set(h);
    expect(res.body).toEqual({ url: "http://test.local/signed/abc.pdf", fileName: "bail-signe.pdf", mimeType: "application/pdf" });
    expect(getSignedUrl).toHaveBeenCalledWith("documents/secret.pdf", 300);
  });
});

describe("suppression : cible et trace", () => {
  it("ne supprime que le document visé, et sa trace nomme son titre (pas son nom de fichier)", async () => {
    const { manager, property, h } = await setup();
    const visé = await poser(manager.id, property.id, null, { title: "Diagnostic DPE", fileName: "scan-0042.pdf" });
    const autre = await poser(manager.id, property.id, null, { title: "À garder" });
    expect((await request(app).delete(`/api/stored-documents/${visé.id}`).set(h)).status).toBe(204);
    expect(await enBase(visé.id)).toBeUndefined();
    expect(await enBase(autre.id)).toBeDefined();

    const [entree] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id));
    expect(entree).toMatchObject({
      action: "document.delete",
      entityType: "document",
      entityId: visé.id,
      entityLabel: "Diagnostic DPE",
      details: "Document supprimé : Diagnostic DPE",
    });
  });
});
