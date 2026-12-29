import * as Sentry from "@sentry/node";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { listingLeads, listings } from "../db/schema";
import { EMAILS_DEMANDE_PAR_HEURE } from "../services/demandeVitrine.service";
import * as emailService from "../services/email.service";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

// Le reste de Sentry reste réel : l'application s'en sert au démarrage.
vi.mock("@sentry/node", async (importOriginal) => ({ ...(await importOriginal<typeof import("@sentry/node")>()), captureException: vi.fn() }));

/** Une demande déposée sur la vitrine n'était visible que dans l'application : l'agence pouvait la découvrir des jours plus tard. */
const DEMANDE = { prospectName: "Awa Sow", prospectEmail: "awa@test.local", prospectPhone: "77 123 45 67" };

async function creerAnnonce(managerId: string, surcharge: Partial<typeof listings.$inferInsert> = {}) {
  const [annonce] = await testDb
    .insert(listings)
    .values({ managerId, title: "Terrain Diamniadio", description: "300 m², titre foncier", price: 9000000, location: "Diamniadio", country: "SN", ...surcharge })
    .returning();
  return annonce;
}

const deposer = (annonceId: string, surcharge: Record<string, string> = {}) =>
  request(app).post(`/api/listings/public/${annonceId}/leads`).send({ ...DEMANDE, ...surcharge });

describe("demande de la vitrine : l'agence est prévenue par e-mail", () => {
  let envoi: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("envoie un seul e-mail, à l'adresse du compte et non à celle affichée sur l'annonce, avec de quoi rappeler", async () => {
    const agence = await createManager({ email: "agence@test.local" });
    const annonce = await creerAnnonce(agence.id, { contactEmail: "autre@test.local" });

    expect((await deposer(annonce.id, { preferredDate: "2027-01-05" })).status).toBe(201);

    expect(envoi).toHaveBeenCalledTimes(1);
    const [destinataire, sujet, html] = envoi.mock.calls[0] as [string, string, string];
    expect(destinataire).toBe("agence@test.local");
    expect(sujet).toBe("Demande de visite — Terrain Diamniadio");
    for (const attendu of ["Awa Sow", "77 123 45 67", "awa@test.local", "5 janvier 2027", "/leads"]) expect(html).toContain(attendu);
  });

  it("signale qu'un message existe sans le recopier, et distingue une demande d'information", async () => {
    const agence = await createManager();
    const annonce = await creerAnnonce(agence.id);

    await deposer(annonce.id, { requestType: "INFO", message: "TEXTE-LIBRE https://piege.test" });

    const [, sujet, html] = envoi.mock.calls[0] as [string, string, string];
    expect(sujet).toBe("Demande d'information — Terrain Diamniadio");
    expect(html).toContain("Un message accompagne cette demande");
    expect(html).not.toContain("TEXTE-LIBRE");
  });

  it("écrit dans la langue du gestionnaire", async () => {
    const agence = await createManager({ language: "en" });
    const annonce = await creerAnnonce(agence.id);
    await deposer(annonce.id);
    expect((envoi.mock.calls[0] as string[])[1]).toBe("Viewing request — Terrain Diamniadio");
  });

  it("n'envoie rien pour une demande refusée", async () => {
    const agence = await createManager();
    const brouillon = await creerAnnonce(agence.id, { status: "DRAFT" });
    const publiee = await creerAnnonce(agence.id);
    expect((await deposer(brouillon.id)).status).toBe(404);
    expect((await deposer(publiee.id, { prospectPhone: "bonjour" })).status).toBe(400);
    expect(envoi).not.toHaveBeenCalled();
  });

  it("au-delà du plafond horaire de l'agence, la demande est enregistrée mais l'e-mail n'est plus envoyé", async () => {
    const agence = await createManager();
    const voisine = await createManager();
    const annonce = await creerAnnonce(agence.id);
    const ligne = { listingId: annonce.id, managerId: agence.id, ...DEMANDE };
    // Une demande de plus d'une heure ne compte pas : la dernière place reste libre.
    await testDb.insert(listingLeads).values([
      ...Array.from({ length: EMAILS_DEMANDE_PAR_HEURE - 1 }, () => ligne),
      { ...ligne, createdAt: new Date(Date.now() - 2 * 3600 * 1000) },
    ]);

    expect((await deposer(annonce.id)).status).toBe(201);
    expect(envoi).toHaveBeenCalledTimes(1);
    expect((await deposer(annonce.id)).status).toBe(201);
    expect(envoi).toHaveBeenCalledTimes(1);
    expect(await testDb.select().from(listingLeads).where(eq(listingLeads.listingId, annonce.id))).toHaveLength(EMAILS_DEMANDE_PAR_HEURE + 2);

    // Le plafond est propre à chaque agence.
    await deposer((await creerAnnonce(voisine.id)).id);
    expect(envoi).toHaveBeenCalledTimes(2);
  });

  it("un envoi en échec n'empêche pas le visiteur de déposer sa demande", async () => {
    envoi.mockRejectedValue(new Error("SMTP indisponible"));
    const agence = await createManager();
    const annonce = await creerAnnonce(agence.id);
    expect((await deposer(annonce.id)).status).toBe(201);
    expect(await testDb.select().from(listingLeads).where(eq(listingLeads.listingId, annonce.id))).toHaveLength(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});
