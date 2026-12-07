import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { suggestions } from "../db/schema";
import { authHeader, createAdmin, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de suggestion.controller.ts : 80 variantes du code ont été introduites une à une.
 * Les tests existants (suggestion.test.ts, suggestion.suivi.test.ts) en attrapaient 48. Les 32 autres
 * se répartissent ainsi :
 *
 *  - 27 tuées par ce fichier : bornes du schéma (message de 5, 4 000 caractères ; page de 200 ; note de 2 000),
 *    rognage du message, page à `null`, statut DECLINED accepté, auteur enregistré, date renvoyée à l'auteur,
 *    code et message du refus des paramètres, ordre à égalité de date, décalage de la page 2, compteurs à zéro
 *    quand un statut est absent, statut inconnu en base, message et code de « Rien à modifier » et de
 *    « Suggestion introuvable », mise à jour limitée à la suggestion visée, réponse de la mise à jour.
 *  - 5 équivalentes, non testables :
 *      · le texte « Dites-nous en un peu plus. » : c'est un message par défaut de zod (code `too_small`), que le
 *        gestionnaire d'erreurs remplace par la formule générique ;
 *      · `req.body ?? {}` (création et modification) : Express 4 fournit toujours `{}` quand le corps est vide ;
 *      · `page: body.page ?? null` → `page: body.page` : drizzle ignore `undefined` et la colonne prend `null` ;
 *      · `if (body.data.status !== undefined)` → `if (body.data.status)` : les statuts sont des chaînes non vides.
 */
async function adminToken() {
  return tokenFor(await createAdmin());
}

async function creer(overrides: Partial<typeof suggestions.$inferInsert> = {}) {
  const [s] = await testDb
    .insert(suggestions)
    .values({ authorLabel: "agence@test.local", authorRole: "MANAGER", message: "Une idée utile", ...overrides })
    .returning();
  return s;
}

async function envoyer(body: Record<string, unknown>) {
  const manager = await createManager();
  const res = await request(app).post("/api/suggestions").set(authHeader(tokenFor(manager))).send(body);
  return { res, manager };
}

const lire = (token: string, query: Record<string, unknown> = {}) =>
  request(app).get("/api/admin/suggestions").query(query).set(authHeader(token));

const modifier = (id: string, token: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/admin/suggestions/${id}`).set(authHeader(token)).send(body);

describe("création : bornes du schéma", () => {
  it("accepte 5 caractères et refuse 4 (le minimum est délibérément bas)", async () => {
    expect((await envoyer({ message: "abcde" })).res.status).toBe(201);
    expect((await envoyer({ message: "abcd" })).res.status).toBe(400);
  });

  it("rogne le message avant de le mesurer et avant de l'enregistrer", async () => {
    // « abc » entouré d'espaces fait 7 caractères bruts mais 3 une fois rogné : refusé.
    expect((await envoyer({ message: "  abc  " })).res.status).toBe(400);

    const { res } = await envoyer({ message: "   Une idée utile   " });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe("Une idée utile");
  });

  it("accepte 4 000 caractères et refuse 4 001 (le plafond protège la base d'un collage accidentel)", async () => {
    expect((await envoyer({ message: "x".repeat(4000) })).res.status).toBe(201);
    expect((await envoyer({ message: "x".repeat(4001) })).res.status).toBe(400);
  });

  it("accepte une page de 200 caractères et refuse 201", async () => {
    expect((await envoyer({ message: "Une idée utile", page: "/".padEnd(200, "p") })).res.status).toBe(201);
    expect((await envoyer({ message: "Une idée utile", page: "/".padEnd(201, "p") })).res.status).toBe(400);
  });

  it("accepte une page à null (un client qui envoie le champ vide n'est pas refusé)", async () => {
    const { res } = await envoyer({ message: "Une idée utile", page: null });
    expect(res.status).toBe(201);
    expect(res.body.page).toBeNull();
  });
});

describe("création : ce qui est enregistré et ce qui est renvoyé", () => {
  it("rattache la suggestion à son auteur, avec son rôle et son e-mail recopiés", async () => {
    const { res, manager } = await envoyer({ message: "Une idée utile", page: "/invoices" });

    const [enBase] = await testDb.select().from(suggestions).where(eq(suggestions.id, res.body.id));
    expect(enBase.authorId).toBe(manager.id);
    expect(enBase.authorLabel).toBe(manager.email);
    expect(enBase.authorRole).toBe("MANAGER");
    expect(enBase.page).toBe("/invoices");
    expect(enBase.message).toBe("Une idée utile");
  });

  it("renvoie à l'auteur exactement la liste blanche, date comprise, sans statut ni note interne", async () => {
    const { res, manager } = await envoyer({ message: "Une idée utile", page: "/invoices" });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(["authorLabel", "authorRole", "createdAt", "id", "message", "page"]);
    expect(res.body).toMatchObject({ authorLabel: manager.email, authorRole: "MANAGER", page: "/invoices", message: "Une idée utile" });
    expect(Math.abs(new Date(res.body.createdAt).getTime() - Date.now())).toBeLessThan(60_000);
  });
});

describe("liste d'administration", () => {
  it("accepte le statut DECLINED en filtre et le compte", async () => {
    const token = await adminToken();
    await creer({ status: "DECLINED", message: "Idée écartée" });
    await creer({ status: "NEW" });

    const res = await lire(token, { status: "DECLINED" });

    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { message: string }) => i.message)).toEqual(["Idée écartée"]);
    expect(res.body.counts).toEqual({ NEW: 1, PLANNED: 0, DONE: 0, DECLINED: 1, total: 2 });
  });

  it("refuse un statut inconnu avec son message et son code", async () => {
    const res = await lire(await adminToken(), { status: "N_IMPORTE_QUOI" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Paramètres de recherche invalides", code: "SEARCH_PARAMS_INVALID" });
  });

  it("met à zéro les statuts qui n'ont aucune suggestion", async () => {
    const token = await adminToken();
    await creer({ status: "DECLINED" });

    const res = await lire(token);

    expect(res.body.counts).toEqual({ NEW: 0, PLANNED: 0, DONE: 0, DECLINED: 1, total: 1 });
  });

  it("ne range pas un statut inconnu en base dans les onglets, mais le compte dans le total", async () => {
    const token = await adminToken();
    await creer({ status: "NEW" });
    await creer({ status: "ANCIEN_STATUT" });

    const res = await lire(token);

    expect(res.body.counts).toEqual({ NEW: 1, PLANNED: 0, DONE: 0, DECLINED: 0, total: 2 });
  });

  it("départage à égalité de date par l'identifiant décroissant", async () => {
    const token = await adminToken();
    const date = new Date("2026-01-01T10:00:00Z");
    // Ordre d'insertion volontairement mêlé : ni l'ordre d'insertion ni son inverse ne donnent « c, b, a ».
    await creer({ id: "c-derniere", createdAt: date, message: "Idée c" });
    await creer({ id: "a-premiere", createdAt: date, message: "Idée a" });
    await creer({ id: "b-seconde", createdAt: date, message: "Idée b" });

    const res = await lire(token);

    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual(["c-derniere", "b-seconde", "a-premiere"]);
  });

  it("la page 2 saute bien les lignes de la page 1", async () => {
    const token = await adminToken();
    for (let i = 0; i < 5; i++) {
      await creer({ message: `Idée numéro ${i}`, createdAt: new Date(Date.UTC(2026, 0, 1 + i)) });
    }

    const page1 = await lire(token, { page: 1, pageSize: 2 });
    const page2 = await lire(token, { page: 2, pageSize: 2 });

    expect(page1.body.items.map((i: { message: string }) => i.message)).toEqual(["Idée numéro 4", "Idée numéro 3"]);
    expect(page2.body.items.map((i: { message: string }) => i.message)).toEqual(["Idée numéro 2", "Idée numéro 1"]);
  });
});

describe("modification d'une suggestion", () => {
  it("refuse une requête vide avec son message et son code", async () => {
    const token = await adminToken();
    const s = await creer();

    const res = await modifier(s.id, token, {});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Rien à modifier", code: "SUGGESTION_NOTHING_TO_CHANGE" });
  });

  it("accepte une note de 2 000 caractères", async () => {
    const token = await adminToken();
    const s = await creer();

    const res = await modifier(s.id, token, { adminNote: "n".repeat(2000) });

    expect(res.status).toBe(200);
    expect(res.body.adminNote).toHaveLength(2000);
  });

  it("ne modifie que la suggestion visée", async () => {
    const token = await adminToken();
    const visee = await creer({ message: "Idée visée" });
    const autre = await creer({ message: "Idée voisine", adminNote: "Note voisine" });

    await modifier(visee.id, token, { status: "DONE", adminNote: "Faite" });

    const [apresAutre] = await testDb.select().from(suggestions).where(eq(suggestions.id, autre.id));
    expect(apresAutre).toMatchObject({ status: "NEW", adminNote: "Note voisine" });
    const [apresVisee] = await testDb.select().from(suggestions).where(eq(suggestions.id, visee.id));
    expect(apresVisee).toMatchObject({ status: "DONE", adminNote: "Faite" });
  });

  it("renvoie la suggestion mise à jour", async () => {
    const token = await adminToken();
    const s = await creer({ message: "Idée visée", authorLabel: "auteur@test.local" });

    const res = await modifier(s.id, token, { status: "PLANNED", adminNote: "Prévu T1" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: s.id, status: "PLANNED", adminNote: "Prévu T1", message: "Idée visée", authorLabel: "auteur@test.local" });
  });

  it("répond « Suggestion introuvable » avec son code pour un identifiant inconnu, même quand d'autres existent", async () => {
    const token = await adminToken();
    await creer();

    const res = await modifier("inconnue", token, { status: "DONE" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Suggestion introuvable", code: "SUGGESTION_NOT_FOUND" });
  });
});
