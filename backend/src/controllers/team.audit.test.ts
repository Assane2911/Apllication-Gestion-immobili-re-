import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, agencySettings, users } from "../db/schema";
import * as emailService from "../services/email.service";
import { ApiError } from "../utils/asyncHandler";
import { authHeader, createManager, createTeamMember, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { listTeamMembers, removeTeamMember } from "./team.controller";

/**
 * Audit par sabotage de team.controller.ts — 138 mutations jouées, 115 attrapées par les tests existants, 23 survivantes :
 * 20 tuées par ce fichier, 3 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (3) :
 *  - `.trim()` du schéma d'invitation : le `.email()` placé AVANT la transformation refuse déjà une adresse entourée d'espaces,
 *    la transformation ne reçoit jamais qu'une adresse sans espaces.
 *  - `SELECT … FOR UPDATE` du propriétaire : le verrou ne s'observe qu'avec deux invitations réellement simultanées sur deux
 *    connexions, ce que la base de test (une seule connexion) ne peut pas reproduire.
 *  - `c.teamOwnerId ?? ""` du retrait : `null` ne vaut jamais l'identifiant du propriétaire, le refus est le même sans le repli.
 */
let envois: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  envois = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

type Compte = Parameters<typeof tokenFor>[0];
const agence = () => createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
const h = (manager: Compte) => authHeader(tokenFor(manager));
const inviter = (manager: Compte, corps: object) => request(app).post("/api/team").set(h(manager)).send(corps);
const ligne = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id)))[0];
const journal = async (managerId: string, action: string) =>
  (await testDb.select().from(activityLogs).where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action))))[0];

/** Appelle directement un contrôleur sans utilisateur authentifié et rend l'erreur transmise à `next`. */
function sansUtilisateur(controleur: (req: Request, res: Response, next: NextFunction) => void) {
  return new Promise<unknown>((resolve) => {
    controleur({} as Request, {} as Response, resolve as NextFunction);
  });
}

describe("gardes d'authentification (audit)", () => {
  it.each([
    ["la liste", listTeamMembers],
    ["le retrait", removeTeamMember],
  ])("%s sans utilisateur authentifié : 401 AUTH_REQUIRED (garde de défense, hors de portée de la route qui authentifie avant)", async (_nom, controleur) => {
    const erreur = await sansUtilisateur(controleur);

    expect(erreur).toBeInstanceOf(ApiError);
    expect((erreur as ApiError).statusCode).toBe(401);
    expect((erreur as ApiError).code).toBe("AUTH_REQUIRED");
  });
});

describe("POST /api/team — invitation (audit)", () => {
  it("l'e-mail d'invitation porte le nom de SON agence et l'adresse de SON propriétaire, pas celles d'une autre agence enregistrée avant", async () => {
    const voisine = await agence();
    await testDb.insert(agencySettings).values({ userId: voisine.id, agencyName: "Agence Voisine" });
    const manager = await agence();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence Teranga" });

    const res = await inviter(manager, { email: "invite@test.local" });

    expect(res.status).toBe(201);
    const html = (envois.mock.calls.at(-1) as unknown as [string, string, string])[2];
    expect(html).toContain("Agence Teranga");
    expect(html).not.toContain("Agence Voisine");
    expect(html).toContain(manager.email);
    expect(html).not.toContain(voisine.email);
  });

  it("l'e-mail est envoyé AVANT la réponse (sur Vercel, l'exécution peut s'arrêter juste après)", async () => {
    const manager = await agence();
    let termine = false;
    envois.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      termine = true;
      return { simulated: true } as never;
    });

    const res = await inviter(manager, { email: "invite@test.local" });

    expect(res.status).toBe(201);
    expect(termine).toBe(true);
  });

  it("accepte une adresse de 254 caractères, refuse 255 ; refuse un texte qui n'est pas une adresse", async () => {
    const manager = await agence();
    const adresse = (derniereEtiquette: number) => `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(derniereEtiquette)}`;
    expect(adresse(61)).toHaveLength(254);
    expect(adresse(62)).toHaveLength(255);

    const pile = await inviter(manager, { email: adresse(61) });
    const trop = await inviter(manager, { email: adresse(62) });
    const invalide = await inviter(manager, { email: "pas-une-adresse" });

    expect(pile.status).toBe(201);
    expect(trop.status).toBe(400);
    expect(invalide.status).toBe(400);
  });

  it("une adresse déjà prise répond 409 avec son message et son code traduisible", async () => {
    const manager = await agence();
    await inviter(manager, { email: "invite@test.local" });

    const res = await inviter(manager, { email: "invite@test.local" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Un compte existe déjà avec cet email");
    expect(res.body.code).toBe("ACCOUNT_EMAIL_EXISTS");
  });
});

describe("PATCH /api/team/:id/role (audit)", () => {
  it("ne change que le rôle du collaborateur visé, répond avec son e-mail et journalise son type et son libellé", async () => {
    const manager = await agence();
    const cible = await createTeamMember(manager.id, { teamRole: "AGENT" });
    const voisin = await createTeamMember(manager.id, { teamRole: "ACCOUNTANT" });
    const autreAgence = await agence();
    const etranger = await createTeamMember(autreAgence.id, { teamRole: "ACCOUNTANT" });

    const res = await request(app).patch(`/api/team/${cible.id}/role`).set(h(manager)).send({ role: "READ_ONLY" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: cible.id, email: cible.email, role: "READ_ONLY" });
    expect((await ligne(cible.id)).teamRole).toBe("READ_ONLY");
    expect((await ligne(voisin.id)).teamRole).toBe("ACCOUNTANT");
    expect((await ligne(etranger.id)).teamRole).toBe("ACCOUNTANT");
    const entree = await journal(manager.id, "team.role");
    expect(entree.entityType).toBe("team_member");
    expect(entree.entityId).toBe(cible.id);
    expect(entree.entityLabel).toBe(cible.email);
  });
});

describe("codes d'erreur d'un collaborateur inconnu (audit)", () => {
  it("le retrait et le renvoi répondent 404 avec le code traduisible", async () => {
    const manager = await agence();

    const retrait = await request(app).delete("/api/team/inconnu").set(h(manager));
    const renvoi = await request(app).post("/api/team/inconnu/resend").set(h(manager));

    expect(retrait.status).toBe(404);
    expect(retrait.body.code).toBe("COLLABORATOR_NOT_FOUND");
    expect(renvoi.status).toBe(404);
    expect(renvoi.body.code).toBe("COLLABORATOR_NOT_FOUND");
  });
});

describe("POST /api/team/:id/resend (audit)", () => {
  it("ne renouvelle le lien que du collaborateur visé", async () => {
    const manager = await agence();
    const expire = new Date(Date.now() + 3600_000);
    const cible = await createTeamMember(manager.id, { hasPassword: false, resetPasswordTokenHash: "empreinte-cible", resetPasswordExpiresAt: expire });
    const voisin = await createTeamMember(manager.id, { hasPassword: false, resetPasswordTokenHash: "empreinte-voisin", resetPasswordExpiresAt: expire });

    const res = await request(app).post(`/api/team/${cible.id}/resend`).set(h(manager));

    expect(res.status).toBe(200);
    expect((await ligne(cible.id)).resetPasswordTokenHash).not.toBe("empreinte-cible");
    const intact = await ligne(voisin.id);
    expect(intact.resetPasswordTokenHash).toBe("empreinte-voisin");
    expect(intact.resetPasswordExpiresAt?.getTime()).toBe(expire.getTime());
  });
});
