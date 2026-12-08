import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANNEE_BAIL_MAX, ANNEE_BAIL_MIN, dateDeBailPlausible, dateSaisieSchema, debutDeLaJournee, finDeLaJournee, jourDecale, joursEntre } from "./dates";

// Audit par sabotage de dates.ts : arithmétique de calendrier (minuit, fin de journée, décalage, jours entre deux dates,
// changement d'heure) et plage des années plausibles d'une date saisie.
describe("arithmétique de calendrier", () => {
  const midi = new Date(2026, 5, 15, 14, 30, 45, 123);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 20, 10, 11, 12));
  });
  afterEach(() => vi.useRealTimers());

  it("debutDeLaJournee : minuit pile du même jour, ou d'aujourd'hui sans argument", () => {
    expect(debutDeLaJournee(midi).getTime()).toBe(new Date(2026, 5, 15, 0, 0, 0, 0).getTime());
    expect(debutDeLaJournee().getTime()).toBe(new Date(2026, 8, 20, 0, 0, 0, 0).getTime());
  });

  it("finDeLaJournee : 23:59:59.999 du même jour, ou d'aujourd'hui sans argument", () => {
    expect(finDeLaJournee(midi).getTime()).toBe(new Date(2026, 5, 15, 23, 59, 59, 999).getTime());
    expect(finDeLaJournee().getTime()).toBe(new Date(2026, 8, 20, 23, 59, 59, 999).getTime());
  });

  it("jourDecale : décale à minuit, dans les deux sens, par-dessus un changement de mois ou d'année", () => {
    expect(jourDecale(3, midi).getTime()).toBe(new Date(2026, 5, 18).getTime());
    expect(jourDecale(-3, midi).getTime()).toBe(new Date(2026, 5, 12).getTime());
    expect(jourDecale(0, midi).getTime()).toBe(new Date(2026, 5, 15).getTime());
    expect(jourDecale(1, new Date(2026, 0, 31, 9)).getTime()).toBe(new Date(2026, 1, 1).getTime());
    expect(jourDecale(-1, new Date(2026, 0, 1, 9)).getTime()).toBe(new Date(2025, 11, 31).getTime());
    expect(jourDecale(10).getTime()).toBe(new Date(2026, 8, 30).getTime());
  });

  it("joursEntre : positif vers l'avenir, négatif vers le passé, nul le même jour quelle que soit l'heure", () => {
    expect(joursEntre(new Date(2026, 5, 15, 23, 59), new Date(2026, 5, 15, 0, 1))).toBe(0);
    expect(joursEntre(new Date(2026, 5, 15), new Date(2026, 5, 16))).toBe(1);
    expect(joursEntre(new Date(2026, 5, 16), new Date(2026, 5, 15))).toBe(-1);
    expect(joursEntre(new Date(2026, 0, 1), new Date(2026, 11, 31))).toBe(364);
    expect(joursEntre(new Date(2026, 5, 15, 23, 59), new Date(2026, 5, 16, 0, 1))).toBe(1); // 2 minutes, mais un jour de calendrier
    expect(joursEntre(new Date(2026, 5, 15, 0, 1), new Date(2026, 5, 16, 23, 59))).toBe(1);
  });

  it("joursEntre : un changement d'heure ne décale pas le compte (fuseau de Paris)", () => {
    const avant = process.env.TZ;
    process.env.TZ = "Europe/Paris";
    try {
      // 29 mars 2026 : 23 heures seulement ; 25 octobre 2026 : 25 heures.
      expect(joursEntre(new Date(2026, 2, 28, 12), new Date(2026, 2, 30, 12))).toBe(2);
      expect(joursEntre(new Date(2026, 2, 29, 0, 30), new Date(2026, 2, 30, 0, 30))).toBe(1);
      expect(joursEntre(new Date(2026, 9, 24, 12), new Date(2026, 9, 26, 12))).toBe(2);
      expect(joursEntre(new Date(2026, 9, 25, 0, 30), new Date(2026, 9, 26, 0, 30))).toBe(1);
    } finally {
      if (avant === undefined) delete process.env.TZ;
      else process.env.TZ = avant;
    }
  });
});

describe("années plausibles", () => {
  it("la plage est 1980 à 2200", () => {
    expect(ANNEE_BAIL_MIN).toBe(1980);
    expect(ANNEE_BAIL_MAX).toBe(2200);
  });

  it("dateDeBailPlausible : bornes incluses, lues en UTC", () => {
    expect(dateDeBailPlausible(new Date("1980-01-01T00:00:00Z"))).toBe(true);
    expect(dateDeBailPlausible(new Date("1979-12-31T23:59:59Z"))).toBe(false);
    expect(dateDeBailPlausible(new Date("2200-12-31T23:59:59Z"))).toBe(true);
    expect(dateDeBailPlausible(new Date("2201-01-01T00:00:00Z"))).toBe(false);
    expect(dateDeBailPlausible(new Date("0001-01-01T00:00:00Z"))).toBe(false);
    expect(dateDeBailPlausible(new Date("2026-06-15T12:00:00Z"))).toBe(true);
  });

  it("dateDeBailPlausible : l'année est lue en UTC, quel que soit le fuseau du serveur", () => {
    const avant = process.env.TZ;
    try {
      // À Los Angeles, le 1er janvier 1980 à minuit UTC est encore le 31 décembre 1979 ; à Auckland, le 31 décembre 2200 à 23 h UTC est déjà en 2201.
      process.env.TZ = "America/Los_Angeles";
      expect(dateDeBailPlausible(new Date("1980-01-01T00:00:00Z"))).toBe(true);
      process.env.TZ = "Pacific/Auckland";
      expect(dateDeBailPlausible(new Date("2200-12-31T23:59:59Z"))).toBe(true);
      expect(dateDeBailPlausible(new Date("1979-12-31T23:59:59Z"))).toBe(false); // à Auckland c'est déjà 1980
    } finally {
      if (avant === undefined) delete process.env.TZ;
      else process.env.TZ = avant;
    }
  });

  it("dateSaisieSchema : lit une date saisie et l'accepte dans la plage", () => {
    const r = dateSaisieSchema.safeParse("2026-11-01");
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(dateSaisieSchema.safeParse("1980-01-01").success).toBe(true);
    expect(dateSaisieSchema.safeParse("2200-12-31").success).toBe(true);
  });

  it("dateSaisieSchema : hors plage, le refus porte son message, son code et les bornes à traduire", () => {
    for (const hors of ["0001-01-01", "1979-12-31", "2201-01-01"]) {
      const r = dateSaisieSchema.safeParse(hors);
      expect(r.success, hors).toBe(false);
      if (!r.success) {
        expect(r.error.issues).toHaveLength(1);
        expect(r.error.issues[0]).toMatchObject({
          code: "custom",
          message: "La date doit être comprise entre 1980 et 2200",
          params: { code: "LEASE_DATE_OUT_OF_RANGE", values: { min: 1980, max: 2200 } },
        });
      }
    }
  });

  it("dateSaisieSchema : un texte qui n'est pas une date est refusé", () => {
    expect(dateSaisieSchema.safeParse("pas une date").success).toBe(false);
  });
});
