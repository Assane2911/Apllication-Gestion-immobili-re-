import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { adminAuditLogs, agencySettings, users } from "../db/schema";
import { authHeader, createAdmin, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { MAX_LIGNES_EXPORT } from "./adminExport.controller";

/**
 * Audit par sabotage de adminExport.controller.ts (les exports CSV de l'administration : la liste des gestionnaires et le journal
 * d'audit, avec leurs filtres, leur plafond et leur propre trace dans le journal).
 * 80 mutations du contrôleur ont été jouées contre admin.exports.test.ts et equipeAdministration.durcissement.test.ts : 29
 * survivaient. Ce fichier en tue 25 ; les 4 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - l'en-tête `Cache-Control: no-store` posé par l'export : le middleware `pasDeCache` le pose déjà sur toute l'API ;
 *  - la valeur vide de `jour()` : la fonction n'est appelée qu'avec la date du jour (le nom du fichier), jamais avec une date absente ;
 *  - les replis « formule inconnue » et « statut inconnu » : la formule ne prend que trois valeurs (Starter, Pro, Agence & Multi-Comptes)
 *    et le statut d'abonnement que quatre (essai, actif, résilié, expiré), toutes nommées ; un compte suspendu garde son statut
 *    d'abonnement (la colonne « Suspendu » le dit à part).
 *
 * Ce que le fichier existant ne voyait pas : le plafond des gestionnaires (le journal avait le sien), les dates absentes, l'agence
 * absente, l'ordre des deux dates d'abonnement, la combinaison des filtres du
 * journal, le départage des ex æquo, et le texte exact de la trace que l'export laisse dans le journal.
 */

const BOM = "﻿";

const telecharger = (chemin: string, token: string) =>
  request(app)
    .get(chemin)
    .set(authHeader(token))
    .buffer(true)
    .parse((res, cb) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (data += c));
      res.on("end", () => cb(null, data));
    });

const lignesDe = (res: { body: unknown }) => String(res.body).replace(BOM, "").split("\n");
const instant = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

async function admin() {
  const a = await createAdmin();
  return { a, jeton: tokenFor(a) };
}

const traces = async (action: string) =>
  (await testDb.select().from(adminAuditLogs)).filter((t: { action: string }) => t.action === action);

describe("paramètres invalides", () => {
  it("répondent 400 avec leur code et leur message, aux deux exports", async () => {
    const { jeton } = await admin();

    for (const chemin of ["/api/admin/exports/managers.csv?plan=AUTRE", "/api/admin/exports/audit-logs.csv?action=inconnue"]) {
      const res = await telecharger(chemin, jeton);
      expect(res.status).toBe(400);
      expect(JSON.parse(String(res.body))).toEqual({ error: "Paramètres de recherche invalides", code: "SEARCH_PARAMS_INVALID" });
    }
  });
});

describe("export des gestionnaires — les cellules", () => {
  it("laisse vides l'agence et les dates absentes, marque un compte suspendu, et garde chaque date à sa colonne", async () => {
    const { jeton } = await admin();
    const finEssai = new Date("2026-11-03T09:15:20.000Z");
    const finAbonnement = new Date("2027-02-14T18:45:59.000Z");
    const complet = await createManager({ email: "complet@exemple.test", subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", trialEndsAt: finEssai, subscriptionEndsAt: finAbonnement });
    await testDb.insert(agencySettings).values({ userId: complet.id, agencyName: "Agence Complète" });
    await createManager({ email: "vide@exemple.test", subscriptionStatus: "ACTIVE", trialEndsAt: null, subscriptionEndsAt: null });
    await createManager({ email: "suspendu@exemple.test", suspendedAt: new Date("2026-10-01T00:00:00Z"), suspensionReason: "Impayé" });

    const lignes = lignesDe(await telecharger("/api/admin/exports/managers.csv", jeton)).slice(1);
    const parEmail = (email: string) => lignes.find((l) => l.startsWith(`"${email}"`))!.split(";");

    const c = parEmail("complet@exemple.test");
    expect(c.slice(1, 6)).toEqual(['"Agence Complète"', "Agence & Multi-Comptes", "Actif", "Non", instant(finEssai)]);
    expect(c[6]).toBe(instant(finAbonnement));

    const v = parEmail("vide@exemple.test");
    // Sans réglages d'agence : une cellule vide, pas le mot « null ».
    expect(v[1]).toBe('""');
    // Sans date d'essai ni d'abonnement : des cellules vides, pas le premier janvier 1970.
    expect(v[5]).toBe("");
    expect(v[6]).toBe("");

    // Un compte suspendu garde son statut d'abonnement : c'est la colonne « Suspendu » qui le dit.
    const s = parEmail("suspendu@exemple.test");
    expect(s[3]).toBe("Essai");
    expect(s[4]).toBe("Oui");
  });
});

describe("export des gestionnaires — le plafond", () => {
  it(`ne garde que les ${MAX_LIGNES_EXPORT} plus récents quand il y en a un de plus, et le journal compte ce qui est exporté`, async () => {
    const { jeton } = await admin();
    const total = MAX_LIGNES_EXPORT + 1;
    const base = new Date("2026-01-01T00:00:00Z").getTime();
    for (let debut = 0; debut < total; debut += 1000) {
      const n = Math.min(1000, total - debut);
      await testDb.insert(users).values(
        Array.from({ length: n }, (_, k) => {
          const i = debut + k;
          return {
            id: `gest-${String(i).padStart(5, "0")}`,
            email: `gest-${String(i).padStart(5, "0")}@exemple.test`,
            passwordHash: "x",
            role: "MANAGER" as const,
            subscriptionStatus: "ACTIVE" as const,
            subscriptionPlan: "STARTER" as const,
            emailVerifiedAt: new Date(base),
            createdAt: new Date(base + i * 1000),
          };
        })
      );
    }

    const res = await telecharger("/api/admin/exports/managers.csv", jeton);

    const lignes = lignesDe(res);
    expect(lignes).toHaveLength(MAX_LIGNES_EXPORT + 1);
    const corps = String(res.body);
    expect(corps).toContain(`gest-${String(total - 1).padStart(5, "0")}@exemple.test`);
    expect(corps).not.toContain("gest-00000@exemple.test");
    const [trace] = await traces("export.managers");
    expect(trace.details).toBe(`Export CSV de ${MAX_LIGNES_EXPORT} gestionnaire(s)`);
  }, 120_000);
});

describe("export des gestionnaires — la trace dans le journal", () => {
  it("note les filtres appliqués, séparés par des virgules, sans leur valeur de recherche", async () => {
    const { a, jeton } = await admin();
    const m = await createManager({ email: "cible@exemple.test", subscriptionPlan: "PRO", subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date(Date.now() + 10 * 86_400_000) });
    await createManager({ email: "autre@exemple.test", subscriptionPlan: "STARTER" });

    await telecharger(`/api/admin/exports/managers.csv?plan=PRO&status=ACTIVE&search=${encodeURIComponent(m.email)}`, jeton);

    const [trace] = await traces("export.managers");
    expect(trace.adminId).toBe(a.id);
    expect(trace.details).toBe("Export CSV de 1 gestionnaire(s) (filtres : formule PRO, statut ACTIVE, recherche)");
  });

  it("n'ajoute aucun filtre à la trace d'un export sans filtre, et compte les gestionnaires exportés", async () => {
    const { jeton } = await admin();
    await createManager();
    await createManager();

    await telecharger("/api/admin/exports/managers.csv", jeton);

    const [trace] = await traces("export.managers");
    expect(trace.details).toBe("Export CSV de 2 gestionnaire(s)");
  });

  it("note un filtre de statut seul", async () => {
    const { jeton } = await admin();
    await createManager({ suspendedAt: new Date(), suspensionReason: "Impayé" });

    await telecharger("/api/admin/exports/managers.csv?status=SUSPENDED", jeton);

    const [trace] = await traces("export.managers");
    expect(trace.details).toBe("Export CSV de 1 gestionnaire(s) (filtres : statut SUSPENDED)");
  });
});

describe("export du journal d'audit", () => {
  async function ecrire(valeurs: Array<Partial<typeof adminAuditLogs.$inferInsert>>) {
    await testDb.insert(adminAuditLogs).values(
      valeurs.map((v, i) => ({
        adminEmail: "admin@test.local",
        action: "manager.suspend",
        createdAt: new Date(Date.UTC(2026, 9, 1, 10, 0, i)),
        ...v,
      }))
    );
  }

  it("filtre par gestionnaire visé, et combine les deux filtres (action ET gestionnaire)", async () => {
    const { jeton } = await admin();
    const a = await createManager({ email: "a@exemple.test" });
    const b = await createManager({ email: "b@exemple.test" });
    await ecrire([
      { action: "manager.suspend", targetUserId: a.id, targetLabel: "a-suspendu" },
      { action: "manager.suspend", targetUserId: b.id, targetLabel: "b-suspendu" },
      { action: "listing.hide", targetUserId: a.id, targetLabel: "a-masque" },
    ]);

    const parGestionnaire = String((await telecharger(`/api/admin/exports/audit-logs.csv?targetUserId=${a.id}`, jeton)).body);
    expect(parGestionnaire).toContain("a-suspendu");
    expect(parGestionnaire).toContain("a-masque");
    expect(parGestionnaire).not.toContain("b-suspendu");

    const combine = String((await telecharger(`/api/admin/exports/audit-logs.csv?action=manager.suspend&targetUserId=${a.id}`, jeton)).body);
    expect(combine).toContain("a-suspendu");
    expect(combine).not.toContain("b-suspendu");
    expect(combine).not.toContain("a-masque");
  });

  it("départage les entrées de même date par l'identifiant, la plus grande d'abord", async () => {
    const { jeton } = await admin();
    const meme = new Date("2026-10-05T08:00:00Z");
    await ecrire([
      { id: "log-a", createdAt: meme, details: "première" },
      { id: "log-c", createdAt: meme, details: "troisième" },
      { id: "log-b", createdAt: meme, details: "deuxième" },
    ]);

    const lignes = lignesDe(await telecharger("/api/admin/exports/audit-logs.csv", jeton));

    expect(lignes.slice(1).map((l) => l.split(";").pop())).toEqual(['"troisième"', '"deuxième"', '"première"']);
  });

  it("laisse vides le gestionnaire visé et le détail absents, sans écrire « null »", async () => {
    const { jeton } = await admin();
    await ecrire([{ targetLabel: null, details: null }]);

    const lignes = lignesDe(await telecharger("/api/admin/exports/audit-logs.csv", jeton));

    expect(lignes[1]).toBe('2026-10-01 10:00:00;"admin@test.local";"Compte suspendu";"";""');
  });

  it("trace l'export avec le nombre d'entrées exportées, et le filtre d'action quand il y en a un", async () => {
    const { jeton } = await admin();
    await ecrire([{ action: "listing.hide" }, { action: "manager.suspend" }, { action: "manager.suspend" }]);

    await telecharger("/api/admin/exports/audit-logs.csv", jeton);
    await telecharger("/api/admin/exports/audit-logs.csv?action=listing.hide", jeton);

    const entrees = await testDb.select().from(adminAuditLogs).where(eq(adminAuditLogs.action, "export.audit"));
    const details = entrees.map((e: { details: string }) => e.details).sort();
    expect(details).toEqual(["Export CSV de 1 entrée(s) du journal (action : listing.hide)", "Export CSV de 3 entrée(s) du journal"]);
  });
});
