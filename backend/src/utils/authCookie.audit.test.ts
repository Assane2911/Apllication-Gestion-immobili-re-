import type { Response } from "express";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { AUTH_COOKIE_NAME, CSRF_HEADER_NAME, clearAuthCookie, setAuthCookie } from "./authCookie";

// Audit par sabotage de authCookie.ts : noms, options du cookie selon l'environnement (production ou Vercel : Secure et
// SameSite=None ; local : Lax), durée de vie calée sur l'expiration du jeton, effacement avec les mêmes options.
type Appel = { nom: string; valeur?: string; options: Record<string, unknown> };

function faussReponse() {
  const posés: Appel[] = [];
  const effacés: Appel[] = [];
  const res = {
    cookie: (nom: string, valeur: string, options: Record<string, unknown>) => void posés.push({ nom, valeur, options }),
    clearCookie: (nom: string, options: Record<string, unknown>) => void effacés.push({ nom, options }),
  } as unknown as Response;
  return { res, posés, effacés };
}

describe("authCookie", () => {
  const nodeEnvAvant = env.nodeEnv;
  const vercelAvant = process.env.VERCEL;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"));
    (env as { nodeEnv: string }).nodeEnv = "development";
    delete process.env.VERCEL;
  });
  afterEach(() => {
    vi.useRealTimers();
    (env as { nodeEnv: string }).nodeEnv = nodeEnvAvant;
    if (vercelAvant === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = vercelAvant;
  });

  it("les noms du cookie et de l'en-tête anti-CSRF", () => {
    expect(AUTH_COOKIE_NAME).toBe("token");
    expect(CSRF_HEADER_NAME).toBe("x-requested-with");
  });

  it("en local : httpOnly, Lax, non Secure, chemin racine, durée de vie du jeton à la milliseconde", () => {
    const { res, posés } = faussReponse();
    const token = jwt.sign({ a: 1, exp: Math.floor(Date.now() / 1000) + 1800 }, "secret");
    setAuthCookie(res, token);
    expect(posés).toHaveLength(1);
    expect(posés[0].nom).toBe("token");
    expect(posés[0].valeur).toBe(token);
    expect(posés[0].options).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 1_800_000 });
  });

  it("en production : Secure et SameSite=None", () => {
    (env as { nodeEnv: string }).nodeEnv = "production";
    const { res, posés } = faussReponse();
    setAuthCookie(res, jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60 }, "secret"));
    expect(posés[0].options).toMatchObject({ httpOnly: true, secure: true, sameSite: "none", path: "/", maxAge: 60_000 });
  });

  it("sur Vercel, même sans NODE_ENV de production : Secure et SameSite=None", () => {
    process.env.VERCEL = "1";
    const { res, posés } = faussReponse();
    setAuthCookie(res, jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60 }, "secret"));
    expect(posés[0].options).toMatchObject({ secure: true, sameSite: "none" });
  });

  it("une autre valeur de VERCEL n'est pas Vercel", () => {
    process.env.VERCEL = "0";
    const { res, posés } = faussReponse();
    setAuthCookie(res, jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60 }, "secret"));
    expect(posés[0].options).toMatchObject({ secure: false, sameSite: "lax" });
  });

  it("un jeton sans expiration, ou illisible, donne un cookie de session sans maxAge", () => {
    for (const token of [jwt.sign({ a: 1 }, "secret"), "pas-un-jeton"]) {
      const { res, posés } = faussReponse();
      setAuthCookie(res, token);
      expect(Object.keys(posés[0].options).sort(), token).toEqual(["httpOnly", "path", "sameSite", "secure"]);
    }
  });

  it("un jeton déjà expiré donne un maxAge négatif (le navigateur supprime le cookie)", () => {
    const { res, posés } = faussReponse();
    setAuthCookie(res, jwt.sign({ exp: Math.floor(Date.now() / 1000) - 10 }, "secret"));
    expect(posés[0].options.maxAge).toBe(-10_000);
  });

  it("clearAuthCookie efface le cookie avec les mêmes options, sans durée de vie", () => {
    const { res, effacés } = faussReponse();
    clearAuthCookie(res);
    expect(effacés).toEqual([{ nom: "token", options: { httpOnly: true, secure: false, sameSite: "lax", path: "/" } }]);

    (env as { nodeEnv: string }).nodeEnv = "production";
    const prod = faussReponse();
    clearAuthCookie(prod.res);
    expect(prod.effacés[0].options).toEqual({ httpOnly: true, secure: true, sameSite: "none", path: "/" });
  });
});
