import { describe, expect, it } from "vitest";
import { jourEcheanceDuContrat } from "./jourEcheance";

// Audit par sabotage de jourEcheance.ts : une date de début illisible retombe sur le 1er du mois, jamais sur NaN ni 0.
describe("jour d'échéance — date de début illisible", () => {
  it("retombe sur le 1er du mois, que la date soit une chaîne invalide ou un objet Date invalide", () => {
    expect(jourEcheanceDuContrat({ startDate: "pas une date" })).toBe(1);
    expect(jourEcheanceDuContrat({ startDate: new Date("n'importe quoi") })).toBe(1);
    expect(jourEcheanceDuContrat({ startDate: "pas une date", paymentDay: null })).toBe(1);
  });

  it("un jour fixé par le gestionnaire l'emporte, même sur une date illisible", () => {
    expect(jourEcheanceDuContrat({ startDate: "pas une date", paymentDay: 15 })).toBe(15);
  });

  it("accepte la date de début sous forme de chaîne ISO", () => {
    expect(jourEcheanceDuContrat({ startDate: "2026-03-24T12:00:00" })).toBe(24);
  });
});
