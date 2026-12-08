import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs } from "../db/schema";
import { authHeader, createContract, createInspection, createManager, createProperty, createTenant, createTenantPortalUser, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { ApiError } from "../utils/asyncHandler";
import { signInspection } from "./inspection.controller";

// Audit de inspection.controller.ts : un locataire sans aucun bail retrouve les états des lieux de sa fiche, un bien au titre
// vide garde un journal lisible (« un bien »), et la signature exige un utilisateur même si le routage l'a déjà contrôlé.
const PNG = "data:image/png;base64,SIGNATURE";
const journal = (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));

describe("états des lieux d'un locataire", () => {
  it("un locataire sans aucun bail voit les états des lieux rattachés à sa fiche, et pas ceux d'un autre locataire", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id, { title: "Studio fiche" });
    const tenant = await createTenant(manager.id); // aucun bail
    const portail = await createTenantPortalUser(tenant);
    // Un état des lieux appartient toujours à un bail ; celui-ci, resté au nom de sa fiche, est celui d'un bail repris par un autre.
    const autre = await createTenant(manager.id);
    const contrat = await createContract(property.id, autre.id);
    const surSaFiche = await createInspection(contrat, manager.id, { tenantId: tenant.id });
    await createInspection(contrat, manager.id); // celui de l'autre locataire : invisible

    const res = await request(app).get("/api/inspections/mine").set(authHeader(tokenFor({ id: portail.id, role: "TENANT" }, tenant.id)));

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].id).toBe(surSaFiche.id);
    expect(res.body[0].property).toMatchObject({ id: property.id, title: "Studio fiche" });
  });
});

describe("journal : bien au titre vide", () => {
  async function agence() {
    const manager = await createManager();
    const property = await createProperty(manager.id, { title: "" });
    const tenant = await createTenant(manager.id);
    const contract = await createContract(property.id, tenant.id);
    return { manager, contract, h: authHeader(tokenFor(manager)) };
  }

  it("la finalisation d'un état des lieux d'un bien sans titre dit « un bien » dans le détail et laisse le libellé vide", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);

    const res = await request(app).put(`/api/inspections/${edl.id}`).set(h).send({ status: "COMPLETED" });
    expect(res.status).toBe(200);

    const [ligne] = (await journal(manager.id)).filter((l: { action: string }) => l.action === "inspection.finalize");
    expect(ligne.entityLabel).toBe("");
    expect(ligne.details).toBe("État des lieux finalisé pour un bien");
  });

  it("la signature d'un état des lieux d'un bien sans titre dit « un bien » dans le détail et laisse le libellé vide", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id, { status: "COMPLETED" });

    const res = await request(app).post(`/api/inspections/${edl.id}/sign`).set(h).send({ signatureDataUrl: PNG });
    expect(res.status).toBe(200);

    const [ligne] = (await journal(manager.id)).filter((l: { action: string }) => l.action === "inspection.sign");
    expect(ligne.entityLabel).toBe("");
    expect(ligne.details).toBe("État des lieux signé électroniquement par le gestionnaire (un bien)");
  });
});

describe("signature : garde d'authentification", () => {
  it("sans utilisateur, la signature est refusée 401 avant toute lecture en base", async () => {
    const suivant = vi.fn();
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
    await signInspection({ params: { id: "x" }, body: {} } as unknown as Request, res, suivant as NextFunction);
    await new Promise((r) => setImmediate(r));
    expect(suivant).toHaveBeenCalledTimes(1);
    const erreur = suivant.mock.calls[0][0] as ApiError;
    expect(erreur).toBeInstanceOf(ApiError);
    expect(erreur.statusCode).toBe(401);
    expect(erreur.code).toBe("AUTH_REQUIRED");
    expect(erreur.message).toBe("Authentification requise");
    expect(res.json).not.toHaveBeenCalled();
  });
});
