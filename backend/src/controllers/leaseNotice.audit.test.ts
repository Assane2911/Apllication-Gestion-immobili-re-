import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { db } from "../db/client";
import { activityLogs, leaseNotices } from "../db/schema";
import { deleteStorageObjectBestEffort, getSignedUrl, uploadPrivateFile } from "../services/storage.service";
import { authHeader, createContract, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

vi.mock("../services/storage.service", () => ({
  uploadPrivateFile: vi.fn(),
  getSignedUrl: vi.fn().mockResolvedValue("http://test.local/signed/conge.pdf"),
  getSignedUrls: vi.fn().mockResolvedValue(new Map()),
  deleteStorageObjectBestEffort: vi.fn().mockResolvedValue(undefined),
}));

/**
 * Audit par sabotage de leaseNotice.controller.ts (congés : enregistrement, modification, retrait, scan, sorties à venir).
 * 152 mutations du contrôleur ont été jouées contre leaseNotice.test.ts et leaseNotice.modification.test.ts : 40 survivaient.
 * Ce fichier en tue 32 ; les 8 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - `managerId: bien.managerId` remplacé par `req.user.userId` (enregistrement, et les quatre traces d'activité) : après
 *    `assertOwnership`, `req.user.userId` EST le gestionnaire du bien, y compris pour un collaborateur (voir identiteJetonPourManager) ;
 *  - retirer la garde de lecture « déjà retiré » : le UPDATE conditionnel (`status = ACTIVE`) qui suit répond le même 409, même code ;
 *  - `req.body ?? {}` : Express 4 fournit toujours un objet (`{}`) quand la requête n'a pas de corps.
 */
const jour = (annee: number, mois: number, j: number) => new Date(Date.UTC(annee, mois - 1, j));

beforeEach(() => {
  vi.mocked(getSignedUrl).mockReset().mockResolvedValue("http://test.local/signed/conge.pdf");
  vi.mocked(uploadPrivateFile).mockReset();
  vi.mocked(deleteStorageObjectBestEffort).mockReset().mockResolvedValue(undefined);
});

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", subscriptionEndsAt: new Date(Date.now() + 30 * 24 * 3600 * 1000) });
  const property = await createProperty(manager.id, { title: "Appartement Plateau" });
  const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Diop" });
  const contract = await createContract(property.id, tenant.id, { status: "ACTIVE", startDate: new Date(2025, 0, 1), endDate: new Date(2028, 0, 1) });
  return { manager, property, tenant, contract, h: authHeader(tokenFor(manager)) };
}

/** Un bail de plus dans la même agence. */
async function autreBail(manager: { id: string }, titre: string, statut: "ACTIVE" | "ENDED" = "ACTIVE") {
  const bien = await createProperty(manager.id, { title: titre });
  const locataire = await createTenant(manager.id, { firstName: "Moussa", lastName: titre });
  return createContract(bien.id, locataire.id, { status: statut, startDate: new Date(2025, 0, 1), endDate: new Date(2028, 0, 1) });
}

const corps = (extra: object = {}) => ({
  givenBy: "LANDLORD",
  deliveryMode: "BAILIFF",
  servedAt: "2026-03-10",
  periodValue: 3,
  periodUnit: "MONTHS",
  bailiffName: "Étude Me Ndiaye",
  actReference: "ACTE-2026-0142",
  reason: "Reprise pour habiter",
  ...extra,
});
const enregistrer = (h: Record<string, string>, contractId: string, body: object = corps()) => request(app).post(`/api/contracts/${contractId}/notices`).set(h).send(body);
const modifier = (h: Record<string, string>, contractId: string, noticeId: string, body: object) => request(app).put(`/api/contracts/${contractId}/notices/${noticeId}`).set(h).send(body);
const retirer = (h: Record<string, string>, contractId: string, noticeId: string) => request(app).post(`/api/contracts/${contractId}/notices/${noticeId}/withdraw`).set(h).send({});
const lister = (h: Record<string, string>, contractId: string) => request(app).get(`/api/contracts/${contractId}/notices`).set(h);
const enBase = async (id: string) => (await testDb.select().from(leaseNotices).where(eq(leaseNotices.id, id)))[0];
const journal = async (managerId: string, action: string) =>
  (await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId))).filter((l: { action: string }) => l.action === action);

async function insererConge(contractId: string, managerId: string, o: Partial<typeof leaseNotices.$inferInsert> = {}) {
  const [conge] = await testDb
    .insert(leaseNotices)
    .values({
      contractId,
      managerId,
      givenBy: "LANDLORD",
      deliveryMode: "BAILIFF",
      servedAt: jour(2026, 3, 10),
      periodValue: 3,
      periodUnit: "MONTHS",
      exitDate: jour(2026, 6, 10),
      ...o,
    })
    .returning();
  return conge;
}

describe("enregistrement : saisie et valeurs enregistrées", () => {
  it.each([
    ["signification trop ancienne", { servedAt: "1970-01-01" }],
    ["sortie trop lointaine", { exitDate: "2300-01-01" }],
  ])("une date hors des bornes plausibles est refusée avec son code et ses bornes : %s", async (_nom, extra) => {
    const { contract, h } = await agence();
    const res = await enregistrer(h, contract.id, corps(extra));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("LEASE_DATE_OUT_OF_RANGE");
    expect(res.body.params).toEqual({ min: 1980, max: 2200 });
  });

  it("la date de signification est obligatoire", async () => {
    const { contract, h } = await agence();
    const { servedAt: _servedAt, ...sans } = corps();
    const res = await enregistrer(h, contract.id, sans);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
    expect(res.body.params).toEqual({ fields: "servedAt" });
  });

  it("la durée du préavis peut arriver sous forme de texte (« 3 ») : elle est convertie", async () => {
    const { contract, h } = await agence();
    const res = await enregistrer(h, contract.id, corps({ periodValue: "3" }));
    expect(res.status).toBe(201);
    expect(res.body.periodValue).toBe(3);
  });

  it("enregistre tel quel l'auteur, le mode de remise, la signification, la durée, l'unité et les textes", async () => {
    const { manager, contract, h } = await agence();
    const res = await enregistrer(h, contract.id, corps({ givenBy: "TENANT", deliveryMode: "EMAIL", periodValue: 30, periodUnit: "DAYS" }));
    expect(res.status).toBe(201);
    const ligne = await enBase(res.body.id);
    expect(ligne).toMatchObject({
      contractId: contract.id,
      managerId: manager.id,
      givenBy: "TENANT",
      deliveryMode: "EMAIL",
      periodValue: 30,
      periodUnit: "DAYS",
      bailiffName: "Étude Me Ndiaye",
      actReference: "ACTE-2026-0142",
      reason: "Reprise pour habiter",
      status: "ACTIVE",
    });
    expect(ligne.servedAt.toISOString().slice(0, 10)).toBe("2026-03-10");
    expect(ligne.exitDate.toISOString().slice(0, 10)).toBe("2026-04-09");
  });

  it("la trace d'activité décrit le congé : auteur, mode, date de sortie, bail et nom du locataire", async () => {
    const { manager, contract, h } = await agence();
    await enregistrer(h, contract.id, corps({ givenBy: "TENANT", deliveryMode: "EMAIL", periodValue: 30, periodUnit: "DAYS" }));
    const [entree] = await journal(manager.id, "contract.lease_notice");
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement Plateau — Awa Diop",
      details: "Congé enregistré (donné par le locataire, EMAIL), sortie prévue le 2026-04-09.",
    });
  });

  it("un congé du bailleur est décrit comme tel", async () => {
    const { manager, contract, h } = await agence();
    await enregistrer(h, contract.id);
    const [entree] = await journal(manager.id, "contract.lease_notice");
    expect(entree.details).toBe("Congé enregistré (donné par le bailleur, BAILIFF), sortie prévue le 2026-06-10.");
  });

  it("un doublon signalé directement par la base (code 23505) répond 409 avec son code ; toute autre panne reste une erreur serveur", async () => {
    const { contract, h } = await agence();
    vi.spyOn(db, "insert").mockImplementationOnce((() => ({ values: () => ({ returning: () => Promise.reject({ code: "23505" }) }) })) as never);
    const doublon = await enregistrer(h, contract.id);
    expect(doublon.status).toBe(409);
    expect(doublon.body.code).toBe("LEASE_NOTICE_ALREADY_ACTIVE");

    vi.spyOn(db, "insert").mockImplementationOnce((() => ({ values: () => ({ returning: () => Promise.reject(new Error("panne de base")) }) })) as never);
    const panne = await enregistrer(h, contract.id);
    expect(panne.status).toBe(500);
    expect(await testDb.select().from(leaseNotices)).toHaveLength(0);
  });
});

describe("liste des congés d'un bail", () => {
  it("le plus récent d'abord", async () => {
    const { manager, contract, h } = await agence();
    const ancien = await insererConge(contract.id, manager.id, { status: "WITHDRAWN", withdrawnAt: new Date(), createdAt: new Date(2026, 0, 1) });
    const recent = await insererConge(contract.id, manager.id, { createdAt: new Date(2026, 1, 1) });
    const res = await lister(h, contract.id);
    expect(res.body.conges.map((c: { id: string }) => c.id)).toEqual([recent.id, ancien.id]);
  });

  it("signale les loyers émis après la sortie du congé en cours, et aucun quand le congé est retiré", async () => {
    const { manager, contract, h } = await agence();
    // Sortie le 10 juin 2026 : les loyers de juillet et août sont « après la sortie », celui de mai non.
    await createInvoice(contract.id, { periodMonth: 5, periodYear: 2026, amount: 500, dueDate: new Date(2026, 4, 5) });
    await createInvoice(contract.id, { periodMonth: 7, periodYear: 2026, amount: 500, dueDate: new Date(2026, 6, 5) });
    await createInvoice(contract.id, { periodMonth: 8, periodYear: 2026, amount: 500, dueDate: new Date(2026, 7, 5) });
    const actif = await insererConge(contract.id, manager.id);
    const avec = await lister(h, contract.id);
    expect(avec.body.facturesApresSortie).toBe(2);
    expect(avec.body.etapes).toEqual({ etatDesLieuxDeSortie: "NONE", depotRestitue: false });

    await retirer(h, contract.id, actif.id);
    const sans = await lister(h, contract.id);
    expect(sans.body.facturesApresSortie).toBe(0);
    expect(sans.body.etapes).toBeNull();
  });

  it("le lien du scan : un lien web complet, en majuscules ou en http, est rendu tel quel sans signature", async () => {
    const { manager, contract, h } = await agence();
    const retire = await insererConge(contract.id, manager.id, { status: "WITHDRAWN", withdrawnAt: new Date(), documentUrl: "http://exemple.test/b.pdf", createdAt: new Date(2026, 0, 1) });
    const actif = await insererConge(contract.id, manager.id, { documentUrl: "HTTPS://EXEMPLE.TEST/A.PDF", createdAt: new Date(2026, 1, 1) });
    const res = await lister(h, contract.id);
    const parId = new Map(res.body.conges.map((c: { id: string; documentUrl: string }) => [c.id, c.documentUrl]));
    expect(parId.get(actif.id)).toBe("HTTPS://EXEMPLE.TEST/A.PDF");
    expect(parId.get(retire.id)).toBe("http://exemple.test/b.pdf");
    expect(getSignedUrl).not.toHaveBeenCalled();
  });
});

describe("modification : cible et trace", () => {
  it("ne touche que le congé visé : un congé retiré du même bail reste intact", async () => {
    const { manager, contract, h } = await agence();
    const retire = await insererConge(contract.id, manager.id, {
      status: "WITHDRAWN",
      withdrawnAt: new Date(2026, 1, 1),
      reason: "ancien motif",
      bailiffName: "Ancien huissier",
      servedAt: jour(2025, 10, 1),
      periodValue: 6,
      exitDate: jour(2026, 4, 1),
    });
    const actif = await insererConge(contract.id, manager.id);
    const res = await modifier(h, contract.id, actif.id, { reason: "nouveau motif", periodValue: 1, servedAt: "2026-05-01" });
    expect(res.status).toBe(200);

    const apres = await enBase(retire.id);
    expect(apres).toMatchObject({ reason: "ancien motif", bailiffName: "Ancien huissier", periodValue: 6, status: "WITHDRAWN" });
    expect(apres.servedAt.toISOString().slice(0, 10)).toBe("2025-10-01");
    expect(apres.exitDate.toISOString().slice(0, 10)).toBe("2026-04-01");
    expect((await enBase(actif.id)).reason).toBe("nouveau motif");
  });

  it("la trace décrit le bail et la nouvelle date de sortie", async () => {
    const { manager, contract, h } = await agence();
    const { body } = await enregistrer(h, contract.id);
    await modifier(h, contract.id, body.id, { periodValue: 6 });
    const [entree] = await journal(manager.id, "contract.lease_notice_update");
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement Plateau",
      details: "Congé modifié, sortie prévue le 2026-09-10.",
    });
  });
});

describe("retrait : trace", () => {
  it("la trace décrit le bail et dit que le bail se poursuit", async () => {
    const { manager, contract, h } = await agence();
    const { body } = await enregistrer(h, contract.id);
    await retirer(h, contract.id, body.id);
    const [entree] = await journal(manager.id, "contract.lease_notice_withdraw");
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement Plateau",
      details: "Congé retiré : le bail se poursuit.",
    });
  });
});

describe("scan du congé : contrôles, dossier, cible et trace", () => {
  const pdf = (h: Record<string, string>, contractId: string, noticeId: string, contenu = "%PDF-1.4 acte") =>
    request(app)
      .post(`/api/contracts/${contractId}/notices/${noticeId}/document`)
      .set(h)
      .attach("document", Buffer.from(contenu), { filename: "acte.pdf", contentType: "application/pdf" });

  it("refuse un fichier dont le contenu n'est pas du type déclaré, sans rien envoyer au stockage", async () => {
    const { contract, h } = await agence();
    const { body } = await enregistrer(h, contract.id);
    const res = await pdf(h, contract.id, body.id, "ceci n'est pas un pdf");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("FILE_CONTENT_MISMATCH");
    expect(uploadPrivateFile).not.toHaveBeenCalled();
    expect((await enBase(body.id)).documentUrl).toBeNull();
  });

  it("range le scan dans le dossier des baux", async () => {
    vi.mocked(uploadPrivateFile).mockResolvedValueOnce("contracts/acte.pdf");
    const { contract, h } = await agence();
    const { body } = await enregistrer(h, contract.id);
    await pdf(h, contract.id, body.id).expect(200);
    expect(uploadPrivateFile).toHaveBeenCalledWith(expect.objectContaining({ originalname: "acte.pdf" }), "contracts");
  });

  it("ne rattache le scan qu'au congé visé : un autre congé du même bail garde son document", async () => {
    vi.mocked(uploadPrivateFile).mockResolvedValueOnce("contracts/nouveau.pdf");
    const { manager, contract, h } = await agence();
    const retire = await insererConge(contract.id, manager.id, { status: "WITHDRAWN", withdrawnAt: new Date(), documentUrl: "contracts/ancien-retire.pdf", createdAt: new Date(2026, 0, 1) });
    const actif = await insererConge(contract.id, manager.id, { createdAt: new Date(2026, 1, 1) });
    await pdf(h, contract.id, actif.id).expect(200);
    expect((await enBase(retire.id)).documentUrl).toBe("contracts/ancien-retire.pdf");
    expect((await enBase(actif.id)).documentUrl).toBe("contracts/nouveau.pdf");
  });

  it("un échec de suppression de l'ancien scan n'empêche pas d'enregistrer le nouveau", async () => {
    vi.mocked(uploadPrivateFile).mockResolvedValueOnce("contracts/nouveau.pdf");
    vi.mocked(deleteStorageObjectBestEffort).mockRejectedValue(new Error("stockage indisponible"));
    const { manager, contract, h } = await agence();
    const actif = await insererConge(contract.id, manager.id, { documentUrl: "contracts/ancien.pdf" });
    const res = await pdf(h, contract.id, actif.id);
    expect(res.status).toBe(200);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith("contracts/ancien.pdf");
    expect((await enBase(actif.id)).documentUrl).toBe("contracts/nouveau.pdf");
  });

  it("la trace décrit le bail et le scan joint", async () => {
    vi.mocked(uploadPrivateFile).mockResolvedValueOnce("contracts/acte.pdf");
    const { manager, contract, h } = await agence();
    const { body } = await enregistrer(h, contract.id);
    await pdf(h, contract.id, body.id).expect(200);
    const [entree] = await journal(manager.id, "contract.lease_notice_document");
    expect(entree).toMatchObject({
      entityType: "contract",
      entityId: contract.id,
      entityLabel: "Appartement Plateau",
      details: "Document du congé joint (scan).",
    });
  });
});

describe("sorties à venir", () => {
  it("ne liste que les congés en cours sur des baux en cours, la sortie la plus proche d'abord, avec tous leurs champs", async () => {
    const { manager, contract, property, h } = await agence();
    const bailB = await autreBail(manager, "Bureau");
    const bailC = await autreBail(manager, "Chalet");
    const bailD = await autreBail(manager, "Duplex");
    const bailE = await autreBail(manager, "Entrepôt", "ENDED");

    // Créés dans le désordre : la plus lointaine d'abord.
    const a = await insererConge(contract.id, manager.id, { givenBy: "LANDLORD", exitDate: jour(2026, 12, 31) });
    const b = await insererConge(bailB.id, manager.id, { givenBy: "TENANT", exitDate: jour(2026, 7, 1) });
    const c = await insererConge(bailC.id, manager.id, { givenBy: "LANDLORD", exitDate: jour(2026, 9, 15) });
    // Congé retiré (bail en cours) et congé en cours sur un bail clos : à ne pas lister.
    await insererConge(bailD.id, manager.id, { status: "WITHDRAWN", withdrawnAt: new Date(), exitDate: jour(2026, 8, 1) });
    await insererConge(bailE.id, manager.id, { exitDate: jour(2026, 8, 2) });

    const res = await request(app).get("/api/contracts/exits").set(h);
    expect(res.status).toBe(200);
    expect(res.body.map((s: { noticeId: string }) => s.noticeId)).toEqual([b.id, c.id, a.id]);

    expect(res.body[0]).toEqual({
      noticeId: b.id,
      contractId: bailB.id,
      propertyTitle: "Bureau",
      tenantName: "Moussa Bureau",
      givenBy: "TENANT",
      exitDate: "2026-07-01T00:00:00.000Z",
      etapes: { etatDesLieuxDeSortie: "NONE", depotRestitue: false },
    });
    expect(res.body[2]).toMatchObject({ contractId: contract.id, propertyTitle: property.title, givenBy: "LANDLORD", exitDate: "2026-12-31T00:00:00.000Z" });
  });
});
