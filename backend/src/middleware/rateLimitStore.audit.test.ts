import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import { rateLimitHits } from "../db/schema";
import { testDb } from "../test/setupTestDb";
import { PostgresRateLimitStore } from "./rateLimitStore";

// Audit par sabotage de rateLimitStore.ts : fenêtre (défaut, arrondi à la seconde supérieure, plancher), séparation des
// compteurs par préfixe et par clé, décrément et remise à zéro ciblés, lecture ciblée, repli en mémoire (fenêtre comprise),
// forme des résultats du pilote (tableau ou { rows }).
afterEach(() => vi.restoreAllMocks());

function magasin(prefixe: string, windowMs?: number) {
  const m = new PostgresRateLimitStore(prefixe);
  if (windowMs !== undefined) m.init({ windowMs } as never);
  return m;
}

describe("fenêtre", () => {
  it("sans init, la fenêtre par défaut est de 15 minutes", async () => {
    const avant = Date.now();
    const r = await magasin("defaut").increment("k");
    const ecart = r.resetTime!.getTime() - avant;
    expect(ecart).toBeGreaterThan(900_000 - 5_000);
    expect(ecart).toBeLessThan(900_000 + 5_000);
  });

  it("init fixe la fenêtre, arrondie à la seconde SUPÉRIEURE (1,2 s → 2 s)", async () => {
    const avant = Date.now();
    const r = await magasin("court", 1200).increment("k");
    const ecart = r.resetTime!.getTime() - avant;
    expect(ecart).toBeGreaterThan(1_500);
    expect(ecart).toBeLessThan(2_600);
  });

  it("une fenêtre de 0 ms dure tout de même une seconde au minimum : les tentatives s'additionnent", async () => {
    const m = magasin("zero", 0);
    expect((await m.increment("k")).totalHits).toBe(1);
    expect((await m.increment("k")).totalHits).toBe(2);
  });
});

describe("séparation des compteurs", () => {
  it("un préfixe et une clé qui se recollent en un même texte restent deux compteurs distincts", async () => {
    const a = magasin("a", 60_000);
    const ab = magasin("ab", 60_000);
    await a.increment("bc");
    await a.increment("bc");
    const autre = await ab.increment("c");
    expect(autre.totalHits).toBe(1);
    expect(await testDb.select().from(rateLimitHits)).toHaveLength(2);
  });

  it("decrement ne touche que la clé visée", async () => {
    const m = magasin("dec", 60_000);
    await m.increment("x");
    await m.increment("x");
    await m.increment("y");
    await m.increment("y");

    await m.decrement("x");

    expect((await m.get("x"))?.totalHits).toBe(1);
    expect((await m.get("y"))?.totalHits).toBe(2);
  });

  it("resetKey n'efface que la clé visée", async () => {
    const m = magasin("raz", 60_000);
    await m.increment("x");
    await m.increment("y");

    await m.resetKey("x");

    expect(await m.get("x")).toBeUndefined();
    expect((await m.get("y"))?.totalHits).toBe(1);
    expect(await testDb.select().from(rateLimitHits)).toHaveLength(1);
  });

  it("get lit la clé demandée : une clé inconnue reste absente même quand une autre est ouverte", async () => {
    const m = magasin("lire", 60_000);
    await m.increment("x");
    await m.increment("x");
    expect(await m.get("inconnue")).toBeUndefined();
    expect((await m.get("x"))?.totalHits).toBe(2);
    expect((await m.get("x"))?.resetTime).toBeInstanceOf(Date);
  });
});

describe("repli en mémoire", () => {
  it("le compteur de repli porte la fenêtre de l'instance : fin de fenêtre valide, pas une date illisible", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "execute").mockRejectedValue(new Error("base injoignable"));
    const m = magasin("repli", 5_000);
    const avant = Date.now();

    const r = await m.increment("k");

    const fin = r.resetTime!.getTime();
    expect(Number.isNaN(fin)).toBe(false);
    expect(fin - avant).toBeGreaterThan(4_000);
    expect(fin - avant).toBeLessThan(6_500);
  });

  it("le repli sépare aussi les clés : décrément et remise d'une clé ne touchent pas l'autre", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "execute").mockRejectedValue(new Error("base injoignable"));
    const m = magasin("repli2", 60_000);
    await m.increment("x");
    await m.increment("x");
    await m.increment("y");
    await m.decrement("x");
    expect((await m.get("x"))?.totalHits).toBe(1);
    expect((await m.get("y"))?.totalHits).toBe(1);
    await m.resetKey("x");
    expect(await m.get("x")).toBeUndefined();
    expect((await m.get("y"))?.totalHits).toBe(1);
  });
});

describe("forme du résultat du pilote", () => {
  it("accepte un tableau de lignes (postgres-js)", async () => {
    vi.spyOn(db, "execute").mockResolvedValue([{ hits: "7", reset_at: "2030-01-01T00:00:00.000Z" }] as never);
    const m = magasin("pg", 60_000);
    const inc = await m.increment("k");
    expect(inc.totalHits).toBe(7);
    expect(inc.resetTime!.toISOString()).toBe("2030-01-01T00:00:00.000Z");
    const lu = await m.get("k");
    expect(lu?.totalHits).toBe(7);
    expect(lu?.resetTime!.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("accepte { rows } (PGlite)", async () => {
    vi.spyOn(db, "execute").mockResolvedValue({ rows: [{ hits: 4, reset_at: new Date("2031-02-03T04:05:06.000Z") }] } as never);
    const m = magasin("pglite", 60_000);
    expect((await m.increment("k")).totalHits).toBe(4);
    expect((await m.get("k"))?.resetTime!.toISOString()).toBe("2031-02-03T04:05:06.000Z");
  });

  it("un résultat vide pour get : aucune fenêtre ouverte", async () => {
    vi.spyOn(db, "execute").mockResolvedValue([] as never);
    expect(await magasin("vide", 60_000).get("k")).toBeUndefined();
  });

  it("une seule ligne est stockée par clé, avec ses compteurs", async () => {
    const m = magasin("une", 60_000);
    await m.increment("k");
    await m.increment("k");
    const lignes = await testDb.select().from(rateLimitHits).where(eq(rateLimitHits.hits, 2));
    expect(lignes).toHaveLength(1);
    await testDb.execute(sql`DELETE FROM rate_limit_hits`);
  });
});
