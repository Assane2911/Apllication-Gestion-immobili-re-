import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { activityLogs, expenses, invoicePayments } from "../db/schema";
import { authHeader, createContract, createExpense, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de expense.controller.ts — 216 mutations jouées, 169 attrapées par les tests existants, 47 survivantes :
 * 29 tuées par ce fichier, 18 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (18) :
 *  - `.finite()` du montant (1) : « 1e999 » devient Infinity, que `.max(1_000_000_000_000)` refuse de toute façon.
 *  - repli `|| "EUR"` des devises (13) : `properties.currency`, `invoices.currency` et `expenses.currency` sont `NOT NULL DEFAULT 'EUR'`,
 *    le repli ne sert jamais (synthèse 4, export 4, résumé par bien 4, devise du bien à la création 1).
 *  - message « Format de date attendu » (1) : zod exécute aussi le `.refine()` quand le regex échoue et le gestionnaire d'erreurs renvoie
 *    le message du `.refine()` (« Cette date n'existe pas »), le message du regex n'atteint jamais le client.
 *  - ancrages `^` et `$` du regex de période (2) : sans eux, une chaîne qui contient une date (« x2026-01-01 », « 2026-01-01x ») passe le
 *    regex, mais le `.refine()` la refuse (Date invalide).
 *  - `charset=utf-8` du Content-Type (1) : Express l'ajoute lui-même à toute chaîne envoyée avec `res.send`.
 */
const JOUR = 86_400_000;

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE", subscriptionEndsAt: new Date(Date.now() + 30 * JOUR) });
  const property = await createProperty(manager.id, { title: "Villa Alpha", currency: "EUR" });
  return { manager, property, h: authHeader(tokenFor(manager)) };
}
const creer = (h: Record<string, string>, corps: object) => request(app).post("/api/expenses").set(h).send(corps);
const supprimer = (h: Record<string, string>, id: string) => request(app).delete(`/api/expenses/${id}`).set(h);
const synthese = (h: Record<string, string>) => request(app).get("/api/expenses/summary").set(h);
const exporter = (h: Record<string, string>, requete = "") => request(app).get(`/api/expenses/export${requete}`).set(h);
const journal = (managerId: string, action: string) =>
  testDb.select().from(activityLogs).where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action)));

describe("POST /api/expenses — saisie (audit)", () => {
  it.each(["INSURANCE", "SYNDIC", "OTHER"])("accepte la catégorie %s", async (category) => {
    const { property, h } = await agence();

    const res = await creer(h, { propertyId: property.id, category, title: "Dépense", amount: 10 });

    expect(res.status).toBe(201);
    expect(res.body.category).toBe(category);
  });

  it("accepte la récurrence MONTHLY, un titre d'un seul caractère et un montant envoyé en texte, sans l'arrondir", async () => {
    const { property, h } = await agence();

    const res = await creer(h, { propertyId: property.id, title: "x", amount: "12.5", recurrence: "MONTHLY" });

    expect(res.status).toBe(201);
    expect(res.body.recurrence).toBe("MONTHLY");
    expect(res.body.title).toBe("x");
    expect(res.body.amount).toBe(12.5);
  });

  it("enregistre la date saisie", async () => {
    const { property, h } = await agence();
    const date = new Date(2026, 2, 15, 10, 0, 0);

    const res = await creer(h, { propertyId: property.id, title: "Plomberie", amount: 10, expenseDate: date.toISOString() });

    expect(res.status).toBe(201);
    const [ligne] = await testDb.select().from(expenses).where(eq(expenses.id, res.body.id));
    expect(ligne.expenseDate.getTime()).toBe(date.getTime());
  });

  it("refuse avec leur code une fin de récurrence sans récurrence, ou qui n'est pas postérieure à la dépense", async () => {
    const { property, h } = await agence();
    const date = new Date(2026, 2, 15);

    const sansRecurrence = await creer(h, { propertyId: property.id, title: "Taxe", amount: 10, recurrenceEndDate: new Date(2027, 2, 15).toISOString() });
    const avant = await creer(h, {
      propertyId: property.id, title: "Taxe", amount: 10, expenseDate: date.toISOString(), recurrence: "MONTHLY", recurrenceEndDate: date.toISOString(),
    });

    expect(sansRecurrence.status).toBe(400);
    expect(sansRecurrence.body.code).toBe("EXPENSE_RECURRENCE_END_NEEDS_RECURRING");
    expect(avant.status).toBe(400);
    expect(avant.body.code).toBe("EXPENSE_RECURRENCE_END_BEFORE_DATE");
  });

  it("un bien inconnu répond 404 avec le code traduisible", async () => {
    const { h } = await agence();

    const res = await creer(h, { propertyId: "inconnu", title: "Dépense", amount: 10 });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("PROPERTY_NOT_FOUND");
  });

  it("retrouve le bien visé, pas le premier de la table : celui d'une autre agence est enregistré AVANT", async () => {
    const autre = await createManager();
    await createProperty(autre.id, { title: "Bien d'ailleurs" });
    const { property, h } = await agence();

    const res = await creer(h, { propertyId: property.id, title: "Dépense", amount: 10 });

    expect(res.status).toBe(201);
    expect(res.body.propertyId).toBe(property.id);
  });

  it("le journal dit le libellé, le montant, la devise et le bien", async () => {
    const { manager, property, h } = await agence();

    const res = await creer(h, { propertyId: property.id, title: "Plomberie", amount: 120 });

    expect(res.status).toBe(201);
    const [ligne] = await journal(manager.id, "expense.create");
    expect(ligne.entityType).toBe("expense");
    expect(ligne.entityId).toBe(res.body.id);
    expect(ligne.entityLabel).toBe("Plomberie");
    expect(ligne.details).toBe("Dépense ajoutée : Plomberie — 120 EUR (Villa Alpha)");
  });
});

describe("GET /api/expenses — liste (audit)", () => {
  it("refuse un filtre de bien vide", async () => {
    const { h } = await agence();

    const res = await request(app).get("/api/expenses?propertyId=").set(h);

    expect(res.status).toBe(400);
  });

  it("pagine : la taille de page limite les lignes, le total reste celui de la liste entière", async () => {
    const { property, h } = await agence();
    await createExpense(property.id, { title: "A" });
    await createExpense(property.id, { title: "B" });

    const res = await request(app).get("/api/expenses?pageSize=1").set(h);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.total).toBe(2);
  });
});

describe("DELETE /api/expenses/:id (audit)", () => {
  it("un identifiant inconnu répond 404 avec le code traduisible", async () => {
    const { h } = await agence();

    const res = await supprimer(h, "inconnu");

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("EXPENSE_NOT_FOUND");
  });

  it("le journal dit l'entité, le libellé, le montant, la devise et le bien", async () => {
    const { manager, property, h } = await agence();
    const depense = await createExpense(property.id, { title: "Plomberie", amount: 120 });

    const res = await supprimer(h, depense.id);

    expect(res.status).toBe(200);
    const [ligne] = await journal(manager.id, "expense.delete");
    expect(ligne.entityType).toBe("expense");
    expect(ligne.entityId).toBe(depense.id);
    expect(ligne.entityLabel).toBe("Plomberie");
    expect(ligne.details).toBe("Dépense supprimée : Plomberie — 120 EUR (Villa Alpha)");
  });
});

describe("Bilan et export — seuls les loyers encaissés comptent (audit)", () => {
  async function loyers() {
    const m = await agence();
    const tenant = await createTenant(m.manager.id);
    const contract = await createContract(m.property.id, tenant.id);
    return { ...m, contract };
  }

  // Une facture en attente, sans acompte, qui porte pourtant une ligne de paiement (reste d'une écriture interrompue) : seule la sélection
  // des factures encaissées l'écarte, l'argent d'une facture non encaissée ne doit jamais entrer dans un bilan.
  async function factureEnAttenteAvecPaiementOrphelin(contractId: string) {
    const facture = await createInvoice(contractId, { status: "PENDING", amount: 500, amountPaid: 0, periodMonth: 8, dueDate: new Date(2026, 7, 20) });
    await testDb.insert(invoicePayments).values({ invoiceId: facture.id, amount: 500, paidAt: new Date(2026, 7, 21), paymentMethod: "CASH" });
  }

  it("le bilan ignore une facture en attente de paiement", async () => {
    const { contract, h } = await loyers();
    await createInvoice(contract.id, { status: "PAID", amount: 300, amountPaid: 300, paidAt: new Date(2026, 5, 10) });
    await createInvoice(contract.id, { status: "PENDING", amount: 500, periodMonth: 7, dueDate: new Date(2026, 6, 20) });
    await factureEnAttenteAvecPaiementOrphelin(contract.id);

    const res = await synthese(h);

    expect(res.status).toBe(200);
    expect(res.body.totalRevenueByCurrency).toEqual({ EUR: 300 });
    expect(res.body.paidInvoiceCount).toBe(1);
  });

  it("l'export ignore une facture en attente de paiement", async () => {
    const { contract, h } = await loyers();
    await createInvoice(contract.id, { status: "PAID", amount: 300, amountPaid: 300, paidAt: new Date(2026, 5, 10) });
    await createInvoice(contract.id, { status: "PENDING", amount: 500, periodMonth: 7, dueDate: new Date(2026, 6, 20) });
    await factureEnAttenteAvecPaiementOrphelin(contract.id);

    const res = await exporter(h);

    expect(res.status).toBe(200);
    expect(res.text.split("\n").filter((l) => l.startsWith("Revenu"))).toHaveLength(1);
  });

  it("une facture réglée sans date de paiement est située à son échéance dans la période", async () => {
    const { contract, h } = await loyers();
    await createInvoice(contract.id, { status: "PAID", amount: 300, amountPaid: 300, paidAt: null, dueDate: new Date(2026, 5, 20) });

    const dedans = await exporter(h, "?from=2026-06-01&to=2026-06-30");
    const dehors = await exporter(h, "?from=2026-07-01&to=2026-07-31");

    expect(dedans.text.split("\n").filter((l) => l.startsWith("Revenu"))).toHaveLength(1);
    expect(dehors.text.split("\n").filter((l) => l.startsWith("Revenu"))).toHaveLength(0);
  });
});

describe("GET /api/expenses/export — période (audit)", () => {
  it("une date qui n'existe pas répond 400 avec son message et son code traduisible", async () => {
    const { h } = await agence();

    const res = await exporter(h, "?from=2026-13-45");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Cette date n'existe pas");
    expect(res.body.code).toBe("DATE_DOES_NOT_EXIST");
  });
});
