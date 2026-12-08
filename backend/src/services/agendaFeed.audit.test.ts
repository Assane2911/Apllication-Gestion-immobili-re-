import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import { agendaFeeds } from "../db/schema";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { calendrierDuJeton, definirMasquageLocataires, etatDuLien, genererLien, supprimerLien } from "./agendaFeed.service";

/**
 * Audit par sabotage de agendaFeed.service.ts : 59 variantes du code ont été introduites une à une.
 * Les tests existants (agendaFeed.controller.test.ts, par la route HTTP) en attrapaient 41. Les 18 autres se répartissent ainsi :
 *
 *  - 16 tuées par ce fichier, qui appelle le service directement : jeton mal formé refusé AVANT toute lecture en base (début,
 *    fin, longueur), état et suppression limités à l'agence concernée, date de création du lien, remplacement
 *    d'un lien qui remet la « dernière lecture » à zéro et renouvelle la date, réglage de masquage relu pour la bonne agence,
 *    agence lue par jointure sur le lien (et non le premier compte venu), « dernière lecture » réécrite à l'heure pile et
 *    seulement pour l'agence du lien, échec de cette écriture sans effet sur le calendrier, langue du gestionnaire et instant
 *    de génération transmis au calendrier.
 *  - 2 équivalentes, non testables : `lastUsedAt: null` retiré de l'insertion initiale d'un lien (la colonne est nulle par
 *    défaut) ; `updatedAt: new Date()` retiré de la mise à jour du masquage (la colonne se met à jour d'elle-même à chaque
 *    écriture : le test de la date de modification le vérifie, sans pouvoir distinguer les deux).
 */
const ACTIF = { subscriptionStatus: "ACTIVE" as const };
const TOKEN_VALIDE = "A".repeat(43);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.UTC(2026, 5, 15, 8, 0, 0)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ligneDe = async (managerId: string) => (await testDb.select().from(agendaFeeds).where(eq(agendaFeeds.managerId, managerId)))[0];

describe("jeton mal formé : refusé sans toucher à la base", () => {
  it.each([
    ["un caractère devant un jeton valide", `x${TOKEN_VALIDE}`],
    ["un caractère derrière un jeton valide", `${TOKEN_VALIDE}x`],
    ["trop court", "A".repeat(42)],
    ["un caractère interdit", `${"A".repeat(42)}!`],
    ["vide", ""],
  ])("%s", async (_nom, token) => {
    const select = vi.spyOn(db, "select");

    expect(await calendrierDuJeton(token)).toBeNull();

    expect(select).not.toHaveBeenCalled();
  });
});

describe("état du lien", () => {
  it("n'est actif que pour l'agence qui a un lien, même quand une autre en a un", async () => {
    const avecLien = await createManager(ACTIF);
    const sansLien = await createManager(ACTIF);
    await genererLien(avecLien.id);

    expect(await etatDuLien(sansLien.id)).toEqual({ active: false, createdAt: null, lastUsedAt: null, hideTenantNames: false });
    expect((await etatDuLien(avecLien.id)).active).toBe(true);
  });

  it("rend la date de création du lien et celle de la dernière lecture", async () => {
    const manager = await createManager(ACTIF);
    const cree = await genererLien(manager.id);
    const lecture = new Date(Date.UTC(2026, 5, 15, 9, 0, 0));
    await testDb.update(agendaFeeds).set({ lastUsedAt: lecture }).where(eq(agendaFeeds.managerId, manager.id));

    const etat = await etatDuLien(manager.id);

    expect(etat.createdAt).toEqual(cree.createdAt);
    expect(etat.lastUsedAt).toEqual(lecture);
  });
});

describe("réglage de masquage des noms", () => {
  it("met à jour la date de modification du lien", async () => {
    const manager = await createManager(ACTIF);
    await genererLien(manager.id);
    const plusTard = new Date(Date.UTC(2026, 5, 16, 10, 0, 0));
    vi.setSystemTime(plusTard);

    await definirMasquageLocataires(manager.id, true);

    expect((await ligneDe(manager.id)).updatedAt).toEqual(plusTard);
  });
});

describe("génération du lien", () => {
  it("rend la date de création réelle du lien", async () => {
    const manager = await createManager(ACTIF);

    const lien = await genererLien(manager.id);

    expect(lien.createdAt).toEqual(new Date(Date.UTC(2026, 5, 15, 8, 0, 0)));
    expect((await ligneDe(manager.id)).createdAt).toEqual(lien.createdAt);
  });

  it("régénérer remet la « dernière lecture » à zéro et renouvelle la date de création", async () => {
    const manager = await createManager(ACTIF);
    const ancien = await genererLien(manager.id);
    await calendrierDuJeton(ancien.token, new Date(Date.UTC(2026, 5, 15, 8, 30, 0)));
    expect((await etatDuLien(manager.id)).lastUsedAt).not.toBeNull();
    const plusTard = new Date(Date.UTC(2026, 5, 20, 12, 0, 0));
    vi.setSystemTime(plusTard);

    const nouveau = await genererLien(manager.id);

    const etat = await etatDuLien(manager.id);
    expect(etat.lastUsedAt).toBeNull();
    expect(etat.createdAt).toEqual(plusTard);
    expect(nouveau.createdAt).toEqual(plusTard);
  });

  it("rend le réglage de masquage de L'AGENCE, pas celui d'une autre", async () => {
    const masquante = await createManager(ACTIF);
    const autre = await createManager(ACTIF);
    await genererLien(masquante.id);
    await definirMasquageLocataires(masquante.id, true);

    const lien = await genererLien(autre.id);

    expect(lien.hideTenantNames).toBe(false);
    expect((await genererLien(masquante.id)).hideTenantNames).toBe(true);
  });
});

describe("suppression du lien", () => {
  it("ne supprime que le lien de l'agence, pas ceux des autres", async () => {
    const une = await createManager(ACTIF);
    const autre = await createManager(ACTIF);
    await genererLien(une.id);
    await genererLien(autre.id);

    await supprimerLien(une.id);

    expect(await ligneDe(une.id)).toBeUndefined();
    expect(await ligneDe(autre.id)).toBeDefined();
  });
});

describe("lecture du calendrier par son jeton", () => {
  it("lit l'agence DU LIEN : un compte suspendu créé avant elle ne la bloque pas", async () => {
    await createManager({ ...ACTIF, suspendedAt: new Date(Date.UTC(2026, 0, 1)) });
    const manager = await createManager(ACTIF);
    const { token } = await genererLien(manager.id);

    expect(await calendrierDuJeton(token)).toContain("BEGIN:VCALENDAR");
  });

  it("réécrit la « dernière lecture » exactement une heure après la précédente, pas avant", async () => {
    const manager = await createManager(ACTIF);
    const { token } = await genererLien(manager.id);
    const premiere = new Date(Date.UTC(2026, 5, 15, 8, 0, 0));
    await testDb.update(agendaFeeds).set({ lastUsedAt: premiere }).where(eq(agendaFeeds.managerId, manager.id));

    await calendrierDuJeton(token, new Date(premiere.getTime() + 3_600_000 - 1));
    expect((await ligneDe(manager.id)).lastUsedAt).toEqual(premiere);

    const pile = new Date(premiere.getTime() + 3_600_000);
    await calendrierDuJeton(token, pile);
    expect((await ligneDe(manager.id)).lastUsedAt).toEqual(pile);
  });

  it("ne réécrit que la « dernière lecture » du lien lu, pas celle des autres agences", async () => {
    const lue = await createManager(ACTIF);
    const voisine = await createManager(ACTIF);
    const { token } = await genererLien(lue.id);
    await genererLien(voisine.id);
    const avant = (await ligneDe(voisine.id)).lastUsedAt;

    await calendrierDuJeton(token, new Date(Date.UTC(2026, 5, 15, 9, 0, 0)));

    expect((await ligneDe(lue.id)).lastUsedAt).not.toBeNull();
    expect((await ligneDe(voisine.id)).lastUsedAt).toEqual(avant);
  });

  it("un échec d'écriture de la « dernière lecture » ne l'empêche pas de répondre", async () => {
    const manager = await createManager(ACTIF);
    const { token } = await genererLien(manager.id);
    vi.spyOn(db, "update").mockImplementation((() => ({
      set: () => ({ where: () => Promise.reject(new Error("panne d'écriture")) }),
    })) as never);

    await expect(calendrierDuJeton(token, new Date(Date.UTC(2026, 5, 15, 9, 0, 0)))).resolves.toContain("BEGIN:VCALENDAR");
  });

  it("écrit le calendrier dans la langue du gestionnaire", async () => {
    const manager = await createManager({ ...ACTIF, language: "en" });
    const { token } = await genererLien(manager.id);

    const ics = (await calendrierDuJeton(token)) as string;

    expect(ics).toContain("X-WR-CALNAME:ImmoPlatform Pro — Due dates");
  });

  it("horodate chaque échéance du calendrier à l'instant demandé", async () => {
    const manager = await createManager(ACTIF);
    const property = await createProperty(manager.id, { title: "Villa Baobab" });
    const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow" });
    const contract = await createContract(property.id, tenant.id, { startDate: new Date(2026, 0, 1), endDate: new Date(2027, 0, 1) });
    await createInvoice(contract.id, { dueDate: new Date(2026, 5, 20), amount: 500, amountPaid: 200 });
    const { token } = await genererLien(manager.id);

    const ics = (await calendrierDuJeton(token, new Date(Date.UTC(2026, 5, 15, 9, 30, 45)))) as string;

    expect(ics).toContain("DTSTAMP:20260615T093045Z");
  });
});
