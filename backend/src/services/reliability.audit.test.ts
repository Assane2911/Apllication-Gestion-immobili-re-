import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { calculerFiabilite, fetchFiabiliteParLocataire } from "./reliability.service";

// Audit par sabotage de reliability.service.ts : score arrondi (ni plancher ni plafond), seuils exacts 90 / 75 / 50, minimum de
// 3 factures, requête groupée (statuts comptés, jointure, regroupement par locataire, locataires sans facture).
afterEach(() => vi.restoreAllMocks());

const stats = (payeATemps: number, payeEnRetard: number, enRetardActuel: number) => ({ payeATemps, payeEnRetard, enRetardActuel });

describe("calculerFiabilite — score et niveaux", () => {
  it("le score est arrondi au plus proche : 1 sur 3 → 33, 2 sur 3 → 67", () => {
    expect(calculerFiabilite(stats(1, 0, 2)).score).toBe(33);
    expect(calculerFiabilite(stats(2, 0, 1)).score).toBe(67);
  });

  it("un demi-point en retard : 89,5 arrondi à 90, 89,4 arrondi à 89", () => {
    // 179 points sur 200 factures = 89,5 %.
    expect(calculerFiabilite(stats(178, 2, 20)).score).toBe(90);
    // 89,4 % : 1 051 points sur 1 176… plus simple : 894 sur 1 000.
    expect(calculerFiabilite(stats(894, 0, 106)).score).toBe(89);
  });

  it("les niveaux changent EXACTEMENT à 90, 75 et 50", () => {
    const niveau = (score: number) => calculerFiabilite(stats(score, 0, 100 - score)).niveau;
    expect(niveau(100)).toBe("excellent");
    expect(niveau(91)).toBe("excellent");
    expect(niveau(90)).toBe("excellent");
    expect(niveau(89)).toBe("bon");
    expect(niveau(76)).toBe("bon");
    expect(niveau(75)).toBe("bon");
    expect(niveau(74)).toBe("moyen");
    expect(niveau(51)).toBe("moyen");
    expect(niveau(50)).toBe("moyen");
    expect(niveau(49)).toBe("risque");
    expect(niveau(0)).toBe("risque");
  });

  it("le score reste celui calculé : 90 donne 90, 75 donne 75, 50 donne 50", () => {
    for (const s of [90, 75, 50]) expect(calculerFiabilite(stats(s, 0, 100 - s)).score).toBe(s);
  });

  it("exactement 3 factures suffisent pour un score ; 2 non", () => {
    expect(calculerFiabilite(stats(1, 1, 0)).niveau).toBe("insuffisant");
    expect(calculerFiabilite(stats(1, 1, 0)).score).toBeNull();
    const trois = calculerFiabilite(stats(3, 0, 0));
    expect(trois.score).toBe(100);
    expect(trois.niveau).toBe("excellent");
  });

  it("les trois compteurs entrent dans le total, et les statistiques sont conservées dans le résultat", () => {
    const r = calculerFiabilite(stats(2, 2, 2)); // 3 points sur 6
    expect(r).toEqual({ payeATemps: 2, payeEnRetard: 2, enRetardActuel: 2, score: 50, niveau: "moyen" });
  });
});

describe("fetchFiabiliteParLocataire — requête groupée", () => {
  const echeance = (mois: number) => new Date(Date.UTC(2026, mois - 1, 5));

  async function locataireAvecBail(managerId: string) {
    const property = await createProperty(managerId);
    const tenant = await createTenant(managerId);
    const contract = await createContract(property.id, tenant.id);
    return { tenant, contract };
  }

  it("compte à temps, en retard et impayé de CHAQUE locataire, sans mélanger ni ignorer les autres statuts", async () => {
    const manager = await createManager();
    const a = await locataireAvecBail(manager.id);
    const b = await locataireAvecBail(manager.id);

    // Locataire A : 2 à temps, 1 en retard, 3 impayées (dont deux portant une date de paiement, ignorée) ; une annulée, une en attente et une partielle ne comptent pas.
    await createInvoice(a.contract.id, { periodMonth: 1, status: "PAID", dueDate: echeance(1), paidAt: new Date(Date.UTC(2026, 0, 4)) });
    await createInvoice(a.contract.id, { periodMonth: 2, status: "PAID", dueDate: echeance(2), paidAt: new Date(Date.UTC(2026, 1, 5)) });
    await createInvoice(a.contract.id, { periodMonth: 3, status: "PAID", dueDate: echeance(3), paidAt: new Date(Date.UTC(2026, 2, 9)) });
    await createInvoice(a.contract.id, { periodMonth: 4, status: "LATE", dueDate: echeance(4) });
    await createInvoice(a.contract.id, { periodMonth: 5, status: "CANCELLED", dueDate: echeance(5), paidAt: new Date(Date.UTC(2026, 4, 1)) });
    await createInvoice(a.contract.id, { periodMonth: 6, status: "PENDING", dueDate: echeance(6) });
    await createInvoice(a.contract.id, { periodMonth: 7, status: "LATE", dueDate: echeance(7), paidAt: new Date(Date.UTC(2026, 6, 1)) });
    await createInvoice(a.contract.id, { periodMonth: 8, status: "LATE", dueDate: echeance(8), paidAt: new Date(Date.UTC(2026, 7, 20)) });

    // Locataire B : 3 impayées.
    for (const m of [1, 2, 3]) await createInvoice(b.contract.id, { periodMonth: m, status: "LATE", dueDate: echeance(m) });

    const r = await fetchFiabiliteParLocataire([a.tenant.id, b.tenant.id]);

    expect(r.get(a.tenant.id)).toMatchObject({ payeATemps: 2, payeEnRetard: 1, enRetardActuel: 3 });
    expect(r.get(b.tenant.id)).toMatchObject({ payeATemps: 0, payeEnRetard: 0, enRetardActuel: 3, score: 0, niveau: "risque" });
    expect(r.size).toBe(2);
  });

  it("un locataire sans facture est présent, avec un historique insuffisant ; un autre est calculé", async () => {
    const manager = await createManager();
    const sans = await locataireAvecBail(manager.id);
    const avec = await locataireAvecBail(manager.id);
    for (const m of [1, 2, 3]) await createInvoice(avec.contract.id, { periodMonth: m, status: "PAID", dueDate: echeance(m), paidAt: new Date(Date.UTC(2026, m - 1, 3)) });

    const r = await fetchFiabiliteParLocataire([sans.tenant.id, avec.tenant.id]);

    expect(r.get(sans.tenant.id)).toEqual({ payeATemps: 0, payeEnRetard: 0, enRetardActuel: 0, score: null, niveau: "insuffisant" });
    expect(r.get(avec.tenant.id)).toMatchObject({ payeATemps: 3, score: 100, niveau: "excellent" });
  });

  it("un locataire absent de la demande n'apparaît pas", async () => {
    const manager = await createManager();
    const demande = await locataireAvecBail(manager.id);
    const autre = await locataireAvecBail(manager.id);
    for (const m of [1, 2, 3]) await createInvoice(autre.contract.id, { periodMonth: m, status: "LATE", dueDate: echeance(m) });

    const r = await fetchFiabiliteParLocataire([demande.tenant.id]);

    expect([...r.keys()]).toEqual([demande.tenant.id]);
  });

  it("une liste vide ne touche pas la base", async () => {
    const select = vi.spyOn(db, "select");
    const r = await fetchFiabiliteParLocataire([]);
    expect(r.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it("les factures de plusieurs baux d'un même locataire s'additionnent dans une seule ligne", async () => {
    const manager = await createManager();
    const tenant = await createTenant(manager.id);
    const p1 = await createProperty(manager.id);
    const p2 = await createProperty(manager.id);
    const c1 = await createContract(p1.id, tenant.id);
    const c2 = await createContract(p2.id, tenant.id);
    await createInvoice(c1.id, { periodMonth: 1, status: "PAID", dueDate: echeance(1), paidAt: new Date(Date.UTC(2026, 0, 3)) });
    await createInvoice(c1.id, { periodMonth: 2, status: "LATE", dueDate: echeance(2) });
    await createInvoice(c2.id, { periodMonth: 1, status: "PAID", dueDate: echeance(1), paidAt: new Date(Date.UTC(2026, 0, 9)) });

    const r = await fetchFiabiliteParLocataire([tenant.id]);

    expect(r.get(tenant.id)).toMatchObject({ payeATemps: 1, payeEnRetard: 1, enRetardActuel: 1, score: 50, niveau: "moyen" });
  });
});
