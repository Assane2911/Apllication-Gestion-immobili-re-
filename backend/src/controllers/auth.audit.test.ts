import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { env } from "../config/env";
import { users } from "../db/schema";
import * as emailService from "../services/email.service";
import { authHeader, createManager, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de auth.controller.ts : ce que les tests de l'authentification ne vérifiaient pas.
 * Les bornes exactes de l'adresse e-mail (254 caractères) sur les cinq routes publiques, la mise en minuscules, le texte du refus de
 * connexion, la connexion Google non configurée, et le choix du pays qui ne s'écrase jamais, même quand deux demandes se croisent.
 */
beforeEach(() => {
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false, messageId: "m1" } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const email254 = `${"a".repeat(242)}@example.com`;
const email255 = `${"a".repeat(243)}@example.com`;
const post = (url: string, corps: Record<string, unknown>) => request(app).post(url).send(corps);

describe("adresse e-mail : 254 caractères au plus, sur chaque route publique", () => {
  it("l'inscription accepte 254 caractères et refuse 255", async () => {
    const ok = await post("/api/auth/register", { country: "SN", email: email254, password: "Password123!" });
    const trop = await post("/api/auth/register", { country: "SN", email: email255, password: "Password123!" });

    expect(ok.status).toBe(201);
    expect(trop.status).toBe(400);
  });

  it("la connexion, le renvoi de confirmation et le mot de passe oublié acceptent 254 caractères et refusent 255", async () => {
    const cas = [
      ["/api/auth/login", 401],
      ["/api/auth/resend-verification", 200],
      ["/api/auth/forgot-password", 200],
    ] as const;

    for (const [route, statutAttendu] of cas) {
      const ok = await post(route, { email: email254, password: "Password123!" });
      const trop = await post(route, { email: email255, password: "Password123!" });
      expect(ok.status, `${route} à 254`).toBe(statutAttendu);
      expect(trop.status, `${route} à 255`).toBe(400);
    }
  });
});

describe("adresse e-mail : toujours lue en minuscules", () => {
  it("l'inscription enregistre l'adresse en minuscules", async () => {
    await post("/api/auth/register", { country: "SN", email: "Mixed.Case@Example.COM", password: "Password123!" });

    const [u] = await testDb.select().from(users).where(eq(users.email, "mixed.case@example.com"));
    expect(u).toBeDefined();
  });

  it("la connexion retrouve le compte quelle que soit la casse saisie", async () => {
    await createManager({ email: "casse@test.local" });

    const res = await post("/api/auth/login", { email: "CASSE@Test.Local", password: "Password123!" });

    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));
  });

  it("le renvoi de confirmation et le mot de passe oublié retrouvent le compte quelle que soit la casse saisie", async () => {
    const aConfirmer = await createManager({ email: "renvoi@test.local", emailVerifiedAt: null });
    const oublieux = await createManager({ email: "oubli@test.local" });

    await post("/api/auth/resend-verification", { email: "RENVOI@Test.Local" });
    await post("/api/auth/forgot-password", { email: "OUBLI@Test.Local" });

    const [a] = await testDb.select().from(users).where(eq(users.id, aConfirmer.id));
    const [b] = await testDb.select().from(users).where(eq(users.id, oublieux.id));
    expect(a.emailVerificationTokenHash).not.toBeNull();
    expect(b.resetPasswordTokenHash).not.toBeNull();
  });
});

describe("refus de connexion et connexion Google", () => {
  it("un mot de passe faux est refusé avec le texte « Email ou mot de passe incorrect »", async () => {
    await createManager({ email: "refus@test.local" });

    const res = await post("/api/auth/login", { email: "refus@test.local", password: "Mauvais123!" });

    expect([res.status, res.body.code, res.body.error]).toEqual([401, "INVALID_CREDENTIALS", "Email ou mot de passe incorrect"]);
  });

  it("la connexion Google d'un serveur non configuré répond 503 GOOGLE_NOT_CONFIGURED", async () => {
    const avant = env.googleClientId;
    env.googleClientId = "";

    const res = await post("/api/auth/google", { credential: "jeton" });
    env.googleClientId = avant;

    expect([res.status, res.body.code]).toEqual([503, "GOOGLE_NOT_CONFIGURED"]);
  });
});

const MISE_A_JOUR_REELLE = testDb.update.bind(testDb);
/** Fait arriver un changement dans la base JUSTE avant la première écriture : une autre demande est passée avant. */
function avantEcriture(action: () => Promise<unknown>) {
  const reel = MISE_A_JOUR_REELLE;
  let fait = false;
  vi.spyOn(testDb, "update").mockImplementation((table: unknown) => {
    const constructeur = reel(table as never);
    if (fait) return constructeur;
    fait = true;
    return {
      set: (valeurs: unknown) => {
        const etape = constructeur.set(valeurs as never);
        return {
          where: (condition: unknown) => {
            const ecriture = etape.where(condition as never);
            return { returning: (...args: unknown[]) => ({ then: (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => action().then(() => (ecriture as never as { returning: (...a: unknown[]) => Promise<unknown> }).returning(...args)).then(ok, ko) }) };
          },
        };
      },
    } as never;
  });
}

describe("choix du pays de l'agence", () => {
  it("un pays choisi entre-temps par une autre demande n'est pas écrasé : 409 COUNTRY_ALREADY_SET", async () => {
    const manager = await createManager({ country: null, currency: "EUR" });
    avantEcriture(() => testDb.update(users).set({ country: "FR", currency: "EUR" }).where(eq(users.id, manager.id)));

    const res = await request(app).post("/api/auth/country").set(authHeader(tokenFor(manager))).send({ country: "SN" });

    expect([res.status, res.body.code]).toEqual([409, "COUNTRY_ALREADY_SET"]);
    const [u] = await testDb.select().from(users).where(eq(users.id, manager.id));
    expect([u.country, u.currency]).toEqual(["FR", "EUR"]);
  });
});
