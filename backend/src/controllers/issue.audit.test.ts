import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import { activityLogs, issueReports } from "../db/schema";
import * as emailService from "../services/email.service";
import { issueStatusUpdateEmail } from "../services/email.service";
import { oublierAdressesDeReponse } from "../services/reponseAgence.service";
import * as storageService from "../services/storage.service";
import { ApiError } from "../utils/asyncHandler";
import {
  authHeader,
  createContract,
  createManager,
  createProperty,
  createTenant,
  createVendor,
  fakeJpegBuffer,
  tokenFor,
  tokenLocataire,
} from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { addPhotoToIssue } from "./issue.controller";

/**
 * Audit par sabotage de issue.controller.ts — 230 mutations jouées, 185 attrapées par les tests existants, 45 survivantes :
 * 33 tuées par ce fichier, 12 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (12) :
 *  - `typeof value === "string"` de isIssueStatus : `includes` sur une liste de chaînes est faux pour tout non-texte (tableau `?status[]=`).
 *  - `if (!valeur) return null` de lireAdditionalPhotos : JSON.parse("") lève, JSON.parse(null) vaut null, tous deux ramenés à `null`.
 *  - `if (!valeur) return null` de `url` : une valeur vide n'est jamais envoyée à la signature, la table n'a pas d'entrée « ».
 *  - `issue.additionalPhotos ?? null` : la base renvoie `null`, jamais `undefined`.
 *  - premier repli de `memeTexte` (`a ?? ""`) : appelé seulement quand `body.managerNote !== undefined`, donc jamais `undefined`.
 *  - repli de `prestataireChange` (`body.vendorId ?? null`) : appelé seulement quand `body.vendorId !== undefined`, et la base renvoie `null`.
 *  - `?? null` après la lecture du prestataire (3 occurrences : sans changement, actuel, renvoyé) : le prestataire d'un incident existe
 *    toujours (clé étrangère `SET NULL`), et la condition `owned.issue.vendorId ? … : null` n'a pas d'effet sur le corps (requête sans résultat).
 *  - `row?.tenant?.email` : `tenants.email` est `NOT NULL`, le test d'adresse ne peut jamais échouer.
 *  - décompte par défaut des photos à 1 au lieu de 0 : n'a d'effet que si le plafond valait 2 ou moins.
 *  - `updatedAt: new Date()` de l'ajout de photo : la colonne a `$onUpdate(() => new Date())`, Drizzle l'écrit de toute façon.
 */

let envoi: ReturnType<typeof vi.spyOn>;
let signe: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  oublierAdressesDeReponse();
  envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
  signe = vi
    .spyOn(storageService, "getSignedUrls")
    .mockImplementation(async (chemins: string[]) => new Map(chemins.map((c) => [c, `https://signed.test/${c}`] as const)));
});
afterEach(() => vi.restoreAllMocks());

async function monde(tenantExtra: Record<string, unknown> = {}) {
  const manager = await createManager();
  const property = await createProperty(manager.id, { title: "Villa Baobab" });
  const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow", email: "awa.sow@test.local", ...tenantExtra });
  const contract = await createContract(property.id, tenant.id);
  const vendor = await createVendor(manager.id, { name: "Plomberie Diop" });
  const h = authHeader(tokenFor(manager));
  const issue = async (extra: Partial<typeof issueReports.$inferInsert> = {}) => {
    const [ligne] = await testDb
      .insert(issueReports)
      .values({ contractId: contract.id, tenantId: tenant.id, title: "Fuite", description: "Fuite sous l'évier", photoUrl: "issues/p.jpg", ...extra })
      .returning();
    return ligne;
  };
  const jeton = async () => authHeader(await tokenLocataire(tenant.id));
  return { manager, property, tenant, contract, vendor, h, issue, jeton };
}

const journal = (managerId: string) =>
  testDb.select().from(activityLogs).where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, "issue.update_status")));

const cles = (objet: Record<string, unknown>) => Object.keys(objet).sort();

describe("Incidents — signature des photos (audit)", () => {
  it("signe un chemin qui CONTIENT « https:// » sans en COMMENCER par là, et n'envoie jamais une photo vide à la signature", async () => {
    const { h, issue } = await monde();
    await issue({ title: "Ancrage", photoUrl: "issues/https://x.test/y.jpg" });
    await issue({ title: "Vide", photoUrl: "" });

    const res = await request(app).get("/api/issues").set(h);

    expect(res.status).toBe(200);
    const parTitre = Object.fromEntries(res.body.items.map((i: { title: string }) => [i.title, i]));
    expect(parTitre["Ancrage"].photoUrl).toBe("https://signed.test/issues/https://x.test/y.jpg");
    expect(parTitre["Vide"].photoUrl).toBe("");
    expect(signe).toHaveBeenCalledTimes(1);
    expect(signe.mock.calls[0][0]).toEqual(["issues/https://x.test/y.jpg"]);
  });
});

describe("Incidents — liste du gestionnaire (audit)", () => {
  it("filtre sur le statut demandé, quel qu'il soit", async () => {
    const { h, issue } = await monde();
    await issue({ title: "Ouvert", status: "OPEN" });
    const resolu = await issue({ title: "Résolu", status: "RESOLVED" });
    const refuse = await issue({ title: "Refusé", status: "REJECTED" });

    const r = await request(app).get("/api/issues?status=RESOLVED").set(h);
    const f = await request(app).get("/api/issues?status=REJECTED").set(h);

    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual([resolu.id]);
    expect(r.body.total).toBe(1);
    expect(f.body.items.map((i: { id: string }) => i.id)).toEqual([refuse.id]);
  });

  it("ne renvoie que les colonnes que l'écran affiche (locataire, bail, bien)", async () => {
    const { h, issue } = await monde();
    await issue();

    const res = await request(app).get("/api/issues").set(h);

    const [incident] = res.body.items;
    expect(cles(incident.tenant)).toEqual(["email", "firstName", "id", "lastName", "phone"]);
    expect(cles(incident.contract)).toEqual(["currency", "endDate", "id", "property", "propertyId", "startDate", "status"]);
    expect(cles(incident.contract.property)).toEqual(["address", "id", "title"]);
    expect(incident.tenant.email).toBe("awa.sow@test.local");
    expect(incident.contract.status).toBe("ACTIVE");
    expect(incident.contract.property.title).toBe("Villa Baobab");
  });
});

describe("Incidents — liste du locataire (audit)", () => {
  it("ne renvoie que l'identité, le statut du bail et le titre/adresse du bien ; sans prestataire, `vendor` vaut null", async () => {
    const { issue, jeton } = await monde();
    await issue();

    const res = await request(app).get("/api/issues/mine").set(await jeton());

    expect(res.status).toBe(200);
    const [incident] = res.body;
    expect(cles(incident.contract)).toEqual(["id", "property", "propertyId", "status"]);
    expect(cles(incident.contract.property)).toEqual(["address", "id", "title"]);
    expect(incident.contract.status).toBe("ACTIVE");
    expect(incident.vendor).toBeNull();
  });
});

describe("PUT /api/issues/:id/status — validation et identification (audit)", () => {
  it("accepte le statut REJECTED et une note de 2 000 caractères pile, refuse 2 001", async () => {
    const { h, issue } = await monde();
    const incident = await issue();
    const maj = (corps: Record<string, unknown>) => request(app).put(`/api/issues/${incident.id}/status`).set(h).send(corps);

    const refuse = await maj({ status: "REJECTED" });
    const pile = await maj({ status: "REJECTED", managerNote: "x".repeat(2000) });
    const trop = await maj({ status: "REJECTED", managerNote: "x".repeat(2001) });

    expect(refuse.status).toBe(200);
    expect(refuse.body.status).toBe("REJECTED");
    expect(pile.status).toBe(200);
    expect(trop.status).toBe(400);
  });

  it("un identifiant inconnu répond 404 avec le code traduisible", async () => {
    const { h } = await monde();

    const res = await request(app).put("/api/issues/inconnu/status").set(h).send({ status: "RESOLVED" });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("ISSUE_NOT_FOUND");
  });

  it("retrouve l'incident visé, pas le premier de la table : l'autre agence est enregistrée AVANT, et c'est SON locataire qui n'est pas prévenu", async () => {
    const autre = await monde({ email: "autre.agence@test.local" });
    await autre.issue({ title: "Autre agence" });
    const { h, issue } = await monde();
    const incident = await issue({ title: "Le mien", status: "OPEN" });

    const res = await request(app).put(`/api/issues/${incident.id}/status`).set(h).send({ status: "RESOLVED" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(incident.id);
    expect(envoi).toHaveBeenCalledTimes(1);
    expect(envoi.mock.calls[0][0]).toBe("awa.sow@test.local");
  });
});

describe("PUT /api/issues/:id/status — ce qui change vraiment (audit)", () => {
  const RDV = new Date(2026, 10, 25, 10, 0, 0);

  it("un rendez-vous `null` sur un incident qui n'en a pas ne change rien : pas d'e-mail, pas de journal", async () => {
    const { manager, h, issue } = await monde();
    const incident = await issue({ status: "OPEN" });

    const res = await request(app).put(`/api/issues/${incident.id}/status`).set(h).send({ status: "OPEN", scheduledAt: null });

    expect(res.status).toBe(200);
    expect(envoi).not.toHaveBeenCalled();
    expect(await journal(manager.id)).toHaveLength(0);
  });

  it("une note absente de la requête ne compte pas comme un changement, même si l'incident en porte une", async () => {
    const { manager, h, issue } = await monde();
    const incident = await issue({ status: "OPEN", managerNote: "Le plombier passe mercredi" });

    const res = await request(app).put(`/api/issues/${incident.id}/status`).set(h).send({ status: "OPEN" });

    expect(res.status).toBe(200);
    expect(envoi).not.toHaveBeenCalled();
    expect(await journal(manager.id)).toHaveLength(0);
    const [apres] = await testDb.select().from(issueReports).where(eq(issueReports.id, incident.id));
    expect(apres.managerNote).toBe("Le plombier passe mercredi");
  });

  it("un rendez-vous absent de la requête ne compte pas comme un changement, même si l'incident en porte un", async () => {
    const { manager, vendor, h, issue } = await monde();
    const incident = await issue({ status: "OPEN", vendorId: vendor.id, scheduledAt: RDV });

    const res = await request(app).put(`/api/issues/${incident.id}/status`).set(h).send({ status: "OPEN" });

    expect(res.status).toBe(200);
    expect(envoi).not.toHaveBeenCalled();
    expect(await journal(manager.id)).toHaveLength(0);
  });

  it("changer le statut seul garde le rendez-vous et la note en base, et l'e-mail les reprend de la ligne enregistrée", async () => {
    const { vendor, h, issue } = await monde();
    const incident = await issue({ status: "OPEN", vendorId: vendor.id, scheduledAt: RDV, managerNote: "Le plombier passe mercredi" });

    const res = await request(app).put(`/api/issues/${incident.id}/status`).set(h).send({ status: "IN_PROGRESS" });

    expect(res.status).toBe(200);
    const [apres] = await testDb.select().from(issueReports).where(eq(issueReports.id, incident.id));
    expect(apres.scheduledAt?.getTime()).toBe(RDV.getTime());
    expect(apres.managerNote).toBe("Le plombier passe mercredi");
    expect(new Date(res.body.scheduledAt).getTime()).toBe(RDV.getTime());
    const attendu = issueStatusUpdateEmail({
      tenantName: "Awa Sow",
      issueTitle: "Fuite",
      propertyTitle: "Villa Baobab",
      status: "IN_PROGRESS",
      managerNote: "Le plombier passe mercredi",
      scheduledAt: RDV,
      frontendUrl: env.frontendUrl,
      langue: "fr",
    });
    expect(envoi).toHaveBeenCalledTimes(1);
    expect(envoi.mock.calls[0][1]).toBe(attendu.subject);
    expect(envoi.mock.calls[0][2]).toBe(attendu.html);
  });
});

describe("POST /api/issues — création (audit)", () => {
  const photo = () => ({ buffer: fakeJpegBuffer("photo"), options: { filename: "p.jpg", contentType: "image/jpeg" } });
  const creer = async (m: Awaited<ReturnType<typeof monde>>, champs: Record<string, string>) => {
    let req = request(app).post("/api/issues").set(await m.jeton());
    for (const [nom, valeur] of Object.entries({ contractId: m.contract.id, title: "Fuite", description: "Fuite sous l'évier", ...champs })) req = req.field(nom, valeur);
    return req.attach("photo", photo().buffer, photo().options);
  };

  it("accepte un titre et une description de 2 caractères, enregistre la description (et non le titre)", async () => {
    const m = await monde();

    const res = await creer(m, { title: "ab", description: "cd" });

    expect(res.status).toBe(201);
    expect(res.body.title).toBe("ab");
    expect(res.body.description).toBe("cd");
  });

  it("accepte un titre de 200 caractères et une description de 5 000 caractères pile", async () => {
    const m = await monde();

    const titre = await creer(m, { title: "t".repeat(200) });
    const description = await creer(m, { description: "d".repeat(5000) });

    expect(titre.status).toBe(201);
    expect(description.status).toBe(201);
  });

  it("sans photo : 400 avec le code traduisible", async () => {
    const m = await monde();

    const res = await request(app)
      .post("/api/issues")
      .set(await m.jeton())
      .field("contractId", m.contract.id)
      .field("title", "Fuite")
      .field("description", "Fuite sous l'évier");

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ISSUE_PHOTO_REQUIRED");
  });
});

describe("POST /api/issues/:id/photo — ajout (audit)", () => {
  it("ajoute la photo à l'incident visé même quand celui d'une autre agence est enregistré avant", async () => {
    const autre = await monde({ email: "autre.agence@test.local" });
    await autre.issue({ title: "Autre agence" });
    const { h, issue } = await monde();
    const incident = await issue({ title: "Le mien" });

    const res = await request(app)
      .post(`/api/issues/${incident.id}/photo`)
      .set(h)
      .attach("photo", fakeJpegBuffer("ajout"), { filename: "ajout.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(incident.id);
    expect(JSON.parse(res.body.additionalPhotos)).toHaveLength(1);
  });

  it("sans utilisateur authentifié : 401 AUTH_REQUIRED (garde de défense, hors de portée de la route qui authentifie avant)", async () => {
    const erreur = await new Promise<unknown>((resolve) => {
      addPhotoToIssue({} as Request, {} as Response, resolve as NextFunction);
    });

    expect(erreur).toBeInstanceOf(ApiError);
    expect((erreur as ApiError).statusCode).toBe(401);
    expect((erreur as ApiError).code).toBe("AUTH_REQUIRED");
  });
});
