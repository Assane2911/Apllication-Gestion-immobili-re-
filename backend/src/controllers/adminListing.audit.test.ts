import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, adminAuditLogs, agencySettings, listings } from "../db/schema";
import { authHeader, createAdmin, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

vi.mock("../services/storage.service", () => ({
  uploadPublicFile: vi.fn().mockResolvedValue("http://test.local/mock-image.png"),
  deleteStorageObjectBestEffort: vi.fn().mockResolvedValue(undefined),
}));

/**
 * Audit par sabotage de adminListing.controller.ts (modération des annonces de la vitrine). 105 mutations du contrôleur ont été
 * jouées contre admin.listings.test.ts : 51 survivaient. Ce fichier en tue 47 ; les 4 autres n'ont aucun effet observable.
 *
 * Mutations équivalentes (sans effet observable), donc volontairement non testées :
 *  - retirer la garde de lecture « déjà masquée » (ou « pas masquée ») avant le UPDATE : le UPDATE atomique qui suit (`isNull` /
 *    `isNotNull` dans le WHERE, puis `if (!updated)`) répond le même 409 avec le même code. Seule une vraie concurrence les distingue
 *    (PGlite n'a qu'une connexion) ;
 *  - le message de `.min(3, "Indiquez le motif…")` : le gestionnaire d'erreurs ne renvoie que le nom du champ pour un refus de schéma ;
 *  - la jointure externe sur `users` dans `trouverAnnonce` : `listings.managerId` est une clé étrangère non nulle.
 */
const MOTIF = "Photos sans rapport avec le bien — signalement INTERNE-7";

async function creerAnnonce(managerId: string, overrides: Partial<typeof listings.$inferInsert> = {}) {
  const [annonce] = await testDb
    .insert(listings)
    .values({
      managerId,
      title: "Villa Ngor",
      description: "Belle villa avec piscine, vue sur mer",
      price: 250000,
      location: "Ngor, Dakar",
      country: "SN",
      contactPhone: "+221770000000",
      ...overrides,
    })
    .returning();
  return annonce;
}

async function admin() {
  const a = await createAdmin();
  return { a, h: authHeader(tokenFor(a)) };
}

const masquer = (h: Record<string, string>, id: string, reason: string = MOTIF) =>
  request(app).post(`/api/admin/listings/${id}/hide`).set(h).send({ reason });
const retablir = (h: Record<string, string>, id: string) => request(app).post(`/api/admin/listings/${id}/restore`).set(h);
const mettreEnAvant = (h: Record<string, string>, id: string, featured: boolean) =>
  request(app).post(`/api/admin/listings/${id}/featured`).set(h).send({ featured });
const liste = (h: Record<string, string>, requete = "") => request(app).get(`/api/admin/listings${requete}`).set(h);
const titres = async (h: Record<string, string>, requete: string) => (await liste(h, requete)).body.items.map((i: { title: string }) => i.title).sort();

describe("liste d'administration : ce qui est renvoyé, champ par champ", () => {
  it("ne renvoie que la liste blanche de champs (ni mot de passe, ni contact, ni description)", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id);
    const [ligne] = (await liste(h)).body.items;
    expect(Object.keys(ligne).sort()).toEqual(
      [
        "agencyName", "country", "createdAt", "currency", "featured", "hiddenByAdminAt", "id", "imageUrl", "location", "managerEmail", "managerId",
        "managerSubscriptionExpired", "managerSuspendedAt", "moderationReason", "price", "pricePeriod", "status", "title", "type",
      ].sort()
    );
  });

  it("porte le nom de l'agence, le motif, la date de masquage et la suspension du gestionnaire", async () => {
    const { h } = await admin();
    const manager = await createManager({ suspendedAt: new Date(2026, 10, 1) });
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Teranga Immobilier" });
    const annonce = await creerAnnonce(manager.id);
    await masquer(h, annonce.id);
    const [ligne] = (await liste(h)).body.items;
    expect(ligne).toMatchObject({ id: annonce.id, managerId: manager.id, managerEmail: manager.email, agencyName: "Teranga Immobilier", moderationReason: MOTIF });
    expect(ligne.hiddenByAdminAt).not.toBeNull();
    expect(ligne.managerSuspendedAt).not.toBeNull();
  });

  it("sans suspension ni masquage : ces champs sont vides", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id);
    const [ligne] = (await liste(h)).body.items;
    expect(ligne).toMatchObject({ hiddenByAdminAt: null, moderationReason: null, managerSuspendedAt: null, agencyName: null });
  });

  it.each([
    ["essai en cours", { subscriptionStatus: "TRIAL" as const, trialEndsAt: new Date(Date.now() + 5 * 86400000) }, false],
    ["abonnement actif sans échéance", { subscriptionStatus: "ACTIVE" as const, subscriptionEndsAt: null }, false],
    ["abonnement actif échu", { subscriptionStatus: "ACTIVE" as const, subscriptionEndsAt: new Date(Date.now() - 86400000) }, true],
    ["essai terminé", { subscriptionStatus: "TRIAL" as const, trialEndsAt: new Date(Date.now() - 86400000) }, true],
    ["abonnement annulé mais encore couvert", { subscriptionStatus: "CANCELLED" as const, subscriptionEndsAt: new Date(Date.now() + 5 * 86400000) }, false],
    // Date de fin inconnue : la condition vaut « inconnu », ce qui compte comme abonnement terminé.
    ["essai sans date de fin (inconnu)", { subscriptionStatus: "TRIAL" as const, trialEndsAt: null }, true],
  ])("abonnement terminé : %s → %s", async (_nom, compte, attendu) => {
    const { h } = await admin();
    const manager = await createManager(compte);
    await creerAnnonce(manager.id);
    const [ligne] = (await liste(h)).body.items;
    expect(ligne.managerSubscriptionExpired).toBe(attendu);
  });
});

describe("liste d'administration : tri, pages, filtres", () => {
  it("les plus récentes d'abord", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Ancienne", createdAt: new Date(2026, 0, 1) });
    await creerAnnonce(manager.id, { title: "Récente", createdAt: new Date(2026, 5, 1) });
    await creerAnnonce(manager.id, { title: "Milieu", createdAt: new Date(2026, 3, 1) });
    const ordre = (await liste(h)).body.items.map((i: { title: string }) => i.title);
    expect(ordre).toEqual(["Récente", "Milieu", "Ancienne"]);
  });

  it("une page ne dépasse pas sa taille, et la suivante reprend où la première s'arrête", async () => {
    const { h } = await admin();
    const manager = await createManager();
    for (const [i, t] of ["A", "B", "C"].entries()) await creerAnnonce(manager.id, { title: t, createdAt: new Date(2026, 0, 10 - i) });
    const p1 = (await liste(h, "?pageSize=2&page=1")).body;
    const p2 = (await liste(h, "?pageSize=2&page=2")).body;
    expect(p1.items.map((i: { title: string }) => i.title)).toEqual(["A", "B"]);
    expect(p2.items.map((i: { title: string }) => i.title)).toEqual(["C"]);
    expect(p1.total).toBe(3);
  });

  it("les filtres se cumulent (ET) : statut ET recherche", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Alpha brouillon", status: "DRAFT" });
    await creerAnnonce(manager.id, { title: "Alpha publiée" });
    await creerAnnonce(manager.id, { title: "Beta brouillon", status: "DRAFT" });
    expect(await titres(h, "?status=DRAFT&search=alpha")).toEqual(["Alpha brouillon"]);
    expect(await titres(h, "?status=PUBLISHED&search=alpha")).toEqual(["Alpha publiée"]);
  });

  it("le total suit les filtres, mais pas le compteur des masquées", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { title: "A" });
    await creerAnnonce(manager.id, { title: "B", status: "DRAFT" });
    await masquer(h, a.id);
    const res = (await liste(h, "?status=DRAFT")).body;
    expect(res.total).toBe(1);
    expect(res.counts.hidden).toBe(1);
  });

  it("filtre les annonces archivées", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Vieille", status: "ARCHIVED" });
    await creerAnnonce(manager.id, { title: "Neuve" });
    expect(await titres(h, "?status=ARCHIVED")).toEqual(["Vieille"]);
  });

  it("une annonce dont le gestionnaire n'a pas d'agence enregistrée figure quand même dans la liste et dans le total", async () => {
    const { h } = await admin();
    const sans = await createManager();
    const avec = await createManager();
    await testDb.insert(agencySettings).values({ userId: avec.id, agencyName: "Avec Agence" });
    await creerAnnonce(sans.id, { title: "Sans agence" });
    await creerAnnonce(avec.id, { title: "Avec agence" });
    const res = (await liste(h)).body;
    expect(res.total).toBe(2);
    expect(res.items).toHaveLength(2);
    // Le total filtré aussi : la jointure de comptage ne doit pas écarter l'annonce sans agence.
    expect((await liste(h, "?status=PUBLISHED")).body.total).toBe(2);
  });

  it.each([
    ["statut inconnu", "?status=INCONNU"],
    ["visibilité inconnue", "?visibility=AUTRE"],
    ["recherche de 101 caractères", `?search=${"a".repeat(101)}`],
  ])("refuse : %s, avec son code", async (_nom, requete) => {
    const { h } = await admin();
    const res = await liste(h, requete);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SEARCH_PARAMS_INVALID");
  });

  it("accepte une recherche de 100 caractères et ignore les espaces de bord", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Villa Ngor" });
    expect((await liste(h, `?search=${"a".repeat(100)}`)).status).toBe(200);
    expect(await titres(h, `?search=${encodeURIComponent("  Villa  ")}`)).toEqual(["Villa Ngor"]);
  });
});

describe("liste d'administration : la recherche", () => {
  it("cherche dans le nom d'agence seul, sans casse", async () => {
    const { h } = await admin();
    const agence = await createManager();
    const autre = await createManager();
    await testDb.insert(agencySettings).values({ userId: agence.id, agencyName: "Baobab Immo" });
    await creerAnnonce(agence.id, { title: "Studio", location: "Saly" });
    await creerAnnonce(autre.id, { title: "Maison", location: "Thiès" });
    expect(await titres(h, "?search=BAOBAB")).toEqual(["Studio"]);
  });

  it("ignore la casse dans le titre, le lieu et l'e-mail", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const autre = await createManager();
    await creerAnnonce(manager.id, { title: "Villa Ngor", location: "Saly" });
    await creerAnnonce(autre.id, { title: "Maison", location: "Somone" });
    expect(await titres(h, "?search=VILLA")).toEqual(["Villa Ngor"]);
    expect(await titres(h, "?search=SOMONE")).toEqual(["Maison"]);
    expect(await titres(h, `?search=${encodeURIComponent(manager.email.toUpperCase())}`)).toEqual(["Villa Ngor"]);
  });

  it("cherche un morceau n'importe où dans le texte (début, milieu, fin)", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Grande villa de plage", location: "Saly" });
    expect(await titres(h, "?search=grande")).toEqual(["Grande villa de plage"]);
    expect(await titres(h, "?search=plage")).toEqual(["Grande villa de plage"]);
    expect(await titres(h, "?search=villa%20de")).toEqual(["Grande villa de plage"]);
  });

  it("lit « _ » et « \\ » littéralement", async () => {
    const { h } = await admin();
    const manager = await createManager();
    await creerAnnonce(manager.id, { title: "Studio_A" });
    await creerAnnonce(manager.id, { title: "StudioXA" });
    await creerAnnonce(manager.id, { title: "Dossier a\\b" });
    await creerAnnonce(manager.id, { title: "Dossier ab" });
    expect(await titres(h, "?search=o_A")).toEqual(["Studio_A"]);
    expect(await titres(h, `?search=${encodeURIComponent("a\\b")}`)).toEqual(["Dossier a\\b"]);
  });
});

describe("masquage : valeurs limites, réponse et traces", () => {
  it("accepte un motif de 3 caractères, l'enregistre sans ses espaces de bord, et refuse 501 caractères", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id);
    const res = await masquer(h, a.id, "  abc  ");
    expect(res.status).toBe(200);
    expect((await testDb.select().from(listings).where(eq(listings.id, a.id)))[0].moderationReason).toBe("abc");

    const b = await creerAnnonce(manager.id);
    expect((await masquer(h, b.id, "m".repeat(500))).status).toBe(200);
    const c = await creerAnnonce(manager.id);
    const trop = await masquer(h, c.id, "m".repeat(501));
    expect(trop.status).toBe(400);
    expect(trop.body.code).toBe("VALIDATION_ERROR_FIELD");
    expect((await testDb.select().from(listings).where(eq(listings.id, c.id)))[0].hiddenByAdminAt).toBeNull();
  });

  it("la réponse porte la date de masquage enregistrée", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id);
    const res = await masquer(h, a.id);
    const [apres] = await testDb.select().from(listings).where(eq(listings.id, a.id));
    expect(res.body.success).toBe(true);
    expect(new Date(res.body.hiddenByAdminAt).getTime()).toBe(apres.hiddenByAdminAt!.getTime());
  });

  it("le journal du gestionnaire décrit l'annonce, sans attribuer l'action à un utilisateur de l'agence", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { title: "Villa Almadies" });
    await masquer(h, a.id);
    const [entree] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id));
    expect(entree).toMatchObject({
      action: "listing.hide_by_admin",
      entityType: "listing",
      entityId: a.id,
      entityLabel: "Villa Almadies",
      actorId: null,
      actorRole: null,
      actorLabel: "Système",
      details: `Annonce masquée de la vitrine par l'administration. Motif : ${MOTIF}`,
    });
  });

  it("la trace d'audit cite l'e-mail du gestionnaire, le titre et le motif", async () => {
    const { a, h } = await admin();
    const manager = await createManager();
    const annonce = await creerAnnonce(manager.id, { title: "Villa Almadies" });
    await masquer(h, annonce.id);
    const [audit] = await testDb.select().from(adminAuditLogs);
    expect(audit).toMatchObject({
      action: "listing.hide",
      adminId: a.id,
      targetUserId: manager.id,
      targetLabel: manager.email,
      details: `Annonce « Villa Almadies » masquée de la vitrine. Motif : ${MOTIF}`,
    });
  });

  it("les erreurs portent leur code : annonce inconnue, déjà masquée", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id);
    const inconnue = await masquer(h, "inconnue");
    expect(inconnue.status).toBe(404);
    expect(inconnue.body.code).toBe("LISTING_NOT_FOUND");
    await masquer(h, a.id);
    const deja = await masquer(h, a.id);
    expect(deja.status).toBe(409);
    expect(deja.body.code).toBe("LISTING_ALREADY_HIDDEN");
  });

  it("ne masque que l'annonce visée", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { title: "A" });
    await creerAnnonce(manager.id, { title: "B" });
    await masquer(h, a.id);
    const tout = await testDb.select().from(listings);
    expect(tout.filter((l: { hiddenByAdminAt: Date | null }) => l.hiddenByAdminAt)).toHaveLength(1);
  });
});

describe("rétablissement : cible, réponse codée et traces", () => {
  it("ne rétablit que l'annonce visée : les autres annonces masquées le restent", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { title: "A" });
    const b = await creerAnnonce(manager.id, { title: "B" });
    await masquer(h, a.id);
    await masquer(h, b.id, "Un autre motif de masquage");
    expect((await retablir(h, a.id)).status).toBe(200);
    const [apresA] = await testDb.select().from(listings).where(eq(listings.id, a.id));
    const [apresB] = await testDb.select().from(listings).where(eq(listings.id, b.id));
    expect(apresA.hiddenByAdminAt).toBeNull();
    expect(apresB.hiddenByAdminAt).not.toBeNull();
    expect(apresB.moderationReason).toBe("Un autre motif de masquage");
  });

  it("une annonce non masquée répond 409 avec son code ; une inconnue 404 avec le sien", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id);
    const non = await retablir(h, a.id);
    expect(non.status).toBe(409);
    expect(non.body.code).toBe("LISTING_NOT_HIDDEN");
    const inconnue = await retablir(h, "inconnue");
    expect(inconnue.status).toBe(404);
    expect(inconnue.body.code).toBe("LISTING_NOT_FOUND");
  });

  it("la trace d'audit cite l'e-mail du gestionnaire et le titre ; le journal du gestionnaire décrit l'annonce", async () => {
    const { a, h } = await admin();
    const manager = await createManager();
    const annonce = await creerAnnonce(manager.id, { title: "Villa Almadies" });
    await masquer(h, annonce.id);
    await retablir(h, annonce.id);

    const [audit] = await testDb.select().from(adminAuditLogs).where(eq(adminAuditLogs.action, "listing.restore"));
    expect(audit).toMatchObject({
      adminId: a.id,
      targetUserId: manager.id,
      targetLabel: manager.email,
      details: "Annonce « Villa Almadies » rétablie sur la vitrine",
    });

    const entrees = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, manager.id));
    const entree = entrees.find((e: { action: string }) => e.action === "listing.restore_by_admin");
    expect(entree).toMatchObject({
      entityType: "listing",
      entityId: annonce.id,
      entityLabel: "Villa Almadies",
      actorId: null,
      actorLabel: "Système",
      details: "Annonce rétablie sur la vitrine par l'administration",
    });
  });
});

describe("mise en avant : cible, réponse et traces", () => {
  it("ne change que l'annonce visée", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { title: "A" });
    const b = await creerAnnonce(manager.id, { title: "B" });
    await mettreEnAvant(h, a.id, true);
    const [apresA] = await testDb.select().from(listings).where(eq(listings.id, a.id));
    const [apresB] = await testDb.select().from(listings).where(eq(listings.id, b.id));
    expect(apresA.featured).toBe(true);
    expect(apresB.featured).toBe(false);
  });

  it("la réponse reprend la valeur demandée, qu'elle ait changé ou non", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id);
    expect((await mettreEnAvant(h, a.id, true)).body).toEqual({ success: true, featured: true });
    expect((await mettreEnAvant(h, a.id, true)).body).toEqual({ success: true, featured: true });
    expect((await mettreEnAvant(h, a.id, false)).body).toEqual({ success: true, featured: false });
  });

  it("la trace d'audit cite l'e-mail du gestionnaire, le titre et le sens du changement", async () => {
    const { a, h } = await admin();
    const manager = await createManager();
    const annonce = await creerAnnonce(manager.id, { title: "Villa Almadies" });
    await mettreEnAvant(h, annonce.id, true);
    await mettreEnAvant(h, annonce.id, false);
    const audits = await testDb.select().from(adminAuditLogs);
    const mise = audits.find((x: { action: string }) => x.action === "listing.feature");
    const retrait = audits.find((x: { action: string }) => x.action === "listing.unfeature");
    expect(mise).toMatchObject({ adminId: a.id, targetUserId: manager.id, targetLabel: manager.email, details: "Annonce « Villa Almadies » mise en avant" });
    expect(retrait).toMatchObject({ targetLabel: manager.email, details: "Annonce « Villa Almadies » retirée de la mise en avant" });
    expect(audits).toHaveLength(2);
  });

  it("sans changement, aucune trace n'est laissée", async () => {
    const { h } = await admin();
    const manager = await createManager();
    const a = await creerAnnonce(manager.id, { featured: true });
    await mettreEnAvant(h, a.id, true);
    expect(await testDb.select().from(adminAuditLogs)).toHaveLength(0);
  });
});
