import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { DUREE_INACTIVITE_ADMIN_MS, DUREE_INACTIVITE_MS, DUREE_SESSION_MAX_MS, dureeInactiviteMs, signerJetonWeb, type ClaimsSession, type RoleSession } from "./session";

// Audit par sabotage de session.ts : durées exactes, contenu du jeton web (début de session, émission, expiration),
// plafond de 12 h et refus au-delà, valeurs par défaut des dates.
const claims: ClaimsSession = { userId: "u1", role: "MANAGER", tenantId: null, ownerId: null, tokenVersion: 3, collaboratorId: "c1" };
const decode = (t: string) => jwt.decode(t) as Record<string, unknown>;

describe("durées", () => {
  it("valeurs exactes en millisecondes", () => {
    expect(DUREE_INACTIVITE_ADMIN_MS).toBe(900_000);
    expect(DUREE_INACTIVITE_MS).toBe(1_800_000);
    expect(DUREE_SESSION_MAX_MS).toBe(43_200_000);
  });

  it("15 minutes pour l'administrateur, 30 pour tout autre rôle", () => {
    expect(dureeInactiviteMs("ADMIN")).toBe(900_000);
    for (const role of ["MANAGER", "TENANT", "OWNER"] as RoleSession[]) expect(dureeInactiviteMs(role), role).toBe(1_800_000);
  });
});

describe("signerJetonWeb", () => {
  const debut = new Date("2026-06-15T08:00:00.000Z");

  it("signe un jeton qui porte les droits, le début de session, l'émission et l'expiration (en secondes)", () => {
    const maintenant = new Date("2026-06-15T09:00:00.500Z");
    const r = signerJetonWeb(claims, debut, maintenant)!;
    expect(r.expireLe.toISOString()).toBe("2026-06-15T09:30:00.500Z");
    const v = jwt.verify(r.token, env.jwtSecret, { ignoreExpiration: true }) as Record<string, unknown>;
    expect(v).toMatchObject({ userId: "u1", role: "MANAGER", tokenVersion: 3, collaboratorId: "c1" });
    expect(v.sst).toBe(Math.floor(debut.getTime() / 1000));
    expect(v.iat).toBe(Math.floor(maintenant.getTime() / 1000));
    expect(v.exp).toBe(Math.floor(r.expireLe.getTime() / 1000));
  });

  it("un administrateur expire après 15 minutes", () => {
    const maintenant = new Date("2026-06-15T09:00:00Z");
    const r = signerJetonWeb({ ...claims, role: "ADMIN" }, debut, maintenant)!;
    expect(r.expireLe.getTime() - maintenant.getTime()).toBe(900_000);
    expect(decode(r.token).role).toBe("ADMIN");
  });

  it("ne dépasse jamais 12 h depuis le début de session : l'expiration est ramenée à cette limite", () => {
    const maintenant = new Date("2026-06-15T19:50:00Z"); // 11 h 50 après le début
    const r = signerJetonWeb(claims, debut, maintenant)!;
    expect(r.expireLe.toISOString()).toBe("2026-06-15T20:00:00.000Z");
    expect(decode(r.token).exp).toBe(Math.floor(new Date("2026-06-15T20:00:00Z").getTime() / 1000));
  });

  it("renvoie null quand les 12 h sont écoulées ou tout juste atteintes, et un jeton une milliseconde avant", () => {
    expect(signerJetonWeb(claims, debut, new Date("2026-06-15T20:00:00.000Z"))).toBeNull();
    expect(signerJetonWeb(claims, debut, new Date("2026-06-15T21:00:00Z"))).toBeNull();
    const juste = signerJetonWeb(claims, debut, new Date("2026-06-15T19:59:59.999Z"));
    expect(juste).not.toBeNull();
    expect(juste!.expireLe.toISOString()).toBe("2026-06-15T20:00:00.000Z");
  });

  describe("dates par défaut", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-06-15T10:00:00Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("sans date, la session commence maintenant : 30 minutes de validité", () => {
      const r = signerJetonWeb(claims)!;
      expect(r.expireLe.toISOString()).toBe("2026-06-15T10:30:00.000Z");
      expect(decode(r.token).sst).toBe(Math.floor(new Date("2026-06-15T10:00:00Z").getTime() / 1000));
    });

    it("sans « maintenant », l'heure courante : un début de session ancien est prolongé jusqu'à sa limite", () => {
      const r = signerJetonWeb(claims, new Date("2026-06-14T22:20:00Z"))!; // 11 h 40 plus tôt, limite à 10 h 20
      expect(r.expireLe.toISOString()).toBe("2026-06-15T10:20:00.000Z");
    });
  });
});
