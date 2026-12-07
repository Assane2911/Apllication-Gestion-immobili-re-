import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { activityLogs, vendors } from "../db/schema";
import { authHeader, createManager, createVendor, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { assertVendorOwnership } from "./vendor.controller";

/**
 * Audit par sabotage de vendor.controller.ts : 50 variantes introduites une à une. 19 étaient attrapées par vendor.controller.test.ts
 * et les tests des incidents ; ce fichier tue les 31 survivantes :
 *
 *  - le schéma : un nom vide, un métier de 101 caractères, une adresse e-mail invalide ou de 255 caractères sont refusés, une adresse vide
 *    est acceptée et enregistrée comme « aucune » ; un numéro invalide est refusé avec son texte et son code PHONE_INVALID ; un numéro
 *    accepté est enregistré au format international, sans espaces ;
 *  - la modification ne touche QUE le prestataire visé, vide l'adresse sur demande, la garde quand on ne la mentionne pas ;
 *  - la suppression ne retire QUE le prestataire visé (les autres du même gestionnaire restent) ;
 *  - un prestataire inconnu ou d'un autre gestionnaire : « Prestataire introuvable » avec son code, à la modification, à la suppression
 *    et à la vérification d'appartenance (qui ne se contente pas de trouver un prestataire quelconque du gestionnaire) ;
 *  - le journal d'activité : action, type, libellé et texte de chaque création, modification et suppression, avec ou sans métier.
 *
 * Aucune variante n'est équivalente.
 */
async function agence() {
  const manager = await createManager();
  return { manager, h: authHeader(tokenFor(manager)) };
}
const corps = { name: "Plomberie Sow", trade: "Plombier", phone: "+221770001122", email: "sow@example.com" };

async function journal(managerId: string, action: string) {
  const lignes = await testDb.select().from(activityLogs).where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action)));
  return lignes;
}

describe("création — schéma", () => {
  it("refuse un nom vide, accepte 200 caractères et refuse 201", async () => {
    const { h } = await agence();

    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, name: "" })).status).toBe(400);
    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, name: "N".repeat(200) })).status).toBe(201);
    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, name: "N".repeat(201) })).status).toBe(400);
  });

  it("le métier : 100 caractères passent, 101 sont refusés", async () => {
    const { h } = await agence();

    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, trade: "T".repeat(100) })).status).toBe(201);
    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, trade: "T".repeat(101) })).status).toBe(400);
  });

  it("un numéro invalide est refusé avec son texte et son code", async () => {
    const { h } = await agence();

    const res = await request(app).post("/api/vendors").set(h).send({ ...corps, phone: "pas-un-numero" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PHONE_INVALID");
    expect(res.body.error).toMatch(/num[ée]ro|t[ée]l[ée]phone/i);
  });

  it("un numéro accepté est enregistré au format international, sans espaces", async () => {
    const { h } = await agence();

    const res = await request(app).post("/api/vendors").set(h).send({ ...corps, phone: "+221 77 000 11 22" });

    expect(res.status).toBe(201);
    expect(res.body.phone).toBe("+221770001122");
  });

  it("l'adresse e-mail doit être valide et tenir en 254 caractères ; vide, elle est acceptée et enregistrée comme absente", async () => {
    const { h } = await agence();
    const adresse = (n: number) => `${"a".repeat(n - "@example.com".length)}@example.com`;

    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, email: "pas-un-email" })).status).toBe(400);
    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, email: adresse(254) })).status).toBe(201);
    expect((await request(app).post("/api/vendors").set(h).send({ ...corps, email: adresse(255) })).status).toBe(400);

    const vide = await request(app).post("/api/vendors").set(h).send({ ...corps, email: "" });
    expect(vide.status).toBe(201);
    expect(vide.body.email).toBeNull();
  });
});

describe("journal d'activité", () => {
  it("la création est journalisée, avec le métier quand il est renseigné", async () => {
    const { manager, h } = await agence();

    const avec = await request(app).post("/api/vendors").set(h).send(corps);
    const sans = await request(app).post("/api/vendors").set(h).send({ name: "Maçonnerie Fall", phone: "+221770003344" });

    const lignes = await journal(manager.id, "vendor.create");
    expect(lignes).toHaveLength(2);
    const parId = (id: string) => lignes.find((l: { entityId: string | null }) => l.entityId === id);
    expect(parId(avec.body.id)).toMatchObject({ entityType: "vendor", entityLabel: "Plomberie Sow", details: "Prestataire ajouté : Plomberie Sow (Plombier)" });
    expect(parId(sans.body.id)).toMatchObject({ entityType: "vendor", entityLabel: "Maçonnerie Fall", details: "Prestataire ajouté : Maçonnerie Fall" });
  });

  it("la modification et la suppression sont journalisées", async () => {
    const { manager, h } = await agence();
    const vendor = await createVendor(manager.id, { name: "Électricité Ba" });

    await request(app).put(`/api/vendors/${vendor.id}`).set(h).send({ name: "Électricité Ba et fils" });
    await request(app).delete(`/api/vendors/${vendor.id}`).set(h);

    const [modif] = await journal(manager.id, "vendor.update");
    expect(modif).toMatchObject({ entityType: "vendor", entityId: vendor.id, entityLabel: "Électricité Ba et fils", details: "Prestataire modifié : Électricité Ba et fils" });
    const [suppr] = await journal(manager.id, "vendor.delete");
    expect(suppr).toMatchObject({ entityType: "vendor", entityId: vendor.id, entityLabel: "Électricité Ba et fils", details: "Prestataire supprimé : Électricité Ba et fils" });
  });
});

describe("modification", () => {
  it("ne touche que le prestataire visé", async () => {
    const { manager, h } = await agence();
    const cible = await createVendor(manager.id, { name: "Plomberie Sow" });
    const voisin = await createVendor(manager.id, { name: "Peinture Ndiaye" });
    const autreAgence = await createManager();
    const etranger = await createVendor(autreAgence.id, { name: "Toiture Diop" });

    const res = await request(app).put(`/api/vendors/${cible.id}`).set(h).send({ name: "Plomberie Sow rénovée" });

    expect(res.status).toBe(200);
    const noms = await testDb.select({ id: vendors.id, name: vendors.name }).from(vendors);
    const nomDe = (id: string) => noms.find((v: { id: string }) => v.id === id)?.name;
    expect(nomDe(cible.id)).toBe("Plomberie Sow rénovée");
    expect(nomDe(voisin.id)).toBe("Peinture Ndiaye");
    expect(nomDe(etranger.id)).toBe("Toiture Diop");
  });

  it("une adresse vide l'efface ; ne pas la mentionner la garde", async () => {
    const { manager, h } = await agence();
    const vendor = await createVendor(manager.id, { email: "ba@example.com" });

    const sansEmail = await request(app).put(`/api/vendors/${vendor.id}`).set(h).send({ name: "Nouveau nom" });
    expect(sansEmail.body.email).toBe("ba@example.com");

    const vide = await request(app).put(`/api/vendors/${vendor.id}`).set(h).send({ email: "" });
    expect(vide.body.email).toBeNull();
  });

  it("un prestataire inconnu ou d'une autre agence : « Prestataire introuvable » avec son code", async () => {
    const { h } = await agence();
    const autreAgence = await createManager();
    const etranger = await createVendor(autreAgence.id);

    for (const id of ["inconnu", etranger.id]) {
      const res = await request(app).put(`/api/vendors/${id}`).set(h).send({ name: "Pirate" });
      expect(res.status, id).toBe(404);
      expect(res.body, id).toMatchObject({ error: "Prestataire introuvable", code: "VENDOR_NOT_FOUND" });
    }
  });
});

describe("suppression", () => {
  it("ne retire que le prestataire visé : les autres du même gestionnaire restent", async () => {
    const { manager, h } = await agence();
    const cible = await createVendor(manager.id, { name: "Plomberie Sow" });
    const voisin = await createVendor(manager.id, { name: "Peinture Ndiaye" });

    const res = await request(app).delete(`/api/vendors/${cible.id}`).set(h);

    expect(res.status).toBe(204);
    const restants = await testDb.select({ id: vendors.id }).from(vendors).where(eq(vendors.managerId, manager.id));
    expect(restants.map((v: { id: string }) => v.id)).toEqual([voisin.id]);
  });

  it("un prestataire inconnu ou d'une autre agence : « Prestataire introuvable » avec son code", async () => {
    const { h } = await agence();
    const autreAgence = await createManager();
    const etranger = await createVendor(autreAgence.id);

    for (const id of ["inconnu", etranger.id]) {
      const res = await request(app).delete(`/api/vendors/${id}`).set(h);
      expect(res.status, id).toBe(404);
      expect(res.body, id).toMatchObject({ error: "Prestataire introuvable", code: "VENDOR_NOT_FOUND" });
    }
    expect(await testDb.select().from(vendors).where(eq(vendors.id, etranger.id))).toHaveLength(1);
  });
});

describe("assertVendorOwnership", () => {
  it("accepte un prestataire de l'agence", async () => {
    const { manager } = await agence();
    const vendor = await createVendor(manager.id);

    await expect(assertVendorOwnership(vendor.id, manager.id)).resolves.toBeUndefined();
  });

  it("refuse un prestataire inconnu, même quand l'agence en a d'autres : « Prestataire introuvable » avec son code", async () => {
    const { manager } = await agence();
    await createVendor(manager.id);

    await expect(assertVendorOwnership("inconnu", manager.id)).rejects.toMatchObject({
      statusCode: 404,
      message: "Prestataire introuvable",
      code: "VENDOR_NOT_FOUND",
    });
  });

  it("refuse le prestataire d'une autre agence", async () => {
    const { manager } = await agence();
    const autreAgence = await createManager();
    const etranger = await createVendor(autreAgence.id);

    await expect(assertVendorOwnership(etranger.id, manager.id)).rejects.toMatchObject({ statusCode: 404, code: "VENDOR_NOT_FOUND" });
  });
});
