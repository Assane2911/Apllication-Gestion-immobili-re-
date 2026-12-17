import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { listings } from "../db/schema";
import { deleteStorageObjectBestEffort, uploadPublicFile } from "../services/storage.service";
import { authHeader, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

vi.mock("../services/storage.service", () => ({
  uploadPublicFile: vi.fn(),
  deleteStorageObjectBestEffort: vi.fn().mockResolvedValue(undefined),
}));

/**
 * Photos d'une annonce : de 1 à 5, la première est l'image principale (image_url), les suivantes sont dans additional_photos.
 * Une annonce publiée en a au moins une ; un brouillon peut en attendre.
 */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const A = "http://test.local/a.png";
const B = "http://test.local/b.png";
const C = "http://test.local/c.png";

let numero = 0;
beforeEach(() => {
  numero = 0;
  vi.mocked(uploadPublicFile).mockReset();
  // Chaque envoi reçoit une adresse distincte, dans l'ordre : n1, n2…
  vi.mocked(uploadPublicFile).mockImplementation(async () => `http://test.local/n${++numero}.png`);
  vi.mocked(deleteStorageObjectBestEffort).mockClear();
  vi.mocked(deleteStorageObjectBestEffort).mockResolvedValue(undefined);
});

const CHAMPS = { title: "Villa Ngor", description: "Belle villa", price: "100", location: "Ngor, Dakar" };
function envoi(methode: "post" | "put", chemin: string, h: Record<string, string>, champs: Record<string, string> = {}, photos = 0, nom = "photos") {
  let r = request(app)[methode](chemin).set(h);
  for (const [k, v] of Object.entries(methode === "post" ? { ...CHAMPS, ...champs } : champs)) r = r.field(k, v);
  for (let i = 0; i < photos; i++) r = r.attach(nom, PNG, { filename: `p${i}.png`, contentType: "image/png" });
  return r;
}
async function annonce(managerId: string, extra: Partial<typeof listings.$inferInsert> = {}) {
  const [ligne] = await testDb.insert(listings).values({ managerId, title: "Villa", description: "Belle villa", price: 100, location: "Ngor", ...extra }).returning();
  return ligne;
}
const relire = async (id: string) => (await testDb.select().from(listings).where(eq(listings.id, id)))[0];

describe("création : 1 à 5 photos, la première est la principale", () => {
  it("enregistre les photos dans l'ordre d'envoi : la première dans image_url, les autres dans additional_photos", async () => {
    const h = authHeader(tokenFor(await createManager()));

    const res = await envoi("post", "/api/listings", h, {}, 3);

    expect(res.status).toBe(201);
    expect(res.body.photos).toEqual(["http://test.local/n1.png", "http://test.local/n2.png", "http://test.local/n3.png"]);
    expect(res.body.imageUrl).toBe("http://test.local/n1.png");
    expect(res.body).not.toHaveProperty("additionalPhotos");
    const ligne = await relire(res.body.id);
    expect(ligne.imageUrl).toBe("http://test.local/n1.png");
    expect(JSON.parse(ligne.additionalPhotos!)).toEqual(["http://test.local/n2.png", "http://test.local/n3.png"]);
  });

  it("accepte exactement 5 photos et refuse la 6e, sans rien envoyer vers le stockage", async () => {
    const h = authHeader(tokenFor(await createManager()));
    expect((await envoi("post", "/api/listings", h, {}, 5)).status).toBe(201);
    vi.mocked(uploadPublicFile).mockClear();

    const res = await envoi("post", "/api/listings", h, {}, 6);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "LISTING_PHOTO_LIMIT", params: { max: 5 } });
    expect(uploadPublicFile).not.toHaveBeenCalled();
    expect(await testDb.select().from(listings)).toHaveLength(1);
  });

  it("une annonce publiée (statut par défaut) sans photo est refusée ; un brouillon sans photo est accepté", async () => {
    const h = authHeader(tokenFor(await createManager()));

    const refus = await envoi("post", "/api/listings", h);
    const refusExplicite = await envoi("post", "/api/listings", h, { status: "PUBLISHED" });
    const brouillon = await envoi("post", "/api/listings", h, { status: "DRAFT" });

    expect(refus.status).toBe(400);
    expect(refus.body.code).toBe("LISTING_PHOTO_REQUIRED");
    expect(refusExplicite.body.code).toBe("LISTING_PHOTO_REQUIRED");
    expect(brouillon.status).toBe(201);
    expect(brouillon.body.photos).toEqual([]);
    expect(await testDb.select().from(listings)).toHaveLength(1);
  });

  it("l'ancien champ « image » (une seule photo) reste accepté", async () => {
    const h = authHeader(tokenFor(await createManager()));

    const res = await envoi("post", "/api/listings", h, {}, 1, "image");

    expect(res.status).toBe(201);
    expect(res.body.photos).toEqual(["http://test.local/n1.png"]);
  });

  it("un fichier dont le contenu n'est pas une image est refusé : aucune photo n'est envoyée, même les bonnes", async () => {
    const h = authHeader(tokenFor(await createManager()));

    const res = await request(app)
      .post("/api/listings")
      .set(h)
      .field("title", "Villa")
      .field("description", "Belle villa")
      .field("price", "100")
      .field("location", "Ngor")
      .attach("photos", PNG, { filename: "ok.png", contentType: "image/png" })
      .attach("photos", Buffer.from("ceci n'est pas une image"), { filename: "faux.png", contentType: "image/png" });

    expect(res.status).toBe(400);
    expect(uploadPublicFile).not.toHaveBeenCalled();
    expect(await testDb.select().from(listings)).toHaveLength(0);
  });

  it("si le stockage échoue sur une photo, celles déjà envoyées sont retirées et rien n'est enregistré", async () => {
    const h = authHeader(tokenFor(await createManager()));
    vi.mocked(uploadPublicFile).mockReset();
    vi.mocked(uploadPublicFile).mockResolvedValueOnce(A).mockRejectedValueOnce(new Error("stockage indisponible"));

    const res = await envoi("post", "/api/listings", h, {}, 2);

    expect(res.status).toBe(500);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(A);
    expect(await testDb.select().from(listings)).toHaveLength(0);
  });
});

describe("modification : conserver, retirer, réordonner, ajouter", () => {
  async function avecTroisPhotos() {
    const manager = await createManager();
    const a = await annonce(manager.id, { imageUrl: A, additionalPhotos: JSON.stringify([B, C]) });
    return { h: authHeader(tokenFor(manager)), a, manager };
  }

  it("`keep` fixe l'ordre : mettre une photo en premier en fait la principale, sans rien retirer du stockage", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([C, A, B]) });

    expect(res.status).toBe(200);
    expect(res.body.photos).toEqual([C, A, B]);
    expect(res.body.imageUrl).toBe(C);
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
    expect(uploadPublicFile).not.toHaveBeenCalled();
  });

  it("une photo absente de `keep` est retirée de l'annonce ET du stockage public", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([A, C]) });

    expect(res.body.photos).toEqual([A, C]);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledTimes(1);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(B);
  });

  it("les nouvelles photos s'ajoutent après celles conservées", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([A, B, C]) }, 2);

    expect(res.status).toBe(200);
    expect(res.body.photos).toEqual([A, B, C, "http://test.local/n1.png", "http://test.local/n2.png"]);
  });

  it("refuse un total de plus de 5 photos, sans rien changer ni retirer", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([A, B, C]) }, 3);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "LISTING_PHOTO_LIMIT", params: { max: 5 } });
    expect(uploadPublicFile).not.toHaveBeenCalled();
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
    expect((await relire(a.id)).imageUrl).toBe(A);
  });

  it("une adresse qui n'est pas déjà une photo de l'annonce est refusée dans `keep` (jamais retirée ni conservée)", async () => {
    const { h, a } = await avecTroisPhotos();
    const autre = "http://test.local/une-photo-d-un-autre-gestionnaire.png";

    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([A, autre]) });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("LISTING_PHOTO_INVALID");
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
    expect((await relire(a.id)).additionalPhotos).toBe(JSON.stringify([B, C]));
  });

  it("un `keep` illisible est refusé", async () => {
    const { h, a } = await avecTroisPhotos();
    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: "pas du json" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("LISTING_PHOTO_INVALID");
  });

  it("sans `keep`, les photos existantes restent et les nouvelles s'ajoutent", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, { title: "Nouveau titre" }, 1);

    expect(res.body.photos).toEqual([A, B, C, "http://test.local/n1.png"]);
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
  });

  it("l'ancien champ « image » remplace la photo principale, garde les autres et retire l'ancienne du stockage", async () => {
    const { h, a } = await avecTroisPhotos();

    const res = await envoi("put", `/api/listings/${a.id}`, h, {}, 1, "image");

    expect(res.body.photos).toEqual(["http://test.local/n1.png", B, C]);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(A);
  });

  it("un `keep` identique à l'existant, sans autre champ, n'est pas une modification (400 NOTHING_TO_UPDATE)", async () => {
    const { h, a } = await avecTroisPhotos();
    const res = await envoi("put", `/api/listings/${a.id}`, h, { keep: JSON.stringify([A, B, C]) });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NOTHING_TO_UPDATE");
  });

  it("retirer la dernière photo d'une annonce publiée est refusé ; le faire en la passant en brouillon est accepté", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const a = await annonce(manager.id, { imageUrl: A, status: "PUBLISHED" });

    const refus = await envoi("put", `/api/listings/${a.id}`, h, { keep: "[]" });

    expect(refus.status).toBe(400);
    expect(refus.body.code).toBe("LISTING_PHOTO_REQUIRED");
    expect((await relire(a.id)).imageUrl).toBe(A);
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();

    const accepte = await envoi("put", `/api/listings/${a.id}`, h, { keep: "[]", status: "DRAFT" });
    expect(accepte.status).toBe(200);
    expect(accepte.body.photos).toEqual([]);
    expect(deleteStorageObjectBestEffort).toHaveBeenCalledWith(A);
  });

  it("publier un brouillon sans photo est refusé ; avec une photo envoyée en même temps, c'est accepté", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const a = await annonce(manager.id, { status: "DRAFT" });

    const refus = await envoi("put", `/api/listings/${a.id}`, h, { status: "PUBLISHED" });
    const accepte = await envoi("put", `/api/listings/${a.id}`, h, { status: "PUBLISHED" }, 1);

    expect(refus.body.code).toBe("LISTING_PHOTO_REQUIRED");
    expect(accepte.status).toBe(200);
    expect(accepte.body.status).toBe("PUBLISHED");
  });

  it("une annonce déjà publiée sans photo (créée avant cette règle) reste modifiable tant qu'on ne touche pas à ses photos", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const a = await annonce(manager.id, { status: "PUBLISHED", imageUrl: null });

    const res = await envoi("put", `/api/listings/${a.id}`, h, { title: "Villa rénovée" });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Villa rénovée");
  });

  it("l'annonce d'un autre gestionnaire n'est ni modifiée ni touchée dans le stockage (404)", async () => {
    const { a } = await avecTroisPhotos();
    const intrus = authHeader(tokenFor(await createManager()));

    const res = await envoi("put", `/api/listings/${a.id}`, intrus, { keep: "[]", status: "DRAFT" }, 1);

    expect(res.status).toBe(404);
    expect(uploadPublicFile).not.toHaveBeenCalled();
    expect(deleteStorageObjectBestEffort).not.toHaveBeenCalled();
    expect((await relire(a.id)).imageUrl).toBe(A);
  });
});

describe("lecture et suppression", () => {
  it("la vitrine et le CRM exposent `photos` (principale d'abord), jamais le champ JSON brut ni le gestionnaire", async () => {
    const manager = await createManager();
    const a = await annonce(manager.id, { status: "PUBLISHED", country: "SN", imageUrl: A, additionalPhotos: JSON.stringify([B]) });
    const h = authHeader(tokenFor(manager));

    const detail = await request(app).get(`/api/listings/public/${a.id}`);
    const liste = await request(app).get("/api/listings/public");
    const crm = await request(app).get(`/api/listings/${a.id}`).set(h);
    const crmListe = await request(app).get("/api/listings").set(h);

    for (const corps of [detail.body, liste.body.items[0], crm.body, crmListe.body.items[0]]) {
      expect(corps.photos).toEqual([A, B]);
      expect(corps.imageUrl).toBe(A);
      expect(corps).not.toHaveProperty("additionalPhotos");
    }
    expect(detail.body).not.toHaveProperty("managerId");
  });

  it("une annonce sans photo ou à champ JSON illisible a `photos` = liste vide ou la seule principale, sans erreur", async () => {
    const manager = await createManager();
    const sans = await annonce(manager.id, { status: "PUBLISHED", imageUrl: null });
    const abime = await annonce(manager.id, { status: "PUBLISHED", imageUrl: A, additionalPhotos: "{pas du json" });

    expect((await request(app).get(`/api/listings/public/${sans.id}`)).body.photos).toEqual([]);
    expect((await request(app).get(`/api/listings/public/${abime.id}`)).body.photos).toEqual([A]);
  });

  it("supprimer l'annonce retire TOUTES ses photos du stockage", async () => {
    const manager = await createManager();
    const a = await annonce(manager.id, { imageUrl: A, additionalPhotos: JSON.stringify([B, C]) });

    const res = await request(app).delete(`/api/listings/${a.id}`).set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(204);
    expect(vi.mocked(deleteStorageObjectBestEffort).mock.calls.map((c) => c[0]).sort()).toEqual([A, B, C]);
  });
});
