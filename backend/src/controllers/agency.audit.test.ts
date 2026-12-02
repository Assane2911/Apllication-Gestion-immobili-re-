import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, agencySettings } from "../db/schema";
import { deleteStorageObjectBestEffort, uploadPublicFile } from "../services/storage.service";
import { authHeader, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de agency.controller.ts (réglages de l'agence : coordonnées, relances, logo, tampon).
 * 99 mutations du contrôleur ont été jouées contre agency.controller.test.ts : 61 survivaient.
 * Ce fichier en tue 55 ; les 6 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - les trois gardes `if (!req.user) throw 401` (lecture, envoi, retrait) : le routeur passe d'abord par `authenticate`, qui
 *    refuse déjà toute requête sans utilisateur ;
 *  - `body.logoUrl !== (existing?.logoUrl ?? null)` sans le repli sur `null` : on n'y arrive qu'avec une adresse non vide, qui
 *    n'est jamais égale à `null` ni à `undefined` ;
 *  - `(nouveau ?? null) === avant` sans le repli : `nouveau` n'est jamais `undefined` à cet endroit (ce cas est écarté plus haut) ;
 *  - retirer `updatedAt: new Date()` de la mise à jour des réglages : la colonne porte `$onUpdate(() => new Date())` dans le schéma,
 *    la date est posée de toute façon (le test « date la modification » garde ce comportement).
 */
const URL_ANCIEN_LOGO = "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/ancien-logo.png";
const URL_NOUVEAU_LOGO = "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/nouveau-logo.png";
const URL_ANCIEN_TAMPON = "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/ancien-tampon.png";
const URL_NOUVEAU_TAMPON = "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/nouveau-tampon.png";

vi.mock("../services/storage.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage.service")>()),
  uploadPublicFile: vi.fn(),
  deleteStorageObjectBestEffort: vi.fn(),
}));

/** PNG minimal valide (1×1) : la signature « magique » est vérifiée sur le contenu réel. */
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

beforeEach(() => {
  vi.mocked(uploadPublicFile)
    .mockReset()
    .mockImplementation(async (file) => (file.fieldname === "stamp" ? URL_NOUVEAU_TAMPON : URL_NOUVEAU_LOGO));
  vi.mocked(deleteStorageObjectBestEffort).mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
});

type Manager = Awaited<ReturnType<typeof createManager>>;

const gestionnairePro = () => createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO" });
const put = (manager: Manager, body: Record<string, unknown>) => request(app).put("/api/agency").set(authHeader(tokenFor(manager))).send(body);
const ligne = async (managerId: string) => (await testDb.select().from(agencySettings).where(eq(agencySettings.userId, managerId)))[0];
const journal = (managerId: string) =>
  testDb
    .select()
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.entityType, "agency")))
    .orderBy(asc(activityLogs.createdAt));

describe("GET /api/agency — une agence ne lit que ses propres réglages", () => {
  it("renvoie la ligne du gestionnaire connecté, jamais celle d'une autre agence", async () => {
    const autre = await createManager();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence de l'autre" });
    const manager = await createManager();

    const res = await request(app).get("/api/agency").set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(manager.id);
    expect(res.body.agencyName).toBe("Agence Immobilière Privée");
  });
});

describe("PUT /api/agency — bornes des champs", () => {
  it("refuse un nom d'agence vide", async () => {
    const manager = await createManager();
    expect((await put(manager, { agencyName: "" })).status).toBe(400);
  });

  it.each([
    { champ: "siretOrId", max: 100 },
    { champ: "phone", max: 50 },
    { champ: "email", max: 254 },
  ])("accepte $champ jusqu'à $max caractères et refuse au-delà", async ({ champ, max }) => {
    const manager = await createManager();

    const limite = await put(manager, { agencyName: "Agence", [champ]: "x".repeat(max) });
    const trop = await put(manager, { agencyName: "Agence", [champ]: "x".repeat(max + 1) });

    expect(limite.status).toBe(200);
    expect(trop.status).toBe(400);
  });

  it("borne l'adresse du logo et celle du tampon à 2 000 caractères (avant le refus des adresses libres)", async () => {
    const manager = await createManager();
    const adresse = (n: number) => "https://exemple.sn/" + "x".repeat(n - "https://exemple.sn/".length);

    const logo = await put(manager, { agencyName: "Agence", logoUrl: adresse(2000) });
    const logoTrop = await put(manager, { agencyName: "Agence", logoUrl: adresse(2001) });
    const tampon = await put(manager, { agencyName: "Agence", stampOrSignatureUrl: adresse(2000) });
    const tamponTrop = await put(manager, { agencyName: "Agence", stampOrSignatureUrl: adresse(2001) });

    // À 2 000 caractères, la requête passe la validation et c'est le refus des adresses libres qui répond.
    expect(logo.body.code).toBe("AGENCY_LOGO_FILE_REQUIRED");
    expect(tampon.body.code).toBe("AGENCY_STAMP_FILE_REQUIRED");
    // Au-delà, c'est la validation qui refuse : un autre message, sans ces codes.
    expect(logoTrop.status).toBe(400);
    expect(logoTrop.body.code).not.toBe("AGENCY_LOGO_FILE_REQUIRED");
    expect(tamponTrop.status).toBe(400);
    expect(tamponTrop.body.code).not.toBe("AGENCY_STAMP_FILE_REQUIRED");
  });

  it("permet d'effacer le SIRET et le téléphone en envoyant null", async () => {
    const manager = await createManager();
    await put(manager, { agencyName: "Agence", siretOrId: "SN-123", phone: "+221770001122" });

    const res = await put(manager, { agencyName: "Agence", siretOrId: null, phone: null });

    expect(res.status).toBe(200);
    expect(res.body.siretOrId).toBeNull();
    expect(res.body.phone).toBeNull();
  });
});

describe("PUT /api/agency — relances des impayés", () => {
  it.each([0, 30])("accepte un délai de grâce de %i jours", async (jours) => {
    const manager = await createManager();
    const res = await put(manager, { agencyName: "Agence", overdueGraceDays: jours });
    expect(res.status).toBe(200);
    expect(res.body.overdueGraceDays).toBe(jours);
  });

  it.each([-1, 31, 5.5])("refuse un délai de grâce de %s", async (jours) => {
    const manager = await createManager();
    expect((await put(manager, { agencyName: "Agence", overdueGraceDays: jours })).status).toBe(400);
  });

  it("accepte un délai de grâce saisi en texte (« 7 »), converti en nombre", async () => {
    const manager = await createManager();
    const res = await put(manager, { agencyName: "Agence", overdueGraceDays: "7" });
    expect(res.status).toBe(200);
    expect(res.body.overdueGraceDays).toBe(7);
  });

  it.each([3, 30])("accepte un intervalle de %i jours", async (jours) => {
    const manager = await createManager();
    const res = await put(manager, { agencyName: "Agence", overdueIntervalDays: jours });
    expect(res.status).toBe(200);
    expect(res.body.overdueIntervalDays).toBe(jours);
  });

  it.each([2, 31, 3.5])("refuse un intervalle de %s", async (jours) => {
    const manager = await createManager();
    expect((await put(manager, { agencyName: "Agence", overdueIntervalDays: jours })).status).toBe(400);
  });

  it("refuse une activation des relances qui n'est pas un booléen", async () => {
    const manager = await createManager();
    expect((await put(manager, { agencyName: "Agence", overdueRemindersEnabled: "oui" })).status).toBe(400);
  });
});

describe("PUT /api/agency — écriture", () => {
  it("date la modification et ne touche que la ligne de l'agence", async () => {
    const autre = await createManager();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence de l'autre" });
    const manager = await createManager();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 1, 10));
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence" });
    vi.setSystemTime(new Date(2026, 2, 2, 15, 30));

    const res = await put(manager, { agencyName: "Agence rebaptisée" });

    expect(res.status).toBe(200);
    expect(new Date(res.body.updatedAt).getTime()).toBe(new Date(2026, 2, 2, 15, 30).getTime());
    expect((await ligne(autre.id)).agencyName).toBe("Agence de l'autre");
  });
});

describe("journal d'activité des réglages d'agence — détail exact", () => {
  it("trace la création des réglages, et un champ vidé en « changement » par rapport à une absence", async () => {
    const manager = await createManager();

    await put(manager, { agencyName: "Mon agence", phone: "" });

    const traces = await journal(manager.id);
    expect(traces).toHaveLength(1);
    const reglages = await ligne(manager.id);
    expect(traces[0]).toMatchObject({
      action: "agency.update",
      entityType: "agency",
      entityId: reglages.id,
      entityLabel: "Mon agence",
      details: "Réglages de l'agence modifiés : nom de l'agence, téléphone.",
    });
  });

  it("nomme chacun des dix réglages suivis, dans l'ordre, sans jamais reproduire leur valeur", async () => {
    const manager = await createManager();
    const [reglages] = await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Ancien nom" }).returning();

    await put(manager, {
      agencyName: "Nouveau nom",
      siretOrId: "SN-DKR-2026",
      address: "1 rue Félix Faure",
      phone: "+221770001122",
      email: "contact@agence.sn",
      legalNotice: "Carte professionnelle n°42",
      overdueRemindersEnabled: true,
      overdueGraceDays: 7,
      overdueIntervalDays: 14,
      overdueNotifyGuarantors: true,
    });

    const traces = await journal(manager.id);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      action: "agency.update",
      entityType: "agency",
      entityId: reglages.id,
      entityLabel: "Nouveau nom",
      managerId: manager.id,
      details:
        "Réglages de l'agence modifiés : nom de l'agence, SIRET / identifiant, adresse, téléphone, email, mentions légales, relances des impayés, délai de grâce des relances, intervalle des relances, relances aux garants.",
    });
  });
});

describe("logo et tampon — adresses libres et fichier manquant", () => {
  it("porte un code précis pour le refus d'une adresse de logo ou de tampon saisie à la main", async () => {
    const manager = await gestionnairePro();

    const logo = await put(manager, { agencyName: "Agence", logoUrl: "https://autre-site.example/logo.png" });
    const tampon = await put(manager, { agencyName: "Agence", stampOrSignatureUrl: "https://autre-site.example/tampon.png" });

    expect(logo.status).toBe(400);
    expect(logo.body.code).toBe("AGENCY_LOGO_FILE_REQUIRED");
    expect(tampon.status).toBe(400);
    expect(tampon.body.code).toBe("AGENCY_STAMP_FILE_REQUIRED");
  });

  it.each([
    { route: "logo", champ: "logo" },
    { route: "stamp", champ: "stamp" },
  ])("refuse l'envoi sans fichier sur /$route avec le code NO_FILE_RECEIVED", async ({ route }) => {
    const manager = await gestionnairePro();

    const res = await request(app).post(`/api/agency/${route}`).set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NO_FILE_RECEIVED");
    expect(uploadPublicFile).not.toHaveBeenCalled();
  });
});

describe.each([
  { route: "logo", champ: "logoUrl" as const, libelle: "logo", ancien: URL_ANCIEN_LOGO, nouveau: URL_NOUVEAU_LOGO, autreChamp: "stampOrSignatureUrl" as const },
  { route: "stamp", champ: "stampOrSignatureUrl" as const, libelle: "tampon", ancien: URL_ANCIEN_TAMPON, nouveau: URL_NOUVEAU_TAMPON, autreChamp: "logoUrl" as const },
])("$libelle de l'agence", ({ route, champ, libelle, ancien, nouveau, autreChamp }) => {
  const envoyer = (manager: Manager) =>
    request(app)
      .post(`/api/agency/${route}`)
      .set(authHeader(tokenFor(manager)))
      .attach(route, PNG_1X1, { filename: `${route}.png`, contentType: "image/png" });
  const retirer = (manager: Manager) => request(app).delete(`/api/agency/${route}`).set(authHeader(tokenFor(manager)));

  it("range le fichier dans le dossier « agency » du stockage public", async () => {
    const manager = await gestionnairePro();

    await envoyer(manager).expect(201);

    expect(uploadPublicFile).toHaveBeenCalledWith(expect.objectContaining({ fieldname: route }), "agency");
  });

  it("remplace l'ancienne image : l'ancienne est supprimée du stockage, la nouvelle jamais, et aucune autre agence n'est touchée", async () => {
    const autre = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence de l'autre", [champ]: "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/autre.png" });
    const manager = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence", [champ]: ancien });

    const res = await envoyer(manager);

    expect(res.status).toBe(201);
    expect(res.body[champ]).toBe(nouveau);
    expect((await ligne(manager.id))[champ]).toBe(nouveau);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(ancien);
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalledWith(nouveau);
    // Les autres agences gardent leur image.
    const reglagesAutre = await ligne(autre.id);
    expect(reglagesAutre[champ]).toBe("https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/autre.png");
  });

  it("n'enregistre l'image que dans son propre champ", async () => {
    const manager = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence", [autreChamp]: "https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/autre-champ.png" });

    await envoyer(manager).expect(201);

    const reglages = await ligne(manager.id);
    expect(reglages[champ]).toBe(nouveau);
    expect(reglages[autreChamp]).toBe("https://placeholder.supabase.co/storage/v1/object/public/public-uploads/agency/autre-champ.png");
  });

  it("trace l'envoi puis le retrait, avec l'agence pour entité", async () => {
    const manager = await gestionnairePro();

    await envoyer(manager).expect(201);
    await retirer(manager).expect(204);

    const reglages = await ligne(manager.id);
    const traces = await journal(manager.id);
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({
      action: "agency.image_upload",
      entityType: "agency",
      entityId: reglages.id,
      entityLabel: reglages.agencyName,
      details: `Envoi du ${libelle} de l'agence.`,
    });
    expect(traces[1]).toMatchObject({
      action: "agency.image_delete",
      entityType: "agency",
      entityId: reglages.id,
      entityLabel: reglages.agencyName,
      details: `Retrait du ${libelle} de l'agence.`,
    });
  });

  it("retire l'image de l'agence seule, et supprime son fichier du stockage", async () => {
    const autre = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence de l'autre", [champ]: ancien });
    const manager = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence", [champ]: nouveau });

    await retirer(manager).expect(204);

    expect((await ligne(manager.id))[champ]).toBeNull();
    expect((await ligne(autre.id))[champ]).toBe(ancien);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(nouveau);
  });

  it("ne fait rien, et ne trace rien, quand il n'y a aucune image à retirer (avec ou sans ligne de réglages)", async () => {
    const sansLigne = await gestionnairePro();
    const sansImage = await gestionnairePro();
    await testDb.insert(agencySettings).values({ userId: sansImage.id, agencyName: "Agence" });

    await retirer(sansLigne).expect(204);
    await retirer(sansImage).expect(204);

    expect(await journal(sansLigne.id)).toHaveLength(0);
    expect(await journal(sansImage.id)).toHaveLength(0);
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
  });
});
