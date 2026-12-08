import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { adminAuditLogs, platformSettings } from "../db/schema";
import * as annonce from "../services/maintenanceAnnonce.service";
import { invaliderCacheMaintenance } from "../services/maintenance.service";
import { authHeader, createAdmin, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

// Audit par sabotage de maintenance.controller.ts : dates exactes de l'état public, bornes de la fenêtre (égalités), messages
// et codes des refus, message vide, données transmises à l'annonce et bilan dans le journal, effacement complet à l'annulation.
// Horloge figée : 4 novembre 2026, 10 h 00 UTC.
const HEURE = 3_600_000;
const MAINTENANT = new Date("2026-11-04T10:00:00.000Z");
const iso = (decalageMs: number) => new Date(MAINTENANT.getTime() + decalageMs).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MAINTENANT);
  invaliderCacheMaintenance();
});
afterEach(() => {
  invaliderCacheMaintenance();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function admin() {
  const a = await createAdmin();
  return authHeader(tokenFor(a));
}
const programmer = (entete: Record<string, string>, corps: object) => request(app).put("/api/admin/maintenance").set(entete).send(corps);
const ligne = async () => (await testDb.select().from(platformSettings).where(eq(platformSettings.id, "platform")))[0];

describe("état public", () => {
  it("expose le début et la fin chacun à sa place, le message et l'indicateur « en cours »", async () => {
    const entete = await admin();
    await programmer(entete, { debut: iso(HEURE), fin: iso(3 * HEURE), message: "Mise à niveau" });
    const avenir = (await request(app).get("/api/maintenance")).body.maintenance;
    expect(avenir).toEqual({ debut: iso(HEURE), fin: iso(3 * HEURE), message: "Mise à niveau", enCours: false });

    await programmer(entete, { debut: iso(-HEURE), fin: iso(HEURE) });
    const encours = (await request(app).get("/api/maintenance")).body.maintenance;
    expect(encours).toEqual({ debut: iso(-HEURE), fin: iso(HEURE), message: null, enCours: true });
  });
});

describe("bornes de la fenêtre", () => {
  it("une fin égale au début est refusée, avec son message et son code", async () => {
    const entete = await admin();
    const res = await programmer(entete, { debut: iso(HEURE), fin: iso(HEURE) });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "La fin de la maintenance doit être postérieure à son début.", code: "MAINTENANCE_WINDOW_INVALID" });
  });

  it("une fin égale à l'instant présent est refusée, avec son message et son code", async () => {
    const entete = await admin();
    const res = await programmer(entete, { debut: iso(-HEURE), fin: iso(0) });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "La fin de la maintenance doit être dans le futur.", code: "MAINTENANCE_WINDOW_INVALID" });
    const ok = await programmer(entete, { debut: iso(-HEURE), fin: iso(1) });
    expect(ok.status).toBe(200);
  });

  it("24 heures pile sont acceptées, une milliseconde de plus est refusée avec son message et son code", async () => {
    const entete = await admin();
    expect((await programmer(entete, { debut: iso(HEURE), fin: iso(25 * HEURE) })).status).toBe(200);
    const trop = await programmer(entete, { debut: iso(HEURE), fin: iso(25 * HEURE + 1) });
    expect(trop.status).toBe(400);
    expect(trop.body).toMatchObject({ error: "Une maintenance ne peut pas durer plus de 24 heures.", code: "MAINTENANCE_TOO_LONG" });
  });

  it("annoncer par e-mail une maintenance qui commence à l'instant même est refusé ; une milliseconde plus tard, accepté", async () => {
    const entete = await admin();
    vi.spyOn(annonce, "annoncerMaintenanceAuxGestionnaires").mockResolvedValue({ destinataires: 0, envoyes: 0, echecs: 0 } as never);
    const tard = await programmer(entete, { debut: iso(0), fin: iso(HEURE), notifier: true });
    expect(tard.status).toBe(400);
    expect(tard.body).toMatchObject({
      error: "L'annonce par e-mail n'est possible que pour une maintenance qui n'a pas encore commencé.",
      code: "MAINTENANCE_NOTIFY_TOO_LATE",
    });
    expect((await programmer(entete, { debut: iso(1), fin: iso(HEURE), notifier: true })).status).toBe(200);
  });

  it("sans annonce demandée, une maintenance qui a déjà commencé est acceptée", async () => {
    const entete = await admin();
    expect((await programmer(entete, { debut: iso(-HEURE), fin: iso(HEURE), notifier: false })).status).toBe(200);
    expect((await programmer(entete, { debut: iso(-HEURE), fin: iso(HEURE) })).status).toBe(200);
  });
});

describe("message", () => {
  it("500 caractères sont acceptés, même entourés d'espaces ; un message d'espaces seuls devient « aucun message »", async () => {
    const entete = await admin();
    const plein = await programmer(entete, { debut: iso(HEURE), fin: iso(2 * HEURE), message: `  ${"m".repeat(500)}  ` });
    expect(plein.status).toBe(200);
    expect(plein.body.maintenance.message).toBe("m".repeat(500));

    const vide = await programmer(entete, { debut: iso(HEURE), fin: iso(2 * HEURE), message: "    " });
    expect(vide.status).toBe(200);
    expect(vide.body.maintenance.message).toBeNull();
    expect((await ligne()).maintenanceMessage).toBeNull();
  });
});

describe("annonce par e-mail", () => {
  it("transmet le vrai début, la vraie fin et le message, renvoie le bilan et l'écrit dans le journal", async () => {
    const entete = await admin();
    const espion = vi.spyOn(annonce, "annoncerMaintenanceAuxGestionnaires").mockResolvedValue({ destinataires: 3, envoyes: 2, echecs: 1 } as never);

    const res = await programmer(entete, { debut: iso(HEURE + 57 * 60_000), fin: iso(2 * HEURE + 57 * 60_000), message: "Sauvegarde", notifier: true });

    expect(res.status).toBe(200);
    expect(espion).toHaveBeenCalledTimes(1);
    const [arg] = espion.mock.calls[0];
    expect(arg.debut.toISOString()).toBe(iso(HEURE + 57 * 60_000));
    expect(arg.fin.toISOString()).toBe(iso(2 * HEURE + 57 * 60_000));
    expect(arg.message).toBe("Sauvegarde");
    expect(res.body.annonce).toEqual({ destinataires: 3, envoyes: 2, echecs: 1 });
    const [entree] = await testDb.select().from(adminAuditLogs);
    expect(entree.details).toBe(
      "Maintenance programmée du 4 novembre 2026 à 11:57 UTC au 4 novembre 2026 à 12:57 UTC (message joint) ; annonce par e-mail : 2 envoyé(s) sur 3, 1 échec(s)"
    );
  });

  it("sans message ni annonce : ni « message joint », ni bilan, et aucune annonce n'est envoyée", async () => {
    const entete = await admin();
    const espion = vi.spyOn(annonce, "annoncerMaintenanceAuxGestionnaires");
    const res = await programmer(entete, { debut: iso(HEURE + 57 * 60_000), fin: iso(2 * HEURE + 57 * 60_000) });
    expect(res.body.annonce).toBeNull();
    expect(espion).not.toHaveBeenCalled();
    const [entree] = await testDb.select().from(adminAuditLogs);
    expect(entree.details).toBe("Maintenance programmée du 4 novembre 2026 à 11:57 UTC au 4 novembre 2026 à 12:57 UTC");
  });
});

describe("annulation", () => {
  it("efface le début, la fin et le message, et le journal dit « terminée avant l'heure » pour une maintenance en cours", async () => {
    const entete = await admin();
    await programmer(entete, { debut: iso(-HEURE), fin: iso(HEURE), message: "En cours" });
    await testDb.delete(adminAuditLogs);

    const res = await request(app).delete("/api/admin/maintenance").set(entete);

    expect(res.body).toEqual({ maintenance: null });
    const l = await ligne();
    expect(l.maintenanceStart).toBeNull();
    expect(l.maintenanceEnd).toBeNull();
    expect(l.maintenanceMessage).toBeNull();
    const [entree] = await testDb.select().from(adminAuditLogs);
    expect(entree).toMatchObject({ action: "platform.maintenance.end", details: "Maintenance terminée avant l'heure prévue" });
  });

  it("le journal dit « annulée » pour une maintenance à venir, et les trois colonnes sont effacées", async () => {
    const entete = await admin();
    await programmer(entete, { debut: iso(HEURE), fin: iso(2 * HEURE), message: "À venir" });
    await testDb.delete(adminAuditLogs);

    await request(app).delete("/api/admin/maintenance").set(entete);

    const l = await ligne();
    expect([l.maintenanceStart, l.maintenanceEnd, l.maintenanceMessage]).toEqual([null, null, null]);
    const [entree] = await testDb.select().from(adminAuditLogs);
    expect(entree).toMatchObject({ action: "platform.maintenance.cancel", details: "Maintenance programmée annulée" });
  });
});
