import { and, eq, exists, gte, lte, notExists, or, sql } from "drizzle-orm";
import { Request, Response } from "express";
import { z } from "zod";
import { db } from "../db/client";
import { agencySettings, contracts, expenses, invoicePayments, invoices, properties, tenants } from "../db/schema";
import { developperEncaissements, factureEncaissee } from "../services/encaissements.service";
import { asyncHandler } from "../utils/asyncHandler";
import { csvEscape, csvMontant, CSV_BOM, fecEscapeText, fecMontant, versLatin1Fec } from "../utils/csv";
import { arrondir } from "../utils/montants";

/**
 * Module "Bilan Fiscal & Comptabilité" : synthèse annuelle (revenus/dépenses
 * par mois, ventilation par catégorie, bilan par bien) et export "Grand
 * Livre" (journal comptable chronologique de l'exercice), tous deux scopés
 * au gestionnaire connecté et à une année civile donnée.
 *
 * Choix délibéré de périmètre : contrairement au futur module "CRG"
 * (compte-rendu de gestion propriétaire, chantier séparé), rien ici ne
 * calcule de commission d'agence ni de reversement propriétaire — le bilan
 * par bien reste du point de vue du gestionnaire (revenus encaissés moins
 * charges), pas du propriétaire.
 *
 * Base de comptabilisation ("cash basis", cohérent avec exportFinancialReport
 * dans expense.controller.ts) : une facture compte l'année où elle a été
 * RÉELLEMENT ENCAISSÉE (paidAt), pas l'année de la période louée
 * (periodMonth/periodYear) ni de l'échéance (dueDate) — c'est la date qui
 * fait foi pour une déclaration de revenus fonciers en France (régime des
 * encaissements-décaissements). paidAt est normalement toujours renseigné
 * pour une facture PAID ; on retombe sur dueDate par précaution seulement.
 */
const yearQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

function yearBounds(year: number) {
  return {
    start: new Date(year, 0, 1, 0, 0, 0, 0),
    end: new Date(year, 11, 31, 23, 59, 59, 999),
  };
}

/**
 * Colonnes réellement lues par les rapports : le nom du locataire et le titre du bien. Le bail (clauses, deux images de signature
 * de plusieurs centaines de Ko) et la fiche locataire entière n'ont aucune raison d'être chargés pour un total ou un libellé.
 */
type PaidInvoiceRow = {
  invoice: typeof invoices.$inferSelect;
  tenant: Pick<typeof tenants.$inferSelect, "firstName" | "lastName">;
  property: Pick<typeof properties.$inferSelect, "id" | "title">;
};
type ExpenseRow = { expense: typeof expenses.$inferSelect; property: Pick<typeof properties.$inferSelect, "id" | "title"> };

/**
 * Ne garde, côté base, que les factures susceptibles d'avoir un encaissement dans l'année : un paiement daté de l'année, ou (facture
 * réglée d'un coup) une date d'encaissement dans l'année. Sans cela, chaque bilan relisait TOUT l'historique du gestionnaire pour n'en
 * garder qu'une année : 18 000 factures (300 biens, 5 ans) coûtaient 1,6 s à chaque requête, et ce coût grandissait chaque année.
 * Le filtre exact reste fait ensuite, ligne par ligne, sur la date de chaque encaissement : celui-ci n'écarte que ce qui ne peut pas compter.
 */
export function encaisseeDansLAnnee(start: Date, end: Date) {
  return or(
    exists(
      db
        .select({ un: sql`1` })
        .from(invoicePayments)
        .where(and(eq(invoicePayments.invoiceId, invoices.id), gte(invoicePayments.paidAt, start), lte(invoicePayments.paidAt, end)))
    ),
    // Les dates sont passées en TEXTE ISO : dans un gabarit `sql`, drizzle ne convertit pas un objet Date, et le pilote postgres-js
    // (réglé par drizzle pour ne rien sérialiser lui-même) échoue alors à l'envoyer (« Received an instance of Date »). PGlite, lui,
    // l'accepte : les tests ne le voyaient pas. Une condition sur une COLONNE (gte, lte) convertit, elle, la date correctement.
    and(
      sql`coalesce(${invoices.paidAt}, ${invoices.dueDate}) >= ${start.toISOString()}`,
      sql`coalesce(${invoices.paidAt}, ${invoices.dueDate}) <= ${end.toISOString()}`
    )
  );
}

async function loadYearData(managerId: string, year: number) {
  const { start, end } = yearBounds(year);

  // On ne peut pas filtrer paidAt directement en SQL de façon fiable ici :
  // paidAt est nullable (une facture PAID sans paidAt renseigné retombe sur
  // dueDate, voir le commentaire de tête) — le filtre est donc appliqué en
  // mémoire après avoir choisi la bonne date par ligne, exactement comme
  // exportFinancialReport (expense.controller.ts) le fait déjà.
  const [paidInvoiceRows, expenseRows] = await Promise.all([
    db
      .select({
        invoice: invoices,
        tenant: { firstName: tenants.firstName, lastName: tenants.lastName },
        property: { id: properties.id, title: properties.title },
      })
      .from(invoices)
      .innerJoin(contracts, eq(invoices.contractId, contracts.id))
      .innerJoin(tenants, eq(contracts.tenantId, tenants.id))
      .innerJoin(properties, eq(contracts.propertyId, properties.id))
      .where(and(factureEncaissee, eq(properties.managerId, managerId), encaisseeDansLAnnee(start, end))),
    db
      .select({ expense: expenses, property: { id: properties.id, title: properties.title } })
      .from(expenses)
      .innerJoin(properties, eq(expenses.propertyId, properties.id))
      .where(and(eq(properties.managerId, managerId), gte(expenses.expenseDate, start), lte(expenses.expenseDate, end))),
  ]);

  const invoiceDate = (r: PaidInvoiceRow) => new Date(r.invoice.paidAt ?? r.invoice.dueDate);
  // Une ligne par ENCAISSEMENT (voir encaissements.service.ts) : une facture
  // réglée en plusieurs fois compte à la date et pour le montant de chaque paiement.
  const filteredInvoices = (await developperEncaissements(paidInvoiceRows as PaidInvoiceRow[])).filter((r) => {
    const d = invoiceDate(r);
    return d >= start && d <= end;
  });

  return { filteredInvoices, filteredExpenses: expenseRows as ExpenseRow[], invoiceDate };
}

/**
 * Années pour lesquelles le gestionnaire a au moins une facture payée ou une
 * dépense, pour peupler un sélecteur d'année côté frontend — sans jamais le
 * laisser vide même si le gestionnaire n'a encore aucune donnée sur l'année
 * en cours.
 */
async function availableYears(managerId: string): Promise<number[]> {
  // Les années seules sont lues (DISTINCT), pas les lignes : un sélecteur d'année n'a pas à relire tout l'historique.
  const anneeFacture = sql<number>`extract(year from coalesce(${invoices.paidAt}, ${invoices.dueDate}))::int`;
  const anneePaiement = sql<number>`extract(year from ${invoicePayments.paidAt})::int`;
  const anneeDepense = sql<number>`extract(year from ${expenses.expenseDate})::int`;
  const [anneesFactures, anneesPaiements, anneesDepenses] = await Promise.all([
    db
      // Facture réglée d'un coup, sans ligne de paiement : un seul encaissement, à sa date (les autres comptent à la date de CHAQUE paiement).
      .selectDistinct({ annee: anneeFacture })
      .from(invoices)
      .innerJoin(contracts, eq(invoices.contractId, contracts.id))
      .innerJoin(properties, eq(contracts.propertyId, properties.id))
      .where(
        and(
          eq(invoices.status, "PAID"),
          eq(properties.managerId, managerId),
          notExists(db.select({ un: sql`1` }).from(invoicePayments).where(eq(invoicePayments.invoiceId, invoices.id)))
        )
      ),
    db
      .selectDistinct({ annee: anneePaiement })
      .from(invoicePayments)
      .innerJoin(invoices, eq(invoicePayments.invoiceId, invoices.id))
      .innerJoin(contracts, eq(invoices.contractId, contracts.id))
      .innerJoin(properties, eq(contracts.propertyId, properties.id))
      .where(eq(properties.managerId, managerId)),
    db
      .selectDistinct({ annee: anneeDepense })
      .from(expenses)
      .innerJoin(properties, eq(expenses.propertyId, properties.id))
      .where(eq(properties.managerId, managerId)),
  ]);

  const years = new Set<number>([new Date().getFullYear()]);
  for (const ligne of [...anneesFactures, ...anneesPaiements, ...anneesDepenses]) years.add(Number(ligne.annee));
  return Array.from(years).sort((x, y) => y - x);
}

export const getAnnualSynthesis = asyncHandler(async (req: Request, res: Response) => {
  const managerId = req.user!.userId;
  const { year: requestedYear } = yearQuerySchema.parse(req.query);
  const year = requestedYear ?? new Date().getFullYear();

  const { filteredInvoices, filteredExpenses, invoiceDate } = await loadYearData(managerId, year);

  // Plateforme multi-devises (EUR/XOF/...) : chaque total reste ventilé par
  // devise plutôt que sommé à travers des devises différentes, même
  // principe que dashboard.controller.ts / expense.controller.ts.
  const totalRevenueByCurrency: Record<string, number> = {};
  const revenueByMonth: Record<string, Record<string, number>> = {};
  for (const r of filteredInvoices) {
    const currency = r.invoice.currency || "EUR";
    totalRevenueByCurrency[currency] = (totalRevenueByCurrency[currency] ?? 0) + r.invoice.amount;
    const key = `${year}-${String(invoiceDate(r).getMonth() + 1).padStart(2, "0")}`;
    revenueByMonth[key] = revenueByMonth[key] ?? {};
    revenueByMonth[key][currency] = (revenueByMonth[key][currency] ?? 0) + r.invoice.amount;
  }

  const totalExpensesByCurrency: Record<string, number> = {};
  const expensesByMonth: Record<string, Record<string, number>> = {};
  const expensesByCategory: Record<string, Record<string, number>> = {};
  for (const r of filteredExpenses) {
    const currency = r.expense.currency || "EUR";
    totalExpensesByCurrency[currency] = (totalExpensesByCurrency[currency] ?? 0) + r.expense.amount;
    const key = `${year}-${String(new Date(r.expense.expenseDate).getMonth() + 1).padStart(2, "0")}`;
    expensesByMonth[key] = expensesByMonth[key] ?? {};
    expensesByMonth[key][currency] = (expensesByMonth[key][currency] ?? 0) + r.expense.amount;
    expensesByCategory[r.expense.category] = expensesByCategory[r.expense.category] ?? {};
    expensesByCategory[r.expense.category][currency] = (expensesByCategory[r.expense.category][currency] ?? 0) + r.expense.amount;
  }

  const netResultByCurrency: Record<string, number> = {};
  for (const currency of new Set([...Object.keys(totalRevenueByCurrency), ...Object.keys(totalExpensesByCurrency)])) {
    netResultByCurrency[currency] = arrondir((totalRevenueByCurrency[currency] ?? 0) - (totalExpensesByCurrency[currency] ?? 0));
  }
  // Les sommes de montants décimaux en virgule flottante laissent du bruit (10,10 + 20,20 = 30.299999999999997) :
  // on arrondit au centime les totaux avant de répondre (jamais les montants intermédiaires).
  const arrondirParDevise = (totaux: Record<string, number>) => Object.fromEntries(Object.entries(totaux).map(([devise, montant]) => [devise, arrondir(montant)]));
  const arrondirParCle = (groupes: Record<string, Record<string, number>>) => Object.fromEntries(Object.entries(groupes).map(([cle, parDevise]) => [cle, arrondirParDevise(parDevise)]));

  // Bilan par bien, ventilé par devise (une clé propertyId+devise, et non
  // simplement propertyId comme le résumé par bien de exportFinancialReport)
  // : un bien a en pratique une seule devise, mais une dépense peut en
  // théorie être saisie dans une autre devise que celle du bien — mélanger
  // les deux sous une même ligne produirait un total sans signification.
  const byPropertyCurrency = new Map<
    string,
    { propertyId: string; propertyTitle: string; currency: string; revenue: number; expense: number }
  >();
  const keyFor = (propertyId: string, currency: string) => `${propertyId}::${currency}`;
  for (const r of filteredInvoices) {
    const currency = r.invoice.currency || "EUR";
    const key = keyFor(r.property.id, currency);
    const entry = byPropertyCurrency.get(key) ?? {
      propertyId: r.property.id,
      propertyTitle: r.property.title,
      currency,
      revenue: 0,
      expense: 0,
    };
    entry.revenue += r.invoice.amount;
    byPropertyCurrency.set(key, entry);
  }
  for (const r of filteredExpenses) {
    const currency = r.expense.currency || "EUR";
    const key = keyFor(r.property.id, currency);
    const entry = byPropertyCurrency.get(key) ?? {
      propertyId: r.property.id,
      propertyTitle: r.property.title,
      currency,
      revenue: 0,
      expense: 0,
    };
    entry.expense += r.expense.amount;
    byPropertyCurrency.set(key, entry);
  }
  const bilanParBien = Array.from(byPropertyCurrency.values())
    .map((entry) => ({ ...entry, revenue: arrondir(entry.revenue), expense: arrondir(entry.expense), net: arrondir(entry.revenue - entry.expense) }))
    .sort((a, b) => a.propertyTitle.localeCompare(b.propertyTitle) || a.currency.localeCompare(b.currency));

  res.json({
    year,
    availableYears: await availableYears(managerId),
    totalRevenueByCurrency: arrondirParDevise(totalRevenueByCurrency),
    totalExpensesByCurrency: arrondirParDevise(totalExpensesByCurrency),
    netResultByCurrency,
    revenueByMonth: arrondirParCle(revenueByMonth),
    expensesByMonth: arrondirParCle(expensesByMonth),
    expensesByCategory: arrondirParCle(expensesByCategory),
    bilanParBien,
  });
});

/**
 * Grand Livre : journal comptable chronologique de l'exercice (recettes et
 * dépenses mêlées, triées par date), avec un solde cumulé par devise —
 * contrairement à exportFinancialReport (revenus puis dépenses, groupés par
 * type), qui reste un rapport de synthèse et pas un journal chronologique.
 */
export const exportGrandLivre = asyncHandler(async (req: Request, res: Response) => {
  const managerId = req.user!.userId;
  const { year: requestedYear } = yearQuerySchema.parse(req.query);
  const year = requestedYear ?? new Date().getFullYear();

  const { filteredInvoices, filteredExpenses, invoiceDate } = await loadYearData(managerId, year);

  type JournalEntry = {
    date: Date;
    type: "Recette" | "Dépense";
    propertyTitle: string;
    categorie: string;
    libelle: string;
    montant: number;
    currency: string;
  };

  const entries: JournalEntry[] = [
    ...filteredInvoices.map(
      (r): JournalEntry => ({
        date: invoiceDate(r),
        type: "Recette",
        propertyTitle: r.property.title,
        categorie: "Loyer",
        libelle: `Loyer ${r.invoice.periodMonth}/${r.invoice.periodYear} - ${r.tenant.firstName} ${r.tenant.lastName}`,
        montant: r.invoice.amount,
        currency: r.invoice.currency || "EUR",
      })
    ),
    ...filteredExpenses.map(
      (r): JournalEntry => ({
        date: new Date(r.expense.expenseDate),
        type: "Dépense",
        propertyTitle: r.property.title,
        categorie: r.expense.category,
        libelle: r.expense.title,
        montant: r.expense.amount,
        currency: r.expense.currency || "EUR",
      })
    ),
  ].sort((a, b) => a.date.getTime() - b.date.getTime());

  const lines: string[] = [];
  lines.push(`Grand Livre ${year}`);
  lines.push("");
  lines.push(["Date", "Bien", "Type", "Catégorie", "Libellé", "Recette", "Dépense", "Devise", "Solde cumulé"].join(";"));

  const runningBalanceByCurrency = new Map<string, number>();
  for (const entry of entries) {
    const previousBalance = runningBalanceByCurrency.get(entry.currency) ?? 0;
    const newBalance = entry.type === "Recette" ? previousBalance + entry.montant : previousBalance - entry.montant;
    runningBalanceByCurrency.set(entry.currency, newBalance);

    lines.push(
      [
        entry.date.toLocaleDateString("fr-FR"),
        csvEscape(entry.propertyTitle),
        entry.type,
        csvEscape(entry.categorie),
        csvEscape(entry.libelle),
        entry.type === "Recette" ? csvMontant(entry.montant) : "",
        entry.type === "Dépense" ? csvMontant(entry.montant) : "",
        entry.currency,
        csvMontant(newBalance),
      ].join(";")
    );
  }

  if (entries.length === 0) {
    lines.push(["Aucune écriture pour cet exercice"].join(";"));
  }

  const csvContent = CSV_BOM + lines.join("\n");
  const filename = `grand-livre-${year}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csvContent);
});

const FEC_JOURNAL_CODE = "BQ";
const FEC_JOURNAL_LIB = "Journal de banque";
const FEC_HEADER = [
  "JournalCode",
  "JournalLib",
  "EcritureNum",
  "EcritureDate",
  "CompteNum",
  "CompteLib",
  "CompAuxNum",
  "CompAuxLib",
  "PieceRef",
  "PieceDate",
  "EcritureLib",
  "Debit",
  "Credit",
  "EcritureLet",
  "DateLet",
  "ValidDate",
  "Montantdevise",
  "Idevise",
];

const COMPTE_BANQUE = { num: "512000", lib: "Banque" };
const COMPTE_LOYERS = { num: "706100", lib: "Loyers et produits de gestion locative" };
/**
 * Un compte par catégorie de dépense (expenses.category, schema.ts), plutôt
 * qu'un compte fourre-tout unique : c'est ce qui rend le fichier exploitable
 * par un comptable (chaque ligne du Grand Livre imputée sur un poste
 * cohérent), au prix d'un plan comptable volontairement simplifié — un
 * comptable reste seul juge du plan comptable définitif de l'agence.
 */
const COMPTES_DEPENSES: Record<string, { num: string; lib: string }> = {
  MAINTENANCE: { num: "615500", lib: "Entretien et réparations" },
  TAX: { num: "635100", lib: "Impôts, taxes et versements assimilés" },
  INSURANCE: { num: "616100", lib: "Primes d'assurances" },
  SYNDIC: { num: "622600", lib: "Honoraires (syndic)" },
  OTHER: { num: "628000", lib: "Charges diverses de gestion courante" },
};

function formatFecDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

/**
 * SIREN (9 premiers chiffres du SIRET) à partir du champ libre
 * agencySettings.siretOrId — celui-ci accueille aussi bien un SIRET français
 * qu'un identifiant national étranger (l'agence n'est pas nécessairement
 * française), donc pas nécessairement 14 chiffres. Une valeur absente ou non
 * numérique retombe sur 9 zéros plutôt que de faire échouer l'export : le
 * fichier reste généré, à charge du gestionnaire de renseigner son SIRET
 * dans les paramètres d'agence avant de le transmettre.
 */
function sirenDepuisSiretOrId(siretOrId: string | null | undefined): string {
  const chiffres = (siretOrId ?? "").replace(/\D/g, "");
  return chiffres.length >= 9 ? chiffres.slice(0, 9) : "000000000";
}

/**
 * Export FEC (Fichier des Écritures Comptables, arrêté du 29 juillet 2013) :
 * réservé à l'Entreprise comme le Grand Livre CSV ci-dessus, dont il partage
 * les mêmes données sources (loyers encaissés, dépenses de l'exercice), mais
 * dans le format réglementaire attendu par l'administration fiscale en cas de
 * contrôle — colonnes fixes séparées par une tabulation, écritures en partie
 * double (une ligne Débit, une ligne Crédit par mouvement).
 *
 * Limites assumées, documentées ici plutôt que silencieuses : plan comptable
 * simplifié (voir COMPTES_DEPENSES) à valider par un comptable ; montants
 * exportés dans la devise d'origine de chaque facture/dépense sans
 * conversion (Montantdevise/Idevise laissés vides) — un export FEC suppose
 * une comptabilité tenue en euros, cohérent avec son usage (déclaration
 * fiscale française) ; ValidDate systématiquement égale à EcritureDate
 * (aucune écriture n'est laissée "non validée"). Comme le rappelle le §8 des
 * CGU, le Service reste un outil de gestion, pas un substitut à un conseil
 * comptable.
 */
export const exportFEC = asyncHandler(async (req: Request, res: Response) => {
  const managerId = req.user!.userId;
  const { year: requestedYear } = yearQuerySchema.parse(req.query);
  const year = requestedYear ?? new Date().getFullYear();

  const [{ filteredInvoices, filteredExpenses, invoiceDate }, [settings]] = await Promise.all([
    loadYearData(managerId, year),
    db.select().from(agencySettings).where(eq(agencySettings.userId, managerId)),
  ]);

  type Ecriture = {
    date: Date;
    pieceRef: string;
    libelle: string;
    lignes: [
      { num: string; lib: string; debit: number; credit: number },
      { num: string; lib: string; debit: number; credit: number },
    ];
  };

  const ecritures: Ecriture[] = [
    ...filteredInvoices.map((r): Ecriture => {
      const montant = r.invoice.amount;
      return {
        date: invoiceDate(r),
        pieceRef: r.invoice.id,
        libelle: `Loyer ${r.invoice.periodMonth}/${r.invoice.periodYear} - ${r.tenant.firstName} ${r.tenant.lastName} (${r.property.title})`,
        lignes: [
          { ...COMPTE_BANQUE, debit: montant, credit: 0 },
          { ...COMPTE_LOYERS, debit: 0, credit: montant },
        ],
      };
    }),
    ...filteredExpenses.map((r): Ecriture => {
      const montant = r.expense.amount;
      const compte = COMPTES_DEPENSES[r.expense.category] ?? COMPTES_DEPENSES.OTHER;
      return {
        date: new Date(r.expense.expenseDate),
        pieceRef: r.expense.id,
        libelle: `${r.expense.title} (${r.property.title})`,
        lignes: [
          { ...compte, debit: montant, credit: 0 },
          { ...COMPTE_BANQUE, debit: 0, credit: montant },
        ],
      };
    }),
  ].sort((a, b) => a.date.getTime() - b.date.getTime());

  const rows: string[] = [FEC_HEADER.join("\t")];

  ecritures.forEach((ecriture, index) => {
    const ecritureNum = String(index + 1).padStart(6, "0");
    const dateFec = formatFecDate(ecriture.date);
    for (const ligne of ecriture.lignes) {
      rows.push(
        [
          FEC_JOURNAL_CODE,
          FEC_JOURNAL_LIB,
          ecritureNum,
          dateFec,
          ligne.num,
          fecEscapeText(ligne.lib),
          "",
          "",
          fecEscapeText(ecriture.pieceRef),
          dateFec,
          fecEscapeText(ecriture.libelle),
          fecMontant(ligne.debit),
          fecMontant(ligne.credit),
          "",
          "",
          dateFec,
          "",
          "",
        ].join("\t")
      );
    }
  });

  const siren = sirenDepuisSiretOrId(settings?.siretOrId);
  const filename = `${siren}FEC${year}1231.txt`;
  res.setHeader("Content-Type", "text/plain; charset=iso-8859-1");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(versLatin1Fec(rows.join("\n")));
});

/**
 * Plan comptable SYSCOHADA (OHADA révisé) — PROVISOIRE. Construit par analogie
 * avec la structure générale du plan comptable SYSCOHADA (classe 5 trésorerie,
 * classe 6 charges, classe 7 produits), faute d'avoir pu faire valider ces
 * numéros par un expert-comptable agréé OHADA au moment d'écrire ce code.
 *
 * ⚠️ Contrairement au plan comptable simplifié de exportFEC ci-dessus (simplifié
 * mais conforme au PCG français), AUCUN numéro ci-dessous n'a été vérifié
 * contre une source SYSCOHADA officielle. Ne jamais présenter ce mapping comme
 * définitif à un gestionnaire ou un comptable — l'avertissement est répété en
 * première ligne du fichier exporté pour qu'il ne puisse pas être ignoré.
 */
const SYSCOHADA_WARNING =
  "ATTENTION : plan comptable provisoire, non validé par un expert-comptable agréé OHADA — à faire vérifier avant tout usage réglementaire ou déclaratif.";

const COMPTE_BANQUE_OHADA = { num: "521000", lib: "Banques" };
const COMPTE_LOYERS_OHADA = { num: "706000", lib: "Loyers et produits de gestion locative" };
const COMPTES_DEPENSES_OHADA: Record<string, { num: string; lib: string }> = {
  MAINTENANCE: { num: "624000", lib: "Entretien, réparations et maintenance" },
  TAX: { num: "645000", lib: "Impôts et taxes" },
  INSURANCE: { num: "625000", lib: "Primes d'assurance" },
  SYNDIC: { num: "632000", lib: "Rémunérations d'intermédiaires et honoraires" },
  OTHER: { num: "658000", lib: "Charges diverses" },
};

/**
 * Export comptable SYSCOHADA : Journal (chronologique), Grand Livre (regroupé
 * par compte) et Balance générale, dans un seul CSV à trois sections — même
 * source de données que exportFEC (loadYearData), seul le plan comptable
 * change. Chaque compte est en plus ventilé par devise (jamais mélangées,
 * même principe que partout ailleurs dans ce module) : un compte "Banques" en
 * EUR et un en XOF sortent comme deux lignes distinctes de la Balance.
 */
export const exportSyscohada = asyncHandler(async (req: Request, res: Response) => {
  const managerId = req.user!.userId;
  const { year: requestedYear } = yearQuerySchema.parse(req.query);
  const year = requestedYear ?? new Date().getFullYear();

  const { filteredInvoices, filteredExpenses, invoiceDate } = await loadYearData(managerId, year);

  type LigneEcriture = {
    date: Date;
    pieceRef: string;
    libelle: string;
    compte: { num: string; lib: string };
    devise: string;
    debit: number;
    credit: number;
  };

  const lignes: LigneEcriture[] = [];
  for (const r of filteredInvoices) {
    const montant = r.invoice.amount;
    const devise = r.invoice.currency || "EUR";
    const date = invoiceDate(r);
    const pieceRef = r.invoice.id;
    const libelle = `Loyer ${r.invoice.periodMonth}/${r.invoice.periodYear} - ${r.tenant.firstName} ${r.tenant.lastName} (${r.property.title})`;
    lignes.push({ date, pieceRef, libelle, compte: COMPTE_BANQUE_OHADA, devise, debit: montant, credit: 0 });
    lignes.push({ date, pieceRef, libelle, compte: COMPTE_LOYERS_OHADA, devise, debit: 0, credit: montant });
  }
  for (const r of filteredExpenses) {
    const montant = r.expense.amount;
    const devise = r.expense.currency || "EUR";
    const date = new Date(r.expense.expenseDate);
    const pieceRef = r.expense.id;
    const libelle = `${r.expense.title} (${r.property.title})`;
    const compte = COMPTES_DEPENSES_OHADA[r.expense.category] ?? COMPTES_DEPENSES_OHADA.OTHER;
    lignes.push({ date, pieceRef, libelle, compte, devise, debit: montant, credit: 0 });
    lignes.push({ date, pieceRef, libelle, compte: COMPTE_BANQUE_OHADA, devise, debit: 0, credit: montant });
  }

  const lignesTriees = [...lignes].sort((a, b) => a.date.getTime() - b.date.getTime());
  const out: string[] = [];
  out.push(`Export comptable SYSCOHADA - Exercice ${year}`);
  out.push(SYSCOHADA_WARNING);
  out.push("");

  // --- JOURNAL (chronologique, une ligne par mouvement Débit/Crédit) ---
  out.push("JOURNAL");
  out.push(["Date", "Compte", "Libellé compte", "Pièce", "Libellé écriture", "Débit", "Crédit", "Devise"].join(";"));
  for (const l of lignesTriees) {
    out.push(
      [
        l.date.toLocaleDateString("fr-FR"),
        l.compte.num,
        csvEscape(l.compte.lib),
        csvEscape(l.pieceRef),
        csvEscape(l.libelle),
        l.debit > 0 ? csvMontant(l.debit) : "",
        l.credit > 0 ? csvMontant(l.credit) : "",
        l.devise,
      ].join(";")
    );
  }
  if (lignesTriees.length === 0) out.push("Aucune écriture pour cet exercice");
  out.push("");

  // --- GRAND LIVRE (regroupé par compte puis devise, avec solde progressif) ---
  out.push("GRAND LIVRE (par compte)");
  out.push(["Compte", "Libellé compte", "Devise", "Date", "Pièce", "Libellé écriture", "Débit", "Crédit", "Solde"].join(";"));
  const cleCompte = (num: string, devise: string) => `${num}::${devise}`;
  const groupes = new Map<string, LigneEcriture[]>();
  for (const l of lignesTriees) {
    const cle = cleCompte(l.compte.num, l.devise);
    const arr = groupes.get(cle) ?? [];
    arr.push(l);
    groupes.set(cle, arr);
  }
  const clesTriees = Array.from(groupes.keys()).sort();
  for (const cle of clesTriees) {
    const arr = groupes.get(cle)!;
    let solde = 0;
    for (const l of arr) {
      solde += l.debit - l.credit;
      out.push(
        [
          l.compte.num,
          csvEscape(l.compte.lib),
          l.devise,
          l.date.toLocaleDateString("fr-FR"),
          csvEscape(l.pieceRef),
          csvEscape(l.libelle),
          l.debit > 0 ? csvMontant(l.debit) : "",
          l.credit > 0 ? csvMontant(l.credit) : "",
          csvMontant(solde),
        ].join(";")
      );
    }
    const totalDebit = arr.reduce((s, l) => s + l.debit, 0);
    const totalCredit = arr.reduce((s, l) => s + l.credit, 0);
    out.push(["", "", "", "", "", `Total ${arr[0].compte.num}`, csvMontant(totalDebit), csvMontant(totalCredit), csvMontant(solde)].join(";"));
  }
  if (clesTriees.length === 0) out.push("Aucune écriture pour cet exercice");
  out.push("");

  // --- BALANCE GÉNÉRALE (un compte = une ligne, ventilée par devise) ---
  out.push("BALANCE GÉNÉRALE");
  out.push(["Compte", "Libellé compte", "Devise", "Total Débit", "Total Crédit", "Solde Débiteur", "Solde Créditeur"].join(";"));
  const totalGeneralByCurrency = new Map<string, { debit: number; credit: number }>();
  for (const cle of clesTriees) {
    const arr = groupes.get(cle)!;
    // Au centime : 0,1 + 0,2 vaut 0,30000000000000004, et un compte soldé à zéro affichait « 0,00 » en solde débiteur.
    const totalDebit = arrondir(arr.reduce((s, l) => s + l.debit, 0));
    const totalCredit = arrondir(arr.reduce((s, l) => s + l.credit, 0));
    const solde = arrondir(totalDebit - totalCredit);
    out.push(
      [
        arr[0].compte.num,
        csvEscape(arr[0].compte.lib),
        arr[0].devise,
        csvMontant(totalDebit),
        csvMontant(totalCredit),
        solde > 0 ? csvMontant(solde) : "",
        solde < 0 ? csvMontant(-solde) : "",
      ].join(";")
    );
    const cumul = totalGeneralByCurrency.get(arr[0].devise) ?? { debit: 0, credit: 0 };
    cumul.debit += totalDebit;
    cumul.credit += totalCredit;
    totalGeneralByCurrency.set(arr[0].devise, cumul);
  }
  if (clesTriees.length === 0) {
    out.push("Aucune écriture pour cet exercice");
  } else {
    out.push("");
    // Vérification d'équilibre : Total Débit doit toujours égaler Total
    // Crédit (par devise) dans une comptabilité en partie double correcte —
    // utile à un comptable pour contrôler l'export en un coup d'œil.
    for (const [devise, cumul] of Array.from(totalGeneralByCurrency.entries()).sort()) {
      out.push(["", `Total général ${devise}`, "", csvMontant(cumul.debit), csvMontant(cumul.credit), "", ""].join(";"));
    }
  }

  const csvContent = CSV_BOM + out.join("\n");
  const filename = `syscohada-${year}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csvContent);
});
