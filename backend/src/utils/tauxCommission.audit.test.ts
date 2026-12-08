import { describe, expect, it } from "vitest";
import { ANNEE_TAUX_INITIAL, tauxDuMois, type TauxDepuis } from "./tauxCommission";

// Audit par sabotage de tauxCommission.ts : choix du taux applicable à un mois (historique trié, premier taux valable pour
// tout le passé, changement d'année, égalité de date).
describe("tauxDuMois", () => {
  it("sans historique, le taux actuel vaut pour tous les mois", () => {
    expect(tauxDuMois(8, [], 1, 2020)).toBe(8);
    expect(tauxDuMois(8, [], 12, 2030)).toBe(8);
  });

  it("un historique d'une ligne : son taux vaut avant, pendant et après sa date, le taux actuel est ignoré", () => {
    const h: TauxDepuis[] = [{ year: 2026, month: 7, rate: 10 }];
    expect(tauxDuMois(99, h, 6, 2026)).toBe(10);
    expect(tauxDuMois(99, h, 7, 2026)).toBe(10);
    expect(tauxDuMois(99, h, 8, 2026)).toBe(10);
    expect(tauxDuMois(99, h, 1, 2000)).toBe(10);
  });

  it("choisit la dernière ligne datée du mois demandé ou d'avant, même si l'historique est désordonné", () => {
    const h: TauxDepuis[] = [
      { year: 2026, month: 9, rate: 9 },
      { year: 2026, month: 3, rate: 3 },
      { year: 2026, month: 6, rate: 6 },
    ];
    expect(tauxDuMois(0, h, 2, 2026)).toBe(3); // avant la première ligne : le premier taux
    expect(tauxDuMois(0, h, 3, 2026)).toBe(3);
    expect(tauxDuMois(0, h, 5, 2026)).toBe(3);
    expect(tauxDuMois(0, h, 6, 2026)).toBe(6);
    expect(tauxDuMois(0, h, 8, 2026)).toBe(6);
    expect(tauxDuMois(0, h, 9, 2026)).toBe(9);
    expect(tauxDuMois(0, h, 12, 2026)).toBe(9);
    expect(tauxDuMois(0, h, 1, 2027)).toBe(9);
  });

  it("décembre précède janvier de l'année suivante, et une année pèse plus que douze mois", () => {
    const h: TauxDepuis[] = [
      { year: 2025, month: 12, rate: 5 },
      { year: 2026, month: 1, rate: 6 },
    ];
    expect(tauxDuMois(0, h, 11, 2025)).toBe(5);
    expect(tauxDuMois(0, h, 12, 2025)).toBe(5);
    expect(tauxDuMois(0, h, 1, 2026)).toBe(6);
    expect(tauxDuMois(0, h, 12, 2024)).toBe(5);
    expect(tauxDuMois(0, h, 6, 2030)).toBe(6);
  });

  it("un mois avec un mois plus petit mais une année plus grande passe après", () => {
    const h: TauxDepuis[] = [
      { year: 2025, month: 11, rate: 1 },
      { year: 2026, month: 2, rate: 2 },
    ];
    expect(tauxDuMois(0, h, 12, 2025)).toBe(1);
    expect(tauxDuMois(0, h, 2, 2026)).toBe(2);
  });

  it("deux lignes au même mois : la dernière de l'historique l'emporte", () => {
    const h: TauxDepuis[] = [
      { year: 2026, month: 5, rate: 1 },
      { year: 2026, month: 5, rate: 2 },
    ];
    expect(tauxDuMois(0, h, 5, 2026)).toBe(2);
  });

  it("ne modifie pas l'historique reçu", () => {
    const h: TauxDepuis[] = [
      { year: 2026, month: 9, rate: 9 },
      { year: 2026, month: 3, rate: 3 },
    ];
    const copie = JSON.parse(JSON.stringify(h));
    tauxDuMois(0, h, 5, 2026);
    expect(h).toEqual(copie);
  });

  it("l'année du premier taux enregistré est 1970", () => {
    expect(ANNEE_TAUX_INITIAL).toBe(1970);
  });
});
