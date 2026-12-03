import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { agencySettings, whatsappUsage } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { derniersMois, enregistrerEnvoiWhatsapp, lireUsagePlateformeWhatsapp, lireUsageWhatsapp } from "./whatsappUsage.service";

/**
 * Audit par sabotage de whatsappUsage.service.ts (le compteur des messages WhatsApp envoyés, que Meta facture : enregistrement d'un
 * envoi, mois civils, lecture par agence, vue d'ensemble de la plateforme).
 * 86 mutations du service ont été jouées contre whatsappUsage.test.ts, adminWhatsapp.test.ts, whatsapp.cas.test.ts et
 * whatsapp.service.test.ts : 21 survivaient. Ce fichier en tue 17 ; les 4 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - la lecture sans borne d'historique, pour une agence comme pour la plateforme (`gte` retiré) : les résultats sont ensuite rangés mois
 *    par mois parmi les six mois demandés, les lignes plus anciennes n'y figurent jamais. Seul `moisChoisi` hors de la période, que la
 *    fonction exclut expressément (« doit figurer parmi les `nbMois` derniers mois »), les ferait apparaître ;
 *  - le tri par mois décroissant à la lecture d'une agence : le résultat est reconstruit mois par mois, l'ordre de lecture ne compte pas ;
 *  - le nom de repli « identifiant de l'agence » : la colonne `manager_id` référence un compte, qui existe donc toujours dans la lecture
 *    des noms : la valeur de repli n'est jamais lue.
 */

afterEach(() => vi.restoreAllMocks());

const lignes = (managerId: string) => testDb.select().from(whatsappUsage).where(eq(whatsappUsage.managerId, managerId));

describe("enregistrerEnvoiWhatsapp — la date de mise à jour et le journal d'erreur", () => {
  it("la ligne est mise à jour à la date de l'envoi le plus récent", async () => {
    const manager = await createManager();
    const contexte = { managerId: manager.id, type: "avis_echeance" } as const;
    const premier = new Date("2026-10-12T09:00:00Z");
    const second = new Date("2026-10-20T15:30:00Z");

    await enregistrerEnvoiWhatsapp(contexte, { simulated: false }, premier);
    await enregistrerEnvoiWhatsapp(contexte, { simulated: false }, second);

    const [ligne] = await lignes(manager.id);
    expect(ligne.sent).toBe(2);
    expect(ligne.updatedAt).toEqual(second);
  });

  it("ne lève jamais : une panne du compteur est journalisée avec son message, sans casser l'envoi", async () => {
    const erreurs = vi.spyOn(console, "error").mockImplementation(() => {});

    // Une agence qui n'existe pas : la clé étrangère refuse la ligne.
    await expect(enregistrerEnvoiWhatsapp({ managerId: "agence-inconnue", type: "avis_echeance" }, { simulated: false })).resolves.toBeUndefined();

    expect(erreurs).toHaveBeenCalledTimes(1);
    expect(erreurs.mock.calls[0][0]).toBe("[whatsapp] Compteur d'envois non mis à jour :");
    expect(typeof erreurs.mock.calls[0][1]).toBe("string");
  });
});

describe("derniersMois", () => {
  it("rend six mois par défaut, du plus récent au plus ancien, à travers le changement d'année", () => {
    expect(derniersMois(undefined, new Date("2026-02-15T10:00:00Z"))).toEqual(["2026-02", "2026-01", "2025-12", "2025-11", "2025-10", "2025-09"]);
    expect(derniersMois(2, new Date("2026-03-31T23:00:00Z"))).toEqual(["2026-03", "2026-02"]);
  });
});

describe("lireUsageWhatsapp — types inconnus et coût estimé", () => {
  it("ignore une ligne d'un type que l'application n'envoie pas, sans polluer le détail par type", async () => {
    const manager = await createManager();
    await testDb.insert(whatsappUsage).values([
      { managerId: manager.id, month: "2026-10", type: "avis_echeance", sent: 2, failed: 0 },
      { managerId: manager.id, month: "2026-10", type: "type_disparu", sent: 5, failed: 1 },
    ]);

    const [octobre] = await lireUsageWhatsapp(manager.id, 1, new Date("2026-10-15T00:00:00Z"));

    expect(octobre.parType).toEqual({ avis_echeance: 2, echeance_proche: 0, relance_impaye: 0 });
    expect(octobre.envoyes).toBe(2);
    // Les échecs, eux, comptent toutes les lignes.
    expect(octobre.echecs).toBe(1);
  });

  it("arrondit le coût estimé à quatre décimales, au plus proche", async () => {
    const manager = await createManager();
    await testDb.insert(whatsappUsage).values({ managerId: manager.id, month: "2026-10", type: "avis_echeance", sent: 1, failed: 0 });
    const avant = env.whatsapp.coutMessageUtilityUsd;
    try {
      env.whatsapp.coutMessageUtilityUsd = 0.01236;
      expect((await lireUsageWhatsapp(manager.id, 1, new Date("2026-10-15T00:00:00Z")))[0].coutEstimeUsd).toBe(0.0124);
      env.whatsapp.coutMessageUtilityUsd = 0.01234;
      expect((await lireUsageWhatsapp(manager.id, 1, new Date("2026-10-15T00:00:00Z")))[0].coutEstimeUsd).toBe(0.0123);
    } finally {
      env.whatsapp.coutMessageUtilityUsd = avant;
    }
  });
});

describe("lireUsagePlateformeWhatsapp", () => {
  const maintenant = new Date("2026-10-15T00:00:00Z");

  it("garde le plus ancien des six mois (borne comprise), et le rend dans le total de la plateforme", async () => {
    const manager = await createManager();
    await testDb.insert(whatsappUsage).values([
      { managerId: manager.id, month: "2026-05", type: "avis_echeance", sent: 4, failed: 0 },
      { managerId: manager.id, month: "2026-04", type: "avis_echeance", sent: 9, failed: 0 },
    ]);

    const vue = await lireUsagePlateformeWhatsapp(undefined, 6, maintenant);

    expect(vue.mois.map((m) => m.mois)).toEqual(["2026-10", "2026-09", "2026-08", "2026-07", "2026-06", "2026-05"]);
    expect(vue.mois[5].envoyes).toBe(4);
    // Avril est hors période : il n'entre nulle part.
    expect(vue.mois.reduce((somme, m) => somme + m.envoyes, 0)).toBe(4);
  });

  it("nomme chaque agence par son nom commercial, ou à défaut son courriel (nom vide ou fait d'espaces compris)", async () => {
    const nommee = await createManager({ email: "nommee@exemple.test" });
    const espaces = await createManager({ email: "espaces@exemple.test" });
    const sansReglages = await createManager({ email: "sans-reglages@exemple.test" });
    await testDb.insert(agencySettings).values([
      { userId: nommee.id, agencyName: "Agence Teranga" },
      { userId: espaces.id, agencyName: "   " },
    ]);
    for (const m of [nommee, espaces, sansReglages]) {
      await testDb.insert(whatsappUsage).values({ managerId: m.id, month: "2026-10", type: "avis_echeance", sent: 1, failed: 0 });
    }

    const vue = await lireUsagePlateformeWhatsapp("2026-10", 6, maintenant);

    const noms = Object.fromEntries(vue.agences.map((a) => [a.managerId, a.nom]));
    expect(noms).toEqual({ [nommee.id]: "Agence Teranga", [espaces.id]: "espaces@exemple.test", [sansReglages.id]: "sans-reglages@exemple.test" });
  });

  it("classe les agences : le plus d'envois d'abord, puis le plus d'échecs, puis l'ordre alphabétique du nom", async () => {
    const sansEchec = await createManager({ email: "a@exemple.test" });
    const beta = await createManager({ email: "b@exemple.test" });
    const alpha = await createManager({ email: "c@exemple.test" });
    const gros = await createManager({ email: "d@exemple.test" });
    await testDb.insert(agencySettings).values([
      { userId: sansEchec.id, agencyName: "Agence Aaa sans échec" },
      { userId: beta.id, agencyName: "Agence Beta" },
      { userId: alpha.id, agencyName: "Agence Alpha" },
      { userId: gros.id, agencyName: "Agence Gros" },
    ]);
    const ligne = (managerId: string, sent: number, failed: number) => ({ managerId, month: "2026-10", type: "avis_echeance", sent, failed });
    await testDb.insert(whatsappUsage).values([ligne(sansEchec.id, 2, 0), ligne(beta.id, 2, 3), ligne(alpha.id, 2, 3), ligne(gros.id, 7, 0)]);

    const vue = await lireUsagePlateformeWhatsapp("2026-10", 6, maintenant);

    // Gros (7 envois) ; puis, à 2 envois, les deux agences à 3 échecs par ordre alphabétique (Alpha avant Beta) ; puis celle sans échec,
    // bien qu'elle vienne la première par ordre alphabétique : les échecs passent avant le nom.
    expect(vue.agences.map((a) => a.nom)).toEqual(["Agence Gros", "Agence Alpha", "Agence Beta", "Agence Aaa sans échec"]);
    expect(vue.moisChoisi).toBe("2026-10");
  });

  it("par défaut, détaille le mois courant ; les agences sans envoi ce mois-là n'y figurent pas", async () => {
    const active = await createManager({ email: "active@exemple.test" });
    const dormante = await createManager({ email: "dormante@exemple.test" });
    await testDb.insert(whatsappUsage).values([
      { managerId: active.id, month: "2026-10", type: "echeance_proche", sent: 3, failed: 1 },
      { managerId: dormante.id, month: "2026-09", type: "echeance_proche", sent: 8, failed: 0 },
    ]);

    const vue = await lireUsagePlateformeWhatsapp(undefined, 6, maintenant);

    expect(vue.moisChoisi).toBe("2026-10");
    expect(vue.agences).toHaveLength(1);
    expect(vue.agences[0]).toMatchObject({ managerId: active.id, mois: "2026-10", envoyes: 3, echecs: 1 });
  });
});
