import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { expenses, invoicePayments, issueReports, leaseNotices } from "../db/schema";
import { authHeader, createContract, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de dashboard.controller.ts (les chiffres de la page d'accueil du gestionnaire : loyers attendus et
 * encaissés, retards, dépenses, occupation).
 * 73 mutations du contrôleur ont été jouées contre dashboard.controller.test.ts, dashboard.colonnes.test.ts et
 * leaseNotice.test.ts : 52 survivaient. Ce fichier en tue 37 ; les 15 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - la devise par défaut (`inv.currency || "EUR"`, quatre endroits) : la colonne `currency` est NOT NULL avec « EUR » par défaut,
 *    la valeur de repli n'est jamais lue ;
 *  - les gardes « sans bien / sans bail » (`propertyIds.length > 0`, `nombreDeBaux > 0`, quatre endroits) : sans bien ou sans bail,
 *    la requête gardée ne ramène de toute façon aucune ligne (elles ne servent qu'à épargner une requête) ;
 *  - un statut de bien inconnu : l'énumération `property_status` de la base n'en admet pas ;
 *  - l'année du revenu du mois : les encaissements retenus ne remontent qu'à six mois, un même mois d'une autre année n'en fait
 *    jamais partie ;
 *  - le filtre de LECTURE des factures encaissées (payées anciennes, payées sans date, règlements de toutes factures, acomptes) :
 *    c'est une optimisation, le tri par date se refait ensuite paiement par paiement. Lire plus de factures ne change rien au
 *    résultat, et celles qu'un filtre resserré n'ôterait pas sont relues par la branche des règlements récents ;
 *  - une facture payée sans date de paiement retenue ou non : `new Date(null)` est 1970, hors fenêtre.
 *
 * Aujourd'hui (horloge figée) : samedi 15 août 2026, 12 h. La fenêtre des six mois commence le 1er mars 2026 à minuit.
 */
const MAINTENANT = new Date(2026, 7, 15, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MAINTENANT);
});
afterEach(() => {
  vi.useRealTimers();
});

async function stats(manager: { id: string }) {
  const res = await request(app).get("/api/dashboard/stats").set(authHeader(tokenFor(manager as never)));
  expect(res.status).toBe(200);
  return res.body;
}

/** Un bien, un locataire et un bail de plus dans l'agence. */
async function bail(managerId: string, statut: "ACTIVE" | "ENDED" = "ACTIVE", extra: Partial<Parameters<typeof createContract>[2]> = {}, bienStatut: "AVAILABLE" | "OCCUPIED" | "MAINTENANCE" = "OCCUPIED") {
  const bien = await createProperty(managerId, { status: bienStatut });
  const locataire = await createTenant(managerId);
  const contract = await createContract(bien.id, locataire.id, { status: statut, ...extra });
  return { bien, locataire, contract };
}

/** Facture payée en une fois (sans ligne de paiement), encaissée à `paidAt`. */
const payee = (contractId: string, paidAt: Date, amount: number, periodMonth: number, periodYear = 2026, currency = "EUR") =>
  createInvoice(contractId, { periodMonth, periodYear, amount, currency, status: "PAID", amountPaid: amount, paidAt });

const reglement = (invoiceId: string, paidAt: Date, amount: number) =>
  testDb.insert(invoicePayments).values({ invoiceId, amount, paidAt, paymentMethod: "CASH" });

describe("dashboard — rien d'une autre agence", () => {
  it("ne compte aucun bien, locataire, bail, facture, incident, congé ni dépense d'une autre agence", async () => {
    // L'agence consultée n'a qu'un bien libre et un bail terminé, sans facture : tout ce qui sort des autres colonnes vient d'ailleurs.
    const manager = await createManager();
    await bail(manager.id, "ENDED", {}, "AVAILABLE");

    const autre = await createManager();
    const a = await bail(autre.id, "ACTIVE", {}, "OCCUPIED");
    const b = await bail(autre.id, "ACTIVE", {}, "MAINTENANCE");
    await payee(a.contract.id, MAINTENANT, 777, 8);
    await payee(a.contract.id, new Date(2026, 6, 5), 111, 7);
    await createInvoice(b.contract.id, { periodMonth: 8, periodYear: 2026, amount: 333, status: "LATE", dueDate: new Date(2026, 7, 1) });
    await testDb.insert(issueReports).values({ contractId: a.contract.id, tenantId: a.locataire.id, title: "Fuite", description: "Fuite", photoUrl: "issues/a.jpg", status: "OPEN" });
    await testDb.insert(leaseNotices).values({
      contractId: a.contract.id,
      managerId: autre.id,
      givenBy: "TENANT",
      deliveryMode: "EMAIL",
      servedAt: new Date(2026, 6, 1),
      periodValue: 3,
      periodUnit: "MONTHS",
      exitDate: new Date(2027, 0, 1),
    });
    await testDb.insert(expenses).values({ propertyId: a.bien.id, category: "MAINTENANCE", title: "Toiture", amount: 123, currency: "EUR", expenseDate: MAINTENANT });

    expect(await stats(manager)).toEqual({
      totalProperties: 1,
      propertiesByStatus: { AVAILABLE: 1, OCCUPIED: 0, MAINTENANCE: 0 },
      totalTenants: 1,
      activeContracts: 0,
      occupancyRate: 0,
      monthlyRevenueByCurrency: {},
      monthlyExpectedByCurrency: {},
      openIssues: 0,
      lateInvoices: 0,
      upcomingExits: 0,
      agendaOverdueOther: 0,
      agendaSoon: 0,
      revenueByMonth: {},
      expensesByMonth: {},
    });
  });
});

describe("dashboard — baux et occupation", () => {
  it("ne compte comme baux en cours que les baux en cours", async () => {
    const manager = await createManager();
    await bail(manager.id, "ACTIVE");
    await bail(manager.id, "ACTIVE");
    await bail(manager.id, "ENDED");

    expect((await stats(manager)).activeContracts).toBe(2);
  });

  it.each([
    { occupes: 2, libres: 1, attendu: 67 }, // 66,67 % : l'arrondi inférieur donnerait 66
    { occupes: 1, libres: 2, attendu: 33 }, // 33,33 % : l'arrondi supérieur donnerait 34
  ])("arrondit le taux d'occupation à l'entier le plus proche ($occupes occupés, $libres libres)", async ({ occupes, libres, attendu }) => {
    const manager = await createManager();
    for (let i = 0; i < occupes; i++) await createProperty(manager.id, { status: "OCCUPIED" });
    for (let i = 0; i < libres; i++) await createProperty(manager.id, { status: "AVAILABLE" });

    const body = await stats(manager);

    expect(body.occupancyRate).toBe(attendu);
    expect(body.propertiesByStatus).toEqual({ AVAILABLE: libres, OCCUPIED: occupes, MAINTENANCE: 0 });
  });
});

describe("dashboard — loyer attendu du mois", () => {
  it("additionne, par devise, les loyers du mois courant seulement (hors annulés)", async () => {
    const manager = await createManager();
    const facture = async (montant: number, statut: "PENDING" | "PAID" | "LATE" | "CANCELLED", periodMonth: number, periodYear: number, currency = "EUR") => {
      const { contract } = await bail(manager.id);
      await createInvoice(contract.id, { periodMonth, periodYear, amount: montant, currency, status: statut, dueDate: new Date(2026, 7, 5) });
    };
    await facture(500, "PENDING", 8, 2026);
    await facture(700, "PAID", 8, 2026);
    await facture(30000, "PENDING", 8, 2026, "XOF");
    await facture(9000, "PENDING", 7, 2026); // le mois d'avant
    await facture(4000, "PENDING", 8, 2025); // le même mois, un an plus tôt
    await facture(800, "CANCELLED", 8, 2026);

    expect((await stats(manager)).monthlyExpectedByCurrency).toEqual({ EUR: 1200, XOF: 30000 });
  });
});

describe("dashboard — encaissements des six derniers mois", () => {
  it("compte chaque encaissement à sa date et à son montant, sur la fenêtre des six mois", async () => {
    const manager = await createManager();
    const contrat = async () => (await bail(manager.id)).contract;

    // Réglée d'un coup, exactement au début de la fenêtre (1er mars à minuit) : retenue.
    await payee((await contrat()).id, new Date(2026, 2, 1), 100, 3);
    // Réglée d'un coup, deux semaines avant la fenêtre : écartée.
    await payee((await contrat()).id, new Date(2026, 1, 20), 999, 2);
    // Réglée d'un coup ce mois-ci, et le mois dernier.
    await payee((await contrat()).id, new Date(2026, 7, 10), 50, 8);
    await payee((await contrat()).id, new Date(2026, 6, 10), 40, 7);

    // Réglée en deux fois : le règlement récent (1er août) compte, l'ancien (5 février) non — alors que la date de la facture,
    // celle du DERNIER règlement saisi, est l'ancienne.
    const scindee = await createInvoice((await contrat()).id, { periodMonth: 1, periodYear: 2026, amount: 500, status: "PAID", amountPaid: 500, paidAt: new Date(2026, 1, 5) });
    await reglement(scindee.id, new Date(2026, 7, 1), 300);
    await reglement(scindee.id, new Date(2026, 1, 5), 200);

    // Réglée en deux fois ce mois-ci : les deux règlements s'additionnent.
    const doubleAout = await createInvoice((await contrat()).id, { periodMonth: 5, periodYear: 2026, amount: 130, status: "PAID", amountPaid: 130, paidAt: new Date(2026, 7, 9) });
    await reglement(doubleAout.id, new Date(2026, 7, 3), 60);
    await reglement(doubleAout.id, new Date(2026, 7, 9), 70);

    const body = await stats(manager);

    expect(body.monthlyRevenueByCurrency).toEqual({ EUR: 480 }); // 300 + 50 + 60 + 70
    expect(body.revenueByMonth).toEqual({
      "2026-03": { EUR: 100 },
      "2026-07": { EUR: 40 },
      "2026-08": { EUR: 480 },
    });
  });

  it("ne compte pas les encaissements d'une autre agence", async () => {
    const manager = await createManager();
    await bail(manager.id);
    const autre = await createManager();
    const { contract } = await bail(autre.id);
    await payee(contract.id, MAINTENANT, 777, 8);

    const body = await stats(manager);

    expect(body.monthlyRevenueByCurrency).toEqual({});
    expect(body.revenueByMonth).toEqual({});
  });
});

describe("dashboard — incidents ouverts et agenda", () => {
  it("compte les incidents ouverts et en cours, pas ceux qui sont résolus ou rejetés", async () => {
    const manager = await createManager();
    const { contract, locataire } = await bail(manager.id);
    for (const status of ["OPEN", "IN_PROGRESS", "RESOLVED", "REJECTED"] as const) {
      await testDb.insert(issueReports).values({ contractId: contract.id, tenantId: locataire.id, title: status, description: status, photoUrl: "issues/x.jpg", status });
    }

    expect((await stats(manager)).openIssues).toBe(2);
  });

  it("distingue les échéances dépassées hors loyers de celles de la semaine qui vient", async () => {
    const manager = await createManager();
    await bail(manager.id, "ACTIVE", { endDate: new Date(2026, 7, 10) }); // fin de bail dépassée
    await bail(manager.id, "ACTIVE", { endDate: new Date(2026, 7, 18) }); // dans la semaine
    await bail(manager.id, "ACTIVE", { endDate: new Date(2026, 7, 20) }); // dans la semaine

    const body = await stats(manager);

    expect(body.agendaOverdueOther).toBe(1);
    expect(body.agendaSoon).toBe(2);
  });
});

describe("dashboard — dépenses des six derniers mois", () => {
  it("regroupe les dépenses par mois (clé AAAA-MM) et par devise, sur la fenêtre, pour l'agence seule", async () => {
    const manager = await createManager();
    const { bien } = await bail(manager.id);
    const depense = (propertyId: string, expenseDate: Date, amount: number, currency = "EUR") =>
      testDb.insert(expenses).values({ propertyId, category: "MAINTENANCE", title: "Dépense", amount, currency, expenseDate });
    await depense(bien.id, new Date(2026, 7, 10), 100);
    await depense(bien.id, new Date(2026, 7, 12), 50);
    await depense(bien.id, new Date(2026, 7, 14), 5000, "XOF");
    await depense(bien.id, new Date(2026, 2, 5), 80); // mars : clé « 2026-03 »
    await depense(bien.id, new Date(2026, 1, 10), 999); // février : avant la fenêtre

    const autre = await createManager();
    const { bien: bienAutre } = await bail(autre.id);
    await depense(bienAutre.id, new Date(2026, 7, 10), 7);

    expect((await stats(manager)).expensesByMonth).toEqual({
      "2026-08": { EUR: 150, XOF: 5000 },
      "2026-03": { EUR: 80 },
    });
  });
});

describe("dashboard — arrondi au centime", () => {
  it("arrondit les totaux : 10,10 + 20,20 donne 30,30 et non 30,299999999999997", async () => {
    const manager = await createManager();
    const a = await bail(manager.id);
    const b = await bail(manager.id);
    await payee(a.contract.id, new Date(2026, 7, 5), 10.1, 8);
    await payee(b.contract.id, new Date(2026, 7, 6), 20.2, 8);
    await testDb.insert(expenses).values({ propertyId: a.bien.id, category: "MAINTENANCE", title: "A", amount: 10.1, currency: "EUR", expenseDate: new Date(2026, 7, 7) });
    await testDb.insert(expenses).values({ propertyId: a.bien.id, category: "MAINTENANCE", title: "B", amount: 20.2, currency: "EUR", expenseDate: new Date(2026, 7, 8) });

    const body = await stats(manager);

    expect(body.monthlyExpectedByCurrency.EUR).toBe(30.3);
    expect(body.monthlyRevenueByCurrency.EUR).toBe(30.3);
    expect(body.revenueByMonth["2026-08"].EUR).toBe(30.3);
    expect(body.expensesByMonth["2026-08"].EUR).toBe(30.3);
  });
});
