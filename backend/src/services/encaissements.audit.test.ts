import { describe, expect, it } from "vitest";
import { invoicePayments, invoices } from "../db/schema";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { developperEncaissements, developperFactures, factureEncaissee } from "./encaissements.service";

/**
 * Audit par sabotage de encaissements.service.ts (le développement des factures en encaissements, paiement par paiement,
 * dont dépendent le bilan fiscal, le tableau de bord, le compte-rendu de gestion, les dépenses et le portail propriétaire).
 * 42 mutations du service ont été jouées contre les neuf fichiers de tests qui le traversent (encaissements.partiels,
 * encaissements.nonRegression, dashboard.encaissementsAnciens, fiscal.audit, fiscal.volumes, dashboard.audit, crg.cas,
 * expense.cas, owner.cas) : 21 survivaient. Ce fichier en tue 15 ; les 6 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - la liste vide (`lignes.length === 0` retiré, ou qui renvoie l'entrée au lieu de `[]`) : sans ligne, il n'y a aucun
 *    identifiant, la boucle de lecture ne tourne pas et le résultat est de toute façon un tableau vide ;
 *  - les identifiants en double (le `Set` retiré) : `IN (a, a)` ramène chaque paiement une seule fois ;
 *  - la taille d'un lot à 1 ou à 2 : on relit les mêmes paiements, par morceaux plus petits (seule la vitesse change) ;
 *  - une facture payée sans paiement renvoyée telle quelle ou recopiée (`{ ...ligne }`) : même contenu.
 *
 * (La lecture des paiements SANS filtre sur la facture ne passe, elle, inaperçue qu'avec un seul lot : dès qu'il y en a deux, chaque lot
 * relit TOUS les paiements et les range deux fois. Le test des 5 001 factures la tue.)
 */

async function base() {
  const manager = await createManager();
  const bien = await createProperty(manager.id, { title: "Studio" });
  const locataire = await createTenant(manager.id, { firstName: "Awa", lastName: "Diallo" });
  const contrat = await createContract(bien.id, locataire.id);
  return { manager, bien, locataire, contrat };
}

const jour = (j: number, m = 1) => new Date(Date.UTC(2026, m - 1, j, 10));

describe("factureEncaissee — quelles factures ont reçu de l'argent", () => {
  it("garde les factures payées et celles qui ont reçu un acompte, rien d'autre", async () => {
    const { contrat } = await base();
    const payee = await createInvoice(contrat.id, { periodMonth: 1, status: "PAID", paidAt: jour(5) });
    const acompte = await createInvoice(contrat.id, { periodMonth: 2, status: "PENDING", amountPaid: 100 });
    const enRetardAcompte = await createInvoice(contrat.id, { periodMonth: 3, status: "LATE", amountPaid: 50 });
    await createInvoice(contrat.id, { periodMonth: 4, status: "PENDING", amountPaid: 0 });
    await createInvoice(contrat.id, { periodMonth: 5, status: "LATE", amountPaid: 0 });
    await createInvoice(contrat.id, { periodMonth: 6, status: "CANCELLED", amountPaid: 0 });

    const lues = await testDb.select({ id: invoices.id }).from(invoices).where(factureEncaissee);

    expect(lues.map((f: { id: string }) => f.id).sort()).toEqual([payee.id, acompte.id, enRetardAcompte.id].sort());
  });
});

describe("developperEncaissements — une ligne par paiement", () => {
  it("remplace le montant, la date, le moyen et la référence de la facture par ceux de chaque paiement, dans l'ordre des dates", async () => {
    const { contrat } = await base();
    const facture = await createInvoice(contrat.id, {
      status: "PAID",
      amount: 900,
      paidAt: jour(30),
      paymentMethod: "CASH",
      paymentRef: "REF-FACTURE",
      amountPaid: 0,
    });
    // Insérés dans le désordre : ni l'ordre d'insertion, ni celui de création ne doivent décider seuls de l'ordre rendu.
    // Attendu : C (5 janv., créé en premier), B (5 janv., créé ensuite), A (10 janv.).
    const [a] = await testDb
      .insert(invoicePayments)
      .values({ invoiceId: facture.id, amount: 100, paidAt: jour(10), paymentMethod: "MOBILE_MONEY", paymentRef: "PAIE-A", createdAt: jour(20) })
      .returning();
    const [b] = await testDb
      .insert(invoicePayments)
      .values({ invoiceId: facture.id, amount: 200, paidAt: jour(5), paymentMethod: "OTHER", paymentRef: "PAIE-B", createdAt: jour(21) })
      .returning();
    const [c] = await testDb
      .insert(invoicePayments)
      .values({ invoiceId: facture.id, amount: 300, paidAt: jour(5), paymentMethod: "CHEQUE", paymentRef: null, createdAt: jour(19) })
      .returning();
    expect([a.id, b.id, c.id]).toHaveLength(3);

    const lignes = await developperEncaissements([{ invoice: facture, etiquette: "garde-moi" }]);

    expect(lignes.map((l) => l.invoice.amount)).toEqual([300, 200, 100]);
    expect(lignes.map((l) => l.invoice.paidAt)).toEqual([jour(5), jour(5), jour(10)]);
    expect(lignes.map((l) => l.invoice.paymentMethod)).toEqual(["CHEQUE", "OTHER", "MOBILE_MONEY"]);
    expect(lignes.map((l) => l.invoice.paymentRef)).toEqual([null, "PAIE-B", "PAIE-A"]);
    // Le reste de la ligne et de la facture est conservé tel quel.
    expect(lignes.map((l) => l.etiquette)).toEqual(["garde-moi", "garde-moi", "garde-moi"]);
    for (const l of lignes) {
      expect(l.invoice.id).toBe(facture.id);
      expect(l.invoice.status).toBe("PAID");
      expect(l.invoice.contractId).toBe(contrat.id);
    }
  });

  it("garde l'ordre des lignes reçues et répartit les paiements entre les factures", async () => {
    const { contrat } = await base();
    const f1 = await createInvoice(contrat.id, { periodMonth: 1, status: "PAID", amount: 500, paidAt: jour(3) });
    const f2 = await createInvoice(contrat.id, { periodMonth: 2, status: "PENDING", amount: 500, amountPaid: 120 });
    const f3 = await createInvoice(contrat.id, { periodMonth: 3, status: "PAID", amount: 700, paidAt: jour(9, 3) });
    await testDb.insert(invoicePayments).values([
      { invoiceId: f2.id, amount: 70, paidAt: jour(8, 2), paymentMethod: "CASH" },
      { invoiceId: f2.id, amount: 50, paidAt: jour(12, 2), paymentMethod: "CASH" },
    ]);

    const lignes = await developperEncaissements([{ invoice: f3 }, { invoice: f2 }, { invoice: f1 }]);

    expect(lignes.map((l) => [l.invoice.id, l.invoice.amount])).toEqual([
      [f3.id, 700],
      [f2.id, 70],
      [f2.id, 50],
      [f1.id, 500],
    ]);
  });

  it("garde une facture payée d'un coup à son montant et à sa date, et laisse tomber une facture non payée sans paiement", async () => {
    const { contrat } = await base();
    const payee = await createInvoice(contrat.id, {
      periodMonth: 1,
      status: "PAID",
      amount: 650,
      paidAt: jour(14),
      paymentMethod: "CASH",
      paymentRef: "ESPECES",
    });
    const enAttente = await createInvoice(contrat.id, { periodMonth: 2, status: "PENDING", amount: 650 });
    // Un acompte porté par la facture, mais aucune ligne de paiement : rien n'est encaissé « paiement par paiement ».
    const acompteSansLigne = await createInvoice(contrat.id, { periodMonth: 3, status: "PENDING", amount: 650, amountPaid: 100 });
    const annulee = await createInvoice(contrat.id, { periodMonth: 4, status: "CANCELLED", amount: 650 });

    const lignes = await developperEncaissements([{ invoice: payee }, { invoice: enAttente }, { invoice: acompteSansLigne }, { invoice: annulee }]);

    expect(lignes).toHaveLength(1);
    expect(lignes[0].invoice.id).toBe(payee.id);
    expect(lignes[0].invoice.amount).toBe(650);
    expect(lignes[0].invoice.paidAt).toEqual(jour(14));
    expect(lignes[0].invoice.paymentMethod).toBe("CASH");
    expect(lignes[0].invoice.paymentRef).toBe("ESPECES");
  });

  it("renvoie un tableau vide pour une liste vide", async () => {
    expect(await developperEncaissements([])).toEqual([]);
  });
});

describe("developperFactures — la variante sans jointure", () => {
  it("renvoie les factures développées, sans l'enveloppe { invoice }", async () => {
    const { contrat } = await base();
    const facture = await createInvoice(contrat.id, { status: "PAID", amount: 400, paidAt: jour(30), paymentMethod: "CASH" });
    await testDb.insert(invoicePayments).values([
      { invoiceId: facture.id, amount: 150, paidAt: jour(2), paymentMethod: "MOBILE_MONEY", paymentRef: "W1" },
      { invoiceId: facture.id, amount: 250, paidAt: jour(4), paymentMethod: "MOBILE_MONEY", paymentRef: "W2" },
    ]);

    const factures = await developperFactures([facture]);

    expect(factures).toHaveLength(2);
    expect(factures.map((f) => [f.id, f.amount, f.paymentRef])).toEqual([
      [facture.id, 150, "W1"],
      [facture.id, 250, "W2"],
    ]);
    expect(factures.every((f) => !("invoice" in f))).toBe(true);
    expect(factures[0].status).toBe("PAID");
  });
});

describe("developperEncaissements — plus de 5 000 factures", () => {
  it("lit les paiements de TOUTES les factures, lot après lot (5 001 factures, un acompte chacune)", async () => {
    const { contrat } = await base();
    const total = 5001;
    const morceau = 1000;
    for (let debut = 0; debut < total; debut += morceau) {
      const n = Math.min(morceau, total - debut);
      const lignes = Array.from({ length: n }, (_, k) => ({
        contractId: contrat.id,
        periodMonth: 1,
        periodYear: 3000 + debut + k,
        amount: 500,
        dueDate: jour(1),
        status: "PENDING" as const,
        amountPaid: 100,
      }));
      const creees = await testDb.insert(invoices).values(lignes).returning({ id: invoices.id, periodYear: invoices.periodYear });
      await testDb.insert(invoicePayments).values(
        creees.map((f: { id: string; periodYear: number }) => ({ invoiceId: f.id, amount: f.periodYear - 2999, paidAt: jour(2), paymentMethod: "CASH" as const })),
      );
    }
    const toutes = await testDb.select().from(invoices);
    expect(toutes).toHaveLength(total);

    const developpees = (await developperFactures(toutes)) as (typeof toutes)[number][];

    // Une facture « en attente » sans paiement lu disparaîtrait : leur nombre dit si chaque lot a bien été lu.
    expect(developpees).toHaveLength(total);
    const parAnnee = new Map(developpees.map((f) => [f.periodYear, f.amount]));
    expect(parAnnee.size).toBe(total);
    for (const [annee, montant] of parAnnee) expect(montant).toBe(annee - 2999);
  }, 120_000);
});
