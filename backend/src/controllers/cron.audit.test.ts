import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Audit par sabotage de cron.controller.ts — 157 mutations jouées, 155 attrapées par les tests existants, 2 survivantes,
 * toutes deux tuées par ce fichier : aucune équivalente.
 *
 *  - la route des avis d'échéance appelle `runRentDueReminders(undefined, budget)` : `undefined` laisse le service prendre « maintenant » ;
 *    une autre date (ici l'époque Unix) ferait générer et envoyer les avis d'un mois révolu ;
 *  - l'étape en échec est journalisée SANS les valeurs de la requête SQL (e-mail, nom…), voir erreurSansDonnees.ts.
 */
const { avis, purge } = vi.hoisted(() => ({ avis: vi.fn(), purge: vi.fn() }));

vi.mock("../services/reminder.service", async () => {
  const actual = await vi.importActual<typeof import("../services/reminder.service")>("../services/reminder.service");
  return { ...actual, runRentDueReminders: avis };
});
vi.mock("../services/conservation.service", async () => {
  const actual = await vi.importActual<typeof import("../services/conservation.service")>("../services/conservation.service");
  return { ...actual, purgerDonneesDeLaPlateforme: purge };
});

import { app } from "../app";

const autorisation = () => ({ Authorization: `Bearer ${process.env.CRON_SECRET}` });

beforeEach(() => {
  avis.mockReset();
  purge.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("GET /api/cron/rent-due-reminders (audit)", () => {
  it("laisse le service prendre la date du jour : le premier argument est `undefined`", async () => {
    avis.mockResolvedValue({ sent: 0, echecs: 0, interrompu: false, details: [] });

    const res = await request(app).get("/api/cron/rent-due-reminders").set(autorisation());

    expect(res.status).toBe(200);
    expect(avis).toHaveBeenCalledTimes(1);
    expect(avis.mock.calls[0][0]).toBeUndefined();
  });
});

describe("GET /api/cron/daily — étape en échec (audit)", () => {
  it("journalise l'erreur SANS les valeurs de la requête SQL", async () => {
    purge.mockRejectedValue(new Error("Failed query: delete from tokens where email = $1\nparams: awa@exemple.sn"));

    const res = await request(app).get("/api/cron/daily").set(autorisation());

    expect(res.status).toBe(500);
    const appel = vi.mocked(console.error).mock.calls.find((a) => String(a[0]).includes("purge des données de la plateforme"));
    expect(appel).toBeDefined();
    const journalisee = appel![1] as Error;
    expect(journalisee).toBeInstanceOf(Error);
    expect(journalisee.message).toContain("Failed query: delete from tokens where email = $1");
    expect(journalisee.message).toContain("[valeurs masquées]");
    expect(journalisee.message).not.toContain("awa@exemple.sn");
  });
});
