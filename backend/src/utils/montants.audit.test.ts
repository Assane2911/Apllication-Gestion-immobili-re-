import { describe, expect, it } from "vitest";
import { arrondir, arrondirPourDevise, DEVISES_SANS_DECIMALE, estDeviseSansDecimale, montantRegle, resteDu } from "./montants";

// Audit par sabotage de montants.ts : arrondi au centime (cas limites de la virgule flottante), devises sans décimale,
// montant réglé et reste dû.
describe("arrondir", () => {
  it("arrondit au centime, demi vers le haut, y compris les demis que la virgule flottante tire vers le bas", () => {
    expect(arrondir(1.005)).toBe(1.01);
    expect(arrondir(2.675)).toBe(2.68);
    expect(arrondir(1.255)).toBe(1.26);
    expect(arrondir(0.125)).toBe(0.13);
    expect(arrondir(10)).toBe(10);
    expect(arrondir(0)).toBe(0);
    expect(arrondir(12.344)).toBe(12.34);
    expect(arrondir(12.346)).toBe(12.35);
    expect(arrondir(1234567.891)).toBe(1234567.89);
  });
});

describe("devises sans décimale", () => {
  const SANS_DECIMALE = ["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"];

  it("reconnaît chacune des 16 devises, en majuscules comme en minuscules", () => {
    expect(DEVISES_SANS_DECIMALE.size).toBe(16);
    for (const d of SANS_DECIMALE) {
      expect(estDeviseSansDecimale(d), d).toBe(true);
      expect(estDeviseSansDecimale(d.toLowerCase()), d.toLowerCase()).toBe(true);
    }
  });

  it("ne confond pas les devises à centimes, ni l'absence de devise", () => {
    for (const d of ["EUR", "USD", "GBP", "MAD", "CAD", "CHF", "XCD", ""]) expect(estDeviseSansDecimale(d), d).toBe(false);
    expect(estDeviseSansDecimale(null)).toBe(false);
    expect(estDeviseSansDecimale(undefined)).toBe(false);
    expect(estDeviseSansDecimale()).toBe(false);
  });
});

describe("arrondirPourDevise", () => {
  it("au franc entier pour une devise sans décimale, demi vers le haut", () => {
    expect(arrondirPourDevise(54838.71, "XOF")).toBe(54839);
    expect(arrondirPourDevise(54838.49, "XOF")).toBe(54838);
    expect(arrondirPourDevise(2.5, "XOF")).toBe(3);
    expect(arrondirPourDevise(0.5, "XAF")).toBe(1);
    expect(arrondirPourDevise(1234.4, "jpy")).toBe(1234);
  });

  it("au centime sinon, y compris sans devise", () => {
    expect(arrondirPourDevise(123.456, "EUR")).toBe(123.46);
    expect(arrondirPourDevise(1.005, "USD")).toBe(1.01);
    expect(arrondirPourDevise(123.456, null)).toBe(123.46);
    expect(arrondirPourDevise(123.456)).toBe(123.46);
    expect(arrondirPourDevise(123.456, undefined)).toBe(123.46);
  });
});

describe("montant réglé et reste dû", () => {
  const facture = (o: Partial<{ amount: number; amountPaid: number; status: string }> = {}) => ({ amount: 500, amountPaid: 0, status: "PENDING", ...o });

  it("montantRegle arrondit : le montant d'une facture payée, la colonne amountPaid sinon", () => {
    expect(montantRegle(facture({ status: "PAID", amount: 0.1 + 0.2, amountPaid: 0 }))).toBe(0.3);
    expect(montantRegle(facture({ status: "PAID", amount: 100.004, amountPaid: 7 }))).toBe(100);
    expect(montantRegle(facture({ status: "PENDING", amount: 500, amountPaid: 0.1 + 0.2 }))).toBe(0.3);
    expect(montantRegle(facture({ status: "LATE", amount: 500, amountPaid: 120.006 }))).toBe(120.01);
    expect(montantRegle(facture({ status: "CANCELLED", amount: 500, amountPaid: 40 }))).toBe(40);
  });

  it("resteDu : nul pour une facture payée ou annulée, même avec un montant payé partiel", () => {
    expect(resteDu(facture({ status: "PAID", amountPaid: 100 }))).toBe(0);
    expect(resteDu(facture({ status: "CANCELLED", amountPaid: 100 }))).toBe(0);
  });

  it("resteDu : montant moins montant payé, au centime, quel que soit l'autre statut", () => {
    expect(resteDu(facture({ status: "LATE", amount: 500, amountPaid: 120 }))).toBe(380);
    expect(resteDu(facture({ status: "PARTIAL", amount: 0.3, amountPaid: 0.1 }))).toBe(0.2);
    expect(resteDu(facture({ amount: 10, amountPaid: 9.994 }))).toBe(0.01);
    expect(resteDu(facture({ amount: 10, amountPaid: 9.996 }))).toBe(0);
    expect(resteDu(facture({ amount: 0.3, amountPaid: 0.1 + 0.2 }))).toBe(0);
    expect(resteDu(facture({ amount: 500, amountPaid: 700 }))).toBe(0);
  });
});
