import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { agencySettings, expenses, invoicePayments } from "../db/schema";
import { authHeader, createContract, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de fiscal.controller.ts (synthèse fiscale annuelle, Grand Livre, FEC, SYSCOHADA).
 * 264 mutations du contrôleur ont été jouées contre les quatre fichiers de test existants : 124 survivaient.
 * Ce fichier en tue 116 ; les 8 autres n'ont aucun effet observable.
 *
 * Les exports sont comparés EN ENTIER à un contenu attendu, calculé à la main à partir des données du fichier : un en-tête, un
 * libellé de compte, un numéro de compte, un ordre débit/crédit, un format de date ou un nom de fichier qui change fait échouer
 * le test, là où les tests existants cherchaient seulement quelques fragments.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - le filtre de LECTURE des factures encaissées (`encaisseeDansLAnnee` : les paiements « de toutes factures », `factureEncaissee`) :
 *    c'est une optimisation, le tri par date se refait ensuite encaissement par encaissement. Lire plus de factures ne change rien :
 *    une facture non soldée sans paiement ne produit aucun encaissement ;
 *  - `fecEscapeText` sur le libellé d'un compte du FEC : ces libellés sont des constantes, qui ne commencent jamais par un caractère
 *    de formule ni ne contiennent de tabulation ;
 *  - l'arrondi du total débit, celui du total crédit ou celui du solde dans la BALANCE SYSCOHADA, pris isolément : les deux autres
 *    suffisent (deux montants arrondis au centime et égaux sont strictement égaux, leur différence est exactement zéro) ;
 *  - le tri des devises du « Total général » : les comptes sont déjà parcourus par numéro puis par devise, et tout mouvement passe
 *    par le compte banque, donc l'ordre d'insertion est déjà l'ordre alphabétique ;
 *  - l'échange du débit et du crédit du « Total général » : en partie double, les deux totaux sont toujours égaux.
 *
 * Aujourd'hui (horloge figée) : 20 septembre 2026.
 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 8, 20));
});
afterEach(() => vi.useRealTimers());

const ENTREPRISE = { subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", subscriptionEndsAt: new Date(2030, 0, 1) } as const;
type Manager = Awaited<ReturnType<typeof createManager>>;

const get = (manager: Manager, url: string) => request(app).get(url).set(authHeader(tokenFor(manager)));
/** Le FEC part en ISO-8859-1 : on récupère les octets, puis on les décode comme un logiciel comptable le ferait. */
const getFec = (manager: Manager, url: string) =>
  request(app)
    .get(url)
    .set(authHeader(tokenFor(manager)))
    .buffer(true)
    .parse((response, callback) => {
      const morceaux: Buffer[] = [];
      response.on("data", (m: Buffer) => morceaux.push(m));
      response.on("end", () => callback(null, Buffer.concat(morceaux)));
    });

const depense = (propertyId: string, id: string, category: string, title: string, amount: number, expenseDate: Date, currency = "EUR") =>
  testDb.insert(expenses).values({ id, propertyId, category, title, amount, currency, expenseDate });

/**
 * Une agence Entreprise avec deux biens (l'un en euros, l'autre en francs CFA), deux loyers et six dépenses, une par compte
 * comptable (cinq catégories connues et une inconnue, rangée au compte « divers »). Une AUTRE agence, avec un loyer, une dépense
 * et son propre SIRET, sert à vérifier qu'aucune de ses écritures ne remonte.
 */
async function agence() {
  const autre = await createManager(ENTREPRISE);
  await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Autre agence", siretOrId: "999 888 777 66655" });
  const bienAutre = await createProperty(autre.id, { title: "Bien étranger" });
  const contratAutre = await createContract(bienAutre.id, (await createTenant(autre.id)).id);
  await createInvoice(contratAutre.id, { id: "fac-autre", amount: 9000, periodMonth: 3, status: "PAID", paidAt: new Date(2026, 2, 5) });
  await depense(bienAutre.id, "dep-autre", "TAX", "Taxe étrangère", 777, new Date(2026, 2, 10));

  const manager = await createManager(ENTREPRISE);
  await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Mon agence", siretOrId: "123 456 789 01234" });
  const villa = await createProperty(manager.id, { title: "Villa Ngor", currency: "EUR" });
  const atelier = await createProperty(manager.id, { title: "Atelier Plateau", currency: "XOF" });
  const awa = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow" });
  const moussa = await createTenant(manager.id, { firstName: "Moussa", lastName: "Fall" });
  const contratVilla = await createContract(villa.id, awa.id, { currency: "EUR" });
  const contratAtelier = await createContract(atelier.id, moussa.id, { currency: "XOF" });
  await createInvoice(contratVilla.id, { id: "fac-0001", amount: 500, currency: "EUR", periodMonth: 3, status: "PAID", paidAt: new Date(2026, 2, 5) });
  await createInvoice(contratAtelier.id, { id: "fac-0002", amount: 250000, currency: "XOF", periodMonth: 4, status: "PAID", paidAt: new Date(2026, 3, 10) });
  await depense(villa.id, "dep-0001", "MAINTENANCE", "Plomberie", 200, new Date(2026, 1, 1));
  await depense(villa.id, "dep-0002", "TAX", "Taxe foncière", 150, new Date(2026, 2, 10));
  await depense(atelier.id, "dep-0003", "INSURANCE", "Assurance", 30000, new Date(2026, 4, 2), "XOF");
  await depense(villa.id, "dep-0004", "SYNDIC", "Syndic", 80, new Date(2026, 5, 15));
  await depense(atelier.id, "dep-0005", "OTHER", "Divers", 12000, new Date(2026, 6, 20), "XOF");
  await depense(villa.id, "dep-0006", "LEGAL", "Frais d'huissier", 60, new Date(2026, 7, 1));
  return { manager, villa, atelier, contratVilla, contratAtelier, autre };
}

describe("GET /api/fiscal/synthese — contenu complet", () => {
  it("ventile revenus, dépenses, catégories et biens, par mois et par devise, sans rien d'une autre agence", async () => {
    const { manager } = await agence();

    const res = await get(manager, "/api/fiscal/synthese?year=2026");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      year: 2026,
      availableYears: [2026],
      totalRevenueByCurrency: { EUR: 500, XOF: 250000 },
      totalExpensesByCurrency: { EUR: 490, XOF: 42000 },
      netResultByCurrency: { EUR: 10, XOF: 208000 },
      revenueByMonth: { "2026-03": { EUR: 500 }, "2026-04": { XOF: 250000 } },
      expensesByMonth: {
        "2026-02": { EUR: 200 },
        "2026-03": { EUR: 150 },
        "2026-05": { XOF: 30000 },
        "2026-06": { EUR: 80 },
        "2026-07": { XOF: 12000 },
        "2026-08": { EUR: 60 },
      },
      expensesByCategory: {
        MAINTENANCE: { EUR: 200 },
        TAX: { EUR: 150 },
        INSURANCE: { XOF: 30000 },
        SYNDIC: { EUR: 80 },
        OTHER: { XOF: 12000 },
        LEGAL: { EUR: 60 },
      },
      bilanParBien: [
        { propertyId: expect.any(String), propertyTitle: "Atelier Plateau", currency: "XOF", revenue: 250000, expense: 42000, net: 208000 },
        { propertyId: expect.any(String), propertyTitle: "Villa Ngor", currency: "EUR", revenue: 500, expense: 490, net: 10 },
      ],
    });
  });

  it.each([
    { year: "2000", statut: 200 },
    { year: "1999", statut: 400 },
    { year: "2100", statut: 200 },
    { year: "2101", statut: 400 },
    { year: "2026.5", statut: 400 },
  ])("répond $statut pour l'année $year", async ({ year, statut }) => {
    const manager = await createManager(ENTREPRISE);
    expect((await get(manager, `/api/fiscal/synthese?year=${year}`)).status).toBe(statut);
  });

  it("additionne les encaissements et les dépenses d'un même mois, et arrondit chaque total au centime", async () => {
    const manager = await createManager(ENTREPRISE);
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    const contrat = await createContract(bien.id, (await createTenant(manager.id)).id);
    // 10,10 + 20,20 = 30,299999999999997 et 0,1 + 0,2 = 0,30000000000000004 en virgule flottante.
    await createInvoice(contrat.id, { amount: 10.1, periodMonth: 1, status: "PAID", paidAt: new Date(2026, 5, 3) });
    await createInvoice(contrat.id, { amount: 20.2, periodMonth: 2, status: "PAID", paidAt: new Date(2026, 5, 4) });
    await depense(bien.id, "dep-a", "TAX", "Taxe A", 0.1, new Date(2026, 5, 5));
    await depense(bien.id, "dep-b", "TAX", "Taxe B", 0.2, new Date(2026, 5, 6));

    const res = await get(manager, "/api/fiscal/synthese?year=2026");

    expect(res.body.totalRevenueByCurrency).toEqual({ EUR: 30.3 });
    expect(res.body.totalExpensesByCurrency).toEqual({ EUR: 0.3 });
    expect(res.body.netResultByCurrency).toEqual({ EUR: 30 });
    expect(res.body.revenueByMonth).toEqual({ "2026-06": { EUR: 30.3 } });
    expect(res.body.expensesByMonth).toEqual({ "2026-06": { EUR: 0.3 } });
    expect(res.body.expensesByCategory).toEqual({ TAX: { EUR: 0.3 } });
    expect(res.body.bilanParBien).toEqual([{ propertyId: bien.id, propertyTitle: "Villa Ngor", currency: "EUR", revenue: 30.3, expense: 0.3, net: 30 }]);
  });

  it("classe les biens par titre, puis les devises d'un même bien par ordre alphabétique", async () => {
    const manager = await createManager(ENTREPRISE);
    const mixte = await createProperty(manager.id, { title: "Villa Mixte" });
    const ancien = await createProperty(manager.id, { title: "Ancien Hôtel" });
    const contrat = await createContract(mixte.id, (await createTenant(manager.id)).id);
    const contratAncien = await createContract(ancien.id, (await createTenant(manager.id)).id);
    // Insérés « à l'envers » : XOF avant EUR, « Villa » avant « Ancien ».
    await createInvoice(contrat.id, { amount: 1000, currency: "XOF", periodMonth: 1, status: "PAID", paidAt: new Date(2026, 0, 10) });
    await createInvoice(contrat.id, { amount: 10, currency: "EUR", periodMonth: 2, status: "PAID", paidAt: new Date(2026, 1, 10) });
    await createInvoice(contratAncien.id, { amount: 5, currency: "EUR", periodMonth: 3, status: "PAID", paidAt: new Date(2026, 2, 10) });

    const res = await get(manager, "/api/fiscal/synthese?year=2026");

    expect(res.body.bilanParBien.map((b: { propertyTitle: string; currency: string }) => `${b.propertyTitle}/${b.currency}`)).toEqual([
      "Ancien Hôtel/EUR",
      "Villa Mixte/EUR",
      "Villa Mixte/XOF",
    ]);
  });

  it("ne propose que les années où il y a eu un encaissement ou une dépense, pour cette agence seule", async () => {
    const autre = await createManager(ENTREPRISE);
    const bienAutre = await createProperty(autre.id);
    const contratAutre = await createContract(bienAutre.id, (await createTenant(autre.id)).id);
    const factureAutre = await createInvoice(contratAutre.id, { periodMonth: 1, status: "PAID", paidAt: new Date(2019, 0, 10) });
    await testDb.insert(invoicePayments).values({ invoiceId: factureAutre.id, amount: 100, paidAt: new Date(2018, 0, 10), paymentMethod: "CASH" });
    await depense(bienAutre.id, "dep-autre", "TAX", "Taxe étrangère", 50, new Date(2017, 0, 10));

    const manager = await createManager(ENTREPRISE);
    const bien = await createProperty(manager.id);
    const contrat = await createContract(bien.id, (await createTenant(manager.id)).id);
    // Facture non soldée, échue en 2024 : aucun argent reçu, donc aucune année à proposer.
    await createInvoice(contrat.id, { periodMonth: 1, status: "PENDING", dueDate: new Date(2024, 0, 10) });
    // Soldée d'un coup, encaissée en 2025 pour une échéance de 2024 : seule l'année d'ENCAISSEMENT compte.
    await createInvoice(contrat.id, { periodMonth: 2, status: "PAID", dueDate: new Date(2024, 1, 10), paidAt: new Date(2025, 1, 10) });
    // Réglée en deux fois en 2023 (la facture porte la date du dernier règlement SAISI, ici 2022) : seules les années des règlements comptent.
    const scindee = await createInvoice(contrat.id, { periodMonth: 3, status: "PAID", paidAt: new Date(2022, 2, 10) });
    await testDb.insert(invoicePayments).values({ invoiceId: scindee.id, amount: 100, paidAt: new Date(2023, 2, 10), paymentMethod: "CASH" });
    await testDb.insert(invoicePayments).values({ invoiceId: scindee.id, amount: 100, paidAt: new Date(2023, 5, 10), paymentMethod: "CASH" });
    await depense(bien.id, "dep-2021", "TAX", "Taxe 2021", 50, new Date(2021, 0, 10));

    const res = await get(manager, "/api/fiscal/synthese?year=2026");

    expect(res.body.availableYears).toEqual([2026, 2025, 2023, 2021]);
  });
});

describe("GET /api/fiscal/grand-livre — contenu complet", () => {
  it("exporte le journal chronologique, entièrement, avec un solde cumulé par devise", async () => {
    const { manager } = await agence();

    const res = await get(manager, "/api/fiscal/grand-livre?year=2026");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="grand-livre-2026.csv"');
    expect(res.text).toBe(
      [
        "﻿Grand Livre 2026",
        "",
        "Date;Bien;Type;Catégorie;Libellé;Recette;Dépense;Devise;Solde cumulé",
        '01/02/2026;"Villa Ngor";Dépense;"MAINTENANCE";"Plomberie";;200,00;EUR;-200,00',
        '05/03/2026;"Villa Ngor";Recette;"Loyer";"Loyer 3/2026 - Awa Sow";500,00;;EUR;300,00',
        '10/03/2026;"Villa Ngor";Dépense;"TAX";"Taxe foncière";;150,00;EUR;150,00',
        '10/04/2026;"Atelier Plateau";Recette;"Loyer";"Loyer 4/2026 - Moussa Fall";250000,00;;XOF;250000,00',
        '02/05/2026;"Atelier Plateau";Dépense;"INSURANCE";"Assurance";;30000,00;XOF;220000,00',
        '15/06/2026;"Villa Ngor";Dépense;"SYNDIC";"Syndic";;80,00;EUR;70,00',
        '20/07/2026;"Atelier Plateau";Dépense;"OTHER";"Divers";;12000,00;XOF;208000,00',
        '01/08/2026;"Villa Ngor";Dépense;"LEGAL";"Frais d\'huissier";;60,00;EUR;10,00',
      ].join("\n")
    );
  });

  it("neutralise aussi une catégorie qui ressemble à une formule", async () => {
    const manager = await createManager(ENTREPRISE);
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    await depense(bien.id, "dep-x", "@SUM(1+1)", "Dépense", 10, new Date(2026, 0, 5));

    const res = await get(manager, "/api/fiscal/grand-livre?year=2026");

    expect(res.text).toContain(`;"'@SUM(1+1)";`);
  });

  it("n'annonce « Aucune écriture » que pour un exercice vide", async () => {
    const manager = await createManager(ENTREPRISE);
    const vide = await get(manager, "/api/fiscal/grand-livre?year=2026");
    expect(vide.text).toBe("﻿Grand Livre 2026\n\nDate;Bien;Type;Catégorie;Libellé;Recette;Dépense;Devise;Solde cumulé\nAucune écriture pour cet exercice");
  });
});

/** Une ligne FEC : dix-huit colonnes séparées par une tabulation. */
const ligneFec = (num: string, date: string, compte: string, libelleCompte: string, piece: string, libelle: string, debit: string, credit: string) =>
  ["BQ", "Journal de banque", num, date, compte, libelleCompte, "", "", piece, date, libelle, debit, credit, "", "", date, "", ""].join("\t");

describe("GET /api/fiscal/fec — contenu complet", () => {
  it("exporte les écritures en partie double, entièrement, sous le nom SIREN + FEC + année", async () => {
    const { manager } = await agence();

    const res = await getFec(manager, "/api/fiscal/fec?year=2026");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=iso-8859-1");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="123456789FEC20261231.txt"');
    const banque = (num: string, date: string, piece: string, libelle: string, debit: string, credit: string) =>
      ligneFec(num, date, "512000", "Banque", piece, libelle, debit, credit);
    expect((res.body as Buffer).toString("latin1")).toBe(
      [
        [
          "JournalCode", "JournalLib", "EcritureNum", "EcritureDate", "CompteNum", "CompteLib", "CompAuxNum", "CompAuxLib", "PieceRef",
          "PieceDate", "EcritureLib", "Debit", "Credit", "EcritureLet", "DateLet", "ValidDate", "Montantdevise", "Idevise",
        ].join("\t"),
        ligneFec("000001", "20260201", "615500", "Entretien et réparations", "dep-0001", "Plomberie (Villa Ngor)", "200.00", "0.00"),
        banque("000001", "20260201", "dep-0001", "Plomberie (Villa Ngor)", "0.00", "200.00"),
        banque("000002", "20260305", "fac-0001", "Loyer 3/2026 - Awa Sow (Villa Ngor)", "500.00", "0.00"),
        ligneFec("000002", "20260305", "706100", "Loyers et produits de gestion locative", "fac-0001", "Loyer 3/2026 - Awa Sow (Villa Ngor)", "0.00", "500.00"),
        ligneFec("000003", "20260310", "635100", "Impôts, taxes et versements assimilés", "dep-0002", "Taxe foncière (Villa Ngor)", "150.00", "0.00"),
        banque("000003", "20260310", "dep-0002", "Taxe foncière (Villa Ngor)", "0.00", "150.00"),
        banque("000004", "20260410", "fac-0002", "Loyer 4/2026 - Moussa Fall (Atelier Plateau)", "250000.00", "0.00"),
        ligneFec("000004", "20260410", "706100", "Loyers et produits de gestion locative", "fac-0002", "Loyer 4/2026 - Moussa Fall (Atelier Plateau)", "0.00", "250000.00"),
        ligneFec("000005", "20260502", "616100", "Primes d'assurances", "dep-0003", "Assurance (Atelier Plateau)", "30000.00", "0.00"),
        banque("000005", "20260502", "dep-0003", "Assurance (Atelier Plateau)", "0.00", "30000.00"),
        ligneFec("000006", "20260615", "622600", "Honoraires (syndic)", "dep-0004", "Syndic (Villa Ngor)", "80.00", "0.00"),
        banque("000006", "20260615", "dep-0004", "Syndic (Villa Ngor)", "0.00", "80.00"),
        ligneFec("000007", "20260720", "628000", "Charges diverses de gestion courante", "dep-0005", "Divers (Atelier Plateau)", "12000.00", "0.00"),
        banque("000007", "20260720", "dep-0005", "Divers (Atelier Plateau)", "0.00", "12000.00"),
        ligneFec("000008", "20260801", "628000", "Charges diverses de gestion courante", "dep-0006", "Frais d'huissier (Villa Ngor)", "60.00", "0.00"),
        banque("000008", "20260801", "dep-0006", "Frais d'huissier (Villa Ngor)", "0.00", "60.00"),
      ].join("\n")
    );
  });

  it.each([
    { siret: "123 456 789 01234", attendu: "123456789" },
    { siret: "123456789", attendu: "123456789" },
    { siret: "FR 123-456-789", attendu: "123456789" },
    { siret: "12345678", attendu: "000000000" },
    { siret: "sans chiffre", attendu: "000000000" },
    { siret: null, attendu: "000000000" },
  ])("nomme le fichier d'après le SIREN : « $siret » donne $attendu", async ({ siret, attendu }) => {
    // Les réglages d'une AUTRE agence existent déjà : ils ne doivent jamais servir.
    const autre = await createManager(ENTREPRISE);
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Autre agence", siretOrId: "999 888 777 66655" });
    const manager = await createManager(ENTREPRISE);
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Mon agence", siretOrId: siret });

    const res = await getFec(manager, "/api/fiscal/fec?year=2026");

    expect(res.headers["content-disposition"]).toBe(`attachment; filename="${attendu}FEC20261231.txt"`);
  });

  it("nomme le fichier avec des zéros quand l'agence n'a aucun réglage, et avec l'année demandée", async () => {
    const autre = await createManager(ENTREPRISE);
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Autre agence", siretOrId: "999 888 777 66655" });
    const manager = await createManager(ENTREPRISE);

    const res = await getFec(manager, "/api/fiscal/fec?year=2025");

    expect(res.headers["content-disposition"]).toBe('attachment; filename="000000000FEC20251231.txt"');
  });

  it("neutralise une pièce ou un libellé qui ressemblent à une formule", async () => {
    const manager = await createManager(ENTREPRISE);
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    await depense(bien.id, "=cmd", "MAINTENANCE", "+Titre", 10, new Date(2026, 0, 5));

    const res = await getFec(manager, "/api/fiscal/fec?year=2026");

    const lignes = (res.body as Buffer).toString("latin1").split("\n");
    const colonnes = lignes[1].split("\t");
    expect(colonnes[8]).toBe("'=cmd");
    expect(colonnes[10]).toBe("'+Titre (Villa Ngor)");
  });
});

const OHADA_AVERTISSEMENT =
  "ATTENTION : plan comptable provisoire, non validé par un expert-comptable agréé OHADA — à faire vérifier avant tout usage réglementaire ou déclaratif.";

describe("GET /api/fiscal/syscohada — contenu complet", () => {
  it("exporte le journal, le grand livre par compte et la balance, entièrement", async () => {
    const { manager } = await agence();

    const res = await get(manager, "/api/fiscal/syscohada?year=2026");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="syscohada-2026.csv"');
    const BANQUE = "Banques";
    const LOYERS = "Loyers et produits de gestion locative";
    expect(res.text).toBe(
      [
        "﻿Export comptable SYSCOHADA - Exercice 2026",
        OHADA_AVERTISSEMENT,
        "",
        "JOURNAL",
        "Date;Compte;Libellé compte;Pièce;Libellé écriture;Débit;Crédit;Devise",
        '01/02/2026;624000;"Entretien, réparations et maintenance";"dep-0001";"Plomberie (Villa Ngor)";200,00;;EUR',
        `01/02/2026;521000;"${BANQUE}";"dep-0001";"Plomberie (Villa Ngor)";;200,00;EUR`,
        `05/03/2026;521000;"${BANQUE}";"fac-0001";"Loyer 3/2026 - Awa Sow (Villa Ngor)";500,00;;EUR`,
        `05/03/2026;706000;"${LOYERS}";"fac-0001";"Loyer 3/2026 - Awa Sow (Villa Ngor)";;500,00;EUR`,
        '10/03/2026;645000;"Impôts et taxes";"dep-0002";"Taxe foncière (Villa Ngor)";150,00;;EUR',
        `10/03/2026;521000;"${BANQUE}";"dep-0002";"Taxe foncière (Villa Ngor)";;150,00;EUR`,
        `10/04/2026;521000;"${BANQUE}";"fac-0002";"Loyer 4/2026 - Moussa Fall (Atelier Plateau)";250000,00;;XOF`,
        `10/04/2026;706000;"${LOYERS}";"fac-0002";"Loyer 4/2026 - Moussa Fall (Atelier Plateau)";;250000,00;XOF`,
        `02/05/2026;625000;"Primes d'assurance";"dep-0003";"Assurance (Atelier Plateau)";30000,00;;XOF`,
        `02/05/2026;521000;"${BANQUE}";"dep-0003";"Assurance (Atelier Plateau)";;30000,00;XOF`,
        '15/06/2026;632000;"Rémunérations d\'intermédiaires et honoraires";"dep-0004";"Syndic (Villa Ngor)";80,00;;EUR',
        `15/06/2026;521000;"${BANQUE}";"dep-0004";"Syndic (Villa Ngor)";;80,00;EUR`,
        '20/07/2026;658000;"Charges diverses";"dep-0005";"Divers (Atelier Plateau)";12000,00;;XOF',
        `20/07/2026;521000;"${BANQUE}";"dep-0005";"Divers (Atelier Plateau)";;12000,00;XOF`,
        '01/08/2026;658000;"Charges diverses";"dep-0006";"Frais d\'huissier (Villa Ngor)";60,00;;EUR',
        `01/08/2026;521000;"${BANQUE}";"dep-0006";"Frais d'huissier (Villa Ngor)";;60,00;EUR`,
        "",
        "GRAND LIVRE (par compte)",
        "Compte;Libellé compte;Devise;Date;Pièce;Libellé écriture;Débit;Crédit;Solde",
        // 521000 en euros : -200, 300, 150, 70, 10
        `521000;"${BANQUE}";EUR;01/02/2026;"dep-0001";"Plomberie (Villa Ngor)";;200,00;-200,00`,
        `521000;"${BANQUE}";EUR;05/03/2026;"fac-0001";"Loyer 3/2026 - Awa Sow (Villa Ngor)";500,00;;300,00`,
        `521000;"${BANQUE}";EUR;10/03/2026;"dep-0002";"Taxe foncière (Villa Ngor)";;150,00;150,00`,
        `521000;"${BANQUE}";EUR;15/06/2026;"dep-0004";"Syndic (Villa Ngor)";;80,00;70,00`,
        `521000;"${BANQUE}";EUR;01/08/2026;"dep-0006";"Frais d'huissier (Villa Ngor)";;60,00;10,00`,
        ";;;;;Total 521000;500,00;490,00;10,00",
        // 521000 en francs CFA : 250000, 220000, 208000
        `521000;"${BANQUE}";XOF;10/04/2026;"fac-0002";"Loyer 4/2026 - Moussa Fall (Atelier Plateau)";250000,00;;250000,00`,
        `521000;"${BANQUE}";XOF;02/05/2026;"dep-0003";"Assurance (Atelier Plateau)";;30000,00;220000,00`,
        `521000;"${BANQUE}";XOF;20/07/2026;"dep-0005";"Divers (Atelier Plateau)";;12000,00;208000,00`,
        ";;;;;Total 521000;250000,00;42000,00;208000,00",
        '624000;"Entretien, réparations et maintenance";EUR;01/02/2026;"dep-0001";"Plomberie (Villa Ngor)";200,00;;200,00',
        ";;;;;Total 624000;200,00;0,00;200,00",
        `625000;"Primes d'assurance";XOF;02/05/2026;"dep-0003";"Assurance (Atelier Plateau)";30000,00;;30000,00`,
        ";;;;;Total 625000;30000,00;0,00;30000,00",
        '632000;"Rémunérations d\'intermédiaires et honoraires";EUR;15/06/2026;"dep-0004";"Syndic (Villa Ngor)";80,00;;80,00',
        ";;;;;Total 632000;80,00;0,00;80,00",
        '645000;"Impôts et taxes";EUR;10/03/2026;"dep-0002";"Taxe foncière (Villa Ngor)";150,00;;150,00',
        ";;;;;Total 645000;150,00;0,00;150,00",
        `658000;"Charges diverses";EUR;01/08/2026;"dep-0006";"Frais d'huissier (Villa Ngor)";60,00;;60,00`,
        ";;;;;Total 658000;60,00;0,00;60,00",
        '658000;"Charges diverses";XOF;20/07/2026;"dep-0005";"Divers (Atelier Plateau)";12000,00;;12000,00',
        ";;;;;Total 658000;12000,00;0,00;12000,00",
        `706000;"${LOYERS}";EUR;05/03/2026;"fac-0001";"Loyer 3/2026 - Awa Sow (Villa Ngor)";;500,00;-500,00`,
        ";;;;;Total 706000;0,00;500,00;-500,00",
        `706000;"${LOYERS}";XOF;10/04/2026;"fac-0002";"Loyer 4/2026 - Moussa Fall (Atelier Plateau)";;250000,00;-250000,00`,
        ";;;;;Total 706000;0,00;250000,00;-250000,00",
        "",
        "BALANCE GÉNÉRALE",
        "Compte;Libellé compte;Devise;Total Débit;Total Crédit;Solde Débiteur;Solde Créditeur",
        `521000;"${BANQUE}";EUR;500,00;490,00;10,00;`,
        `521000;"${BANQUE}";XOF;250000,00;42000,00;208000,00;`,
        '624000;"Entretien, réparations et maintenance";EUR;200,00;0,00;200,00;',
        `625000;"Primes d'assurance";XOF;30000,00;0,00;30000,00;`,
        '632000;"Rémunérations d\'intermédiaires et honoraires";EUR;80,00;0,00;80,00;',
        '645000;"Impôts et taxes";EUR;150,00;0,00;150,00;',
        '658000;"Charges diverses";EUR;60,00;0,00;60,00;',
        '658000;"Charges diverses";XOF;12000,00;0,00;12000,00;',
        `706000;"${LOYERS}";EUR;0,00;500,00;;500,00`,
        `706000;"${LOYERS}";XOF;0,00;250000,00;;250000,00`,
        "",
        ";Total général EUR;;990,00;990,00;;",
        ";Total général XOF;;292000,00;292000,00;;",
      ].join("\n")
    );
  });

  it("neutralise une pièce et un libellé qui ressemblent à une formule", async () => {
    const manager = await createManager(ENTREPRISE);
    const bien = await createProperty(manager.id, { title: "Villa Ngor" });
    await depense(bien.id, "=cmd", "MAINTENANCE", "+Titre", 10, new Date(2026, 0, 5));

    const res = await get(manager, "/api/fiscal/syscohada?year=2026");

    expect(res.text).toContain(`;"'=cmd";"'+Titre (Villa Ngor)";`);
  });
});
