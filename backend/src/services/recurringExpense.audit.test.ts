import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expenses } from "../db/schema";
import { createExpense, createManager, createProperty } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { runRecurringExpenseGeneration } from "./recurringExpense.service";

// Audit par sabotage : cas que recurringExpense.service.test.ts et les tests du cron laissaient passer
// (sélection des modèles, reprise après suppression, garde-fou de 1000 occurrences, date de fin incluse,
// copie des champs, arbitrage d'une course, absence d'écriture inutile).
describe("runRecurringExpenseGeneration — audit par sabotage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 30)); // 30 juin 2026
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  type Depense = typeof expenses.$inferSelect;

  async function occurrencesDuModele(templateId: string): Promise<Depense[]> {
    return testDb.select().from(expenses).where(eq(expenses.templateId, templateId)).orderBy(expenses.periodIndex);
  }

  async function relire(id: string): Promise<Depense> {
    const [ligne] = await testDb.select().from(expenses).where(eq(expenses.id, id));
    return ligne;
  }

  describe("sélection des modèles", () => {
    it("une dépense ordinaire (sans récurrence) ne génère jamais d'occurrence, même ancienne", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const ordinaire = await createExpense(property.id, { recurrence: null, expenseDate: new Date(2026, 0, 1) });

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(0);
      expect(await occurrencesDuModele(ordinaire.id)).toHaveLength(0);
      expect((await relire(ordinaire.id)).lastPeriodIndex).toBeNull();
    });

    it("une occurrence qui porterait une récurrence n'est jamais prise pour un modèle", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 4, 1) });
      const occurrence = await createExpense(property.id, {
        recurrence: "MONTHLY",
        templateId: modele.id,
        periodIndex: 1,
        // Assez ancienne pour que, prise à tort pour un modèle, elle génère des occurrences (février à juin).
        expenseDate: new Date(2026, 0, 1),
      });

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(0); // le vrai modèle est à jour (occurrence 1 = juin)
      expect(await occurrencesDuModele(occurrence.id)).toHaveLength(0);
      expect((await relire(occurrence.id)).lastPeriodIndex).toBeNull();
    });
  });

  describe("plusieurs modèles", () => {
    it("génère tous les modèles et additionne leurs occurrences", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const a = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 3, 15) }); // mai, juin
      const b = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 4, 1) }); // juin
      const c = await createExpense(property.id, { recurrence: "ANNUAL", expenseDate: new Date(2025, 5, 1) }); // 2026

      const { generees, interrompu } = await runRecurringExpenseGeneration();

      expect(interrompu).toBe(false);
      expect(generees).toBe(4);
      expect(await occurrencesDuModele(a.id)).toHaveLength(2);
      expect(await occurrencesDuModele(b.id)).toHaveLength(1);
      expect(await occurrencesDuModele(c.id)).toHaveLength(1);
    });

    it("le budget est consulté avant chaque modèle : épuisé après le premier, le second n'est pas traité", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 4, 1) });
      await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 4, 1) });
      const reponses = [false, true];
      const budget = { epuise: () => reponses.shift() ?? true, restant: () => 0 };

      const { generees, interrompu } = await runRecurringExpenseGeneration(budget);

      expect(interrompu).toBe(true);
      expect(generees).toBe(1);
      expect(await testDb.select().from(expenses)).toHaveLength(3); // 2 modèles + 1 occurrence
    });
  });

  describe("point de reprise", () => {
    it("ne regarde que les occurrences du modèle traité, pas celles des autres modèles", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const autre = await createExpense(property.id, {
        recurrence: "MONTHLY",
        expenseDate: new Date(2026, 0, 10),
        lastPeriodIndex: 5,
      });
      for (let i = 1; i <= 5; i++) {
        await createExpense(property.id, {
          templateId: autre.id,
          periodIndex: i,
          expenseDate: new Date(2026, i, 10),
        });
      }
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 3, 15) });

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(2); // mai, juin pour `modele` ; `autre` est à jour
      expect((await occurrencesDuModele(modele.id)).map((o) => o.periodIndex)).toEqual([1, 2]);
    });

    it("repart du PLUS GRAND numéro existant (une occurrence au milieu supprimée n'est pas recréée)", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 0, 10) });
      // Occurrences 1 et 3 existent, la 2 a été supprimée ; le modèle n'a jamais mémorisé de numéro.
      for (const i of [1, 3]) {
        await createExpense(property.id, { templateId: modele.id, periodIndex: i, expenseDate: new Date(2026, i, 10) });
      }

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(2); // 4 (mai) et 5 (juin)
      expect((await occurrencesDuModele(modele.id)).map((o) => o.periodIndex)).toEqual([1, 3, 4, 5]);
      expect((await relire(modele.id)).lastPeriodIndex).toBe(5);
    });

    it("tient compte des occurrences existantes même quand le modèle n'a mémorisé aucun numéro", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 0, 10) });
      await createExpense(property.id, { templateId: modele.id, periodIndex: 4, expenseDate: new Date(2026, 4, 10) });

      const { generees } = await runRecurringExpenseGeneration();

      // 1 à 3 sont considérées traitées (supprimées) : seule la 5 (juin) est générée.
      expect(generees).toBe(1);
      expect((await occurrencesDuModele(modele.id)).map((o) => o.periodIndex)).toEqual([4, 5]);
    });
  });

  describe("garde-fou de 1000 occurrences", () => {
    it("génère jusqu'à la 1000e occurrence incluse, jamais la 1001e", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, {
        recurrence: "MONTHLY",
        expenseDate: new Date(1930, 0, 1), // 1176 mois d'écart : bien plus que le plafond
        lastPeriodIndex: 998,
      });

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(2);
      expect((await occurrencesDuModele(modele.id)).map((o) => o.periodIndex)).toEqual([999, 1000]);
      expect((await relire(modele.id)).lastPeriodIndex).toBe(1000);
    });
  });

  describe("date de fin de récurrence", () => {
    it("génère l'occurrence qui tombe exactement à la date de fin, pas la suivante", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, {
        recurrence: "MONTHLY",
        expenseDate: new Date(2026, 0, 10),
        recurrenceEndDate: new Date(2026, 2, 10), // le 10 mars : la 2e occurrence est datée de ce jour
      });

      const { generees } = await runRecurringExpenseGeneration();

      expect(generees).toBe(2);
      const occurrences = await occurrencesDuModele(modele.id);
      expect(occurrences.map((o) => o.expenseDate)).toEqual([new Date(2026, 1, 10), new Date(2026, 2, 10)]);
    });

    it("sans date de fin, la génération va jusqu'à aujourd'hui", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, {
        recurrence: "MONTHLY",
        expenseDate: new Date(2026, 3, 15),
        recurrenceEndDate: null,
      });

      await runRecurringExpenseGeneration();

      expect(await occurrencesDuModele(modele.id)).toHaveLength(2);
    });
  });

  describe("contenu des occurrences générées", () => {
    it("recopie tous les champs du modèle (bien, catégorie, titre, montant, devise, notes)", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, {
        recurrence: "MONTHLY",
        category: "INSURANCE",
        title: "Prime d'assurance habitation",
        amount: 321.5,
        currency: "XOF",
        notes: "Contrat n° 4521",
        expenseDate: new Date(2026, 4, 3),
      });

      await runRecurringExpenseGeneration();

      const [occurrence] = await occurrencesDuModele(modele.id);
      expect(occurrence.propertyId).toBe(property.id);
      expect(occurrence.category).toBe("INSURANCE");
      expect(occurrence.title).toBe("Prime d'assurance habitation");
      expect(occurrence.amount).toBe(321.5);
      expect(occurrence.currency).toBe("XOF");
      expect(occurrence.notes).toBe("Contrat n° 4521");
      expect(occurrence.expenseDate).toEqual(new Date(2026, 5, 3));
      expect(occurrence.templateId).toBe(modele.id);
      expect(occurrence.periodIndex).toBe(1);
      expect(occurrence.recurrence).toBeNull();
      expect(occurrence.lastPeriodIndex).toBeNull();
    });
  });

  describe("course avec une autre exécution", () => {
    it("une occurrence déjà insérée entre-temps n'est ni recréée, ni comptée, ni ne fait échouer le reste", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 3, 15) });
      await createExpense(property.id, { templateId: modele.id, periodIndex: 1, expenseDate: new Date(2026, 4, 15) });

      // Une autre exécution a inséré l'occurrence 1 après notre lecture du dernier numéro : la lecture
      // ne voit rien (simulée), l'insertion de l'occurrence 1 rencontre donc la contrainte d'unicité.
      const selectReel = testDb.select.bind(testDb);
      vi.spyOn(testDb, "select").mockImplementation(((champs?: Record<string, unknown>) => {
        if (champs && "periodIndex" in champs) {
          return { from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) };
        }
        return selectReel(champs as never);
      }) as never);

      const { generees } = await runRecurringExpenseGeneration();
      vi.restoreAllMocks();

      expect(generees).toBe(1); // seule l'occurrence 2 (juin) est réellement nouvelle
      expect((await occurrencesDuModele(modele.id)).map((o) => o.periodIndex)).toEqual([1, 2]);
      expect((await relire(modele.id)).lastPeriodIndex).toBe(2);
    });
  });

  describe("mémorisation du dernier numéro traité", () => {
    it("n'écrit rien sur le modèle quand il n'y a rien de nouveau (modèle pas encore échu)", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 5, 20) });
      const miseAJour = vi.spyOn(testDb, "update");

      await runRecurringExpenseGeneration();

      expect(miseAJour).not.toHaveBeenCalled();
      expect((await relire(modele.id)).lastPeriodIndex).toBeNull();
    });

    it("n'écrit rien non plus au second passage d'un modèle déjà à jour", async () => {
      const manager = await createManager();
      const property = await createProperty(manager.id);
      const modele = await createExpense(property.id, { recurrence: "MONTHLY", expenseDate: new Date(2026, 3, 15) });
      await runRecurringExpenseGeneration();
      expect((await relire(modele.id)).lastPeriodIndex).toBe(2);
      const miseAJour = vi.spyOn(testDb, "update");

      await runRecurringExpenseGeneration();

      expect(miseAJour).not.toHaveBeenCalled();
    });
  });
});
