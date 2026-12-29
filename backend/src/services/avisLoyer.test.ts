import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { agencySettings, invoices } from "../db/schema";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { LANGUES } from "../utils/langue";
import { basculerCompteAgence, enregistrerCompteAgence } from "./comptePaiementAgence.service";
import * as emailService from "./email.service";
import { TEXTES_LOCATAIRE } from "./email.locataire.textes";
import { runRentDueReminders, runUpcomingRentDueReminders, sendSingleInvoiceReminder } from "./reminder.service";
import { runOverdueReminders } from "./relances.service";

/**
 * Deux défauts constatés sur l'avis de loyer : il partait tout seul pour une échéance déjà passée (« au plus tard le
 * 5 décembre », le 26), et citait Wave et la carte bancaire même quand l'agence n'avait ouvert aucun paiement en ligne.
 */
const AUJOURDHUI = new Date(2026, 11, 29, 8);
const MOYENS = /Wave|Orange Money|MTN|PayDunya|Mobile Money|carte bancaire/i;

let envoi: ReturnType<typeof vi.spyOn>;
const cleOrigine = env.payments.keysEncryptionKey;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AUJOURDHUI);
  envoi = vi.spyOn(emailService, "sendEmail");
});

afterEach(() => {
  env.payments.keysEncryptionKey = cleOrigine;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Un bail payé le `jour` du mois, en francs CFA, avec sa facture de décembre. */
async function bailPayeLe(jour: number) {
  const manager = await createManager();
  const property = await createProperty(manager.id);
  const tenant = await createTenant(manager.id);
  const contract = await createContract(property.id, tenant.id, {
    startDate: new Date(2026, 11, 1),
    endDate: new Date(2027, 11, 1),
    paymentDay: jour,
    currency: "XOF",
  });
  const invoice = await createInvoice(contract.id, {
    periodMonth: 12,
    periodYear: 2026,
    dueDate: new Date(2026, 11, jour),
    currency: "XOF",
    status: jour < 29 ? "LATE" : "PENDING",
  });
  return { manager, tenant, invoice };
}

async function ouvrirPaiementEnLigne(managerId: string) {
  env.payments.keysEncryptionKey = "a".repeat(64);
  await enregistrerCompteAgence(managerId, { masterKey: "m", privateKey: "p", token: "t-1234", mode: "live", currency: "XOF", enabled: true });
}

const dernierEmail = () => {
  const [, sujet, html] = envoi.mock.calls.at(-1) as [string, string, string];
  return { sujet, html };
};

describe("avis de loyer : échéance déjà passée", () => {
  it("l'envoi automatique ne part pas, et la facture n'est pas marquée comme avisée", async () => {
    const { invoice } = await bailPayeLe(5);

    expect((await runRentDueReminders()).sent).toBe(0);

    expect(envoi).not.toHaveBeenCalled();
    const [relue] = await testDb.select().from(invoices).where(eq(invoices.id, invoice.id));
    expect(relue.reminderSentAt).toBeNull();
  });

  it("l'envoi automatique part toujours pour un loyer dû le jour même ou plus tard", async () => {
    await bailPayeLe(29);
    await bailPayeLe(30);

    expect((await runRentDueReminders()).sent).toBe(2);
    expect(dernierEmail().sujet).toContain("au plus tard");
  });

  it("l'agence peut toujours l'envoyer elle-même, sans « date limite » déjà dépassée", async () => {
    const { manager, invoice } = await bailPayeLe(5);

    expect((await runRentDueReminders(manager.id)).sent).toBe(1);
    const groupe = dernierEmail();
    await testDb.update(invoices).set({ reminderSentAt: null }).where(eq(invoices.id, invoice.id));
    await sendSingleInvoiceReminder(invoice.id, manager.id);
    const seul = dernierEmail();

    for (const { sujet, html } of [groupe, seul]) {
      expect(sujet).toContain("à régler depuis le 5 décembre 2026");
      expect(html).toContain("Ce loyer était à régler le 5 décembre 2026");
      expect(html).toContain("Si vous avez déjà payé");
      expect(sujet + html).not.toContain("au plus tard");
    }
  });
});

describe("e-mails de loyer : moyens de paiement réellement ouverts", () => {
  it("sans compte de paiement, l'avis ne promet rien et renvoie vers l'agence", async () => {
    await bailPayeLe(30);
    await runRentDueReminders();
    const { html } = dernierEmail();
    expect(html).not.toMatch(MOYENS);
    expect(html).not.toContain("Régler mon loyer");
    expect(html).toContain("adressez-vous à votre agence");
    expect(html).toContain("Voir mon avis");
  });

  it("avec un compte actif, l'avis cite le Mobile Money, sans nommer d'opérateur ni la carte", async () => {
    const { manager } = await bailPayeLe(30);
    await ouvrirPaiementEnLigne(manager.id);
    await runRentDueReminders();
    const { html } = dernierEmail();
    expect(html).toContain("Paiement en ligne accepté : Mobile Money.");
    expect(html).toContain("Régler mon loyer");
    expect(html).not.toMatch(/Wave|Orange Money|MTN|carte bancaire/i);
  });

  it("un compte suspendu, ou d'une autre agence, ne fait rien citer", async () => {
    const { manager } = await bailPayeLe(30);
    await ouvrirPaiementEnLigne(manager.id);
    await basculerCompteAgence(manager.id, false);
    const autre = await createManager();
    await ouvrirPaiementEnLigne(autre.id);
    await runRentDueReminders();
    expect(dernierEmail().html).not.toMatch(MOYENS);
  });

  it("le rappel avant échéance et la relance suivent la même règle", async () => {
    const proche = await bailPayeLe(30);
    await runUpcomingRentDueReminders();
    expect(dernierEmail().html).toContain("Voir mon avis");
    expect(dernierEmail().html).not.toContain("Régler mon loyer");

    const retard = await bailPayeLe(5);
    await testDb
      .insert(agencySettings)
      .values({ userId: retard.manager.id, overdueRemindersEnabled: true } as typeof agencySettings.$inferInsert)
      .onConflictDoUpdate({ target: agencySettings.userId, set: { overdueRemindersEnabled: true } });
    await runOverdueReminders();
    expect(dernierEmail().html).toContain("adressez-vous à votre agence");
    expect(dernierEmail().html).not.toContain("depuis votre espace locataire");

    await ouvrirPaiementEnLigne(proche.manager.id);
    await testDb.update(invoices).set({ dueSoonReminderSentAt: null }).where(eq(invoices.id, proche.invoice.id));
    await runUpcomingRentDueReminders();
    expect(dernierEmail().html).toContain("Régler mon loyer maintenant");
  });

  it("aucune langue ne nomme un opérateur", () => {
    for (const langue of LANGUES) {
      const t = TEXTES_LOCATAIRE[langue].avisEcheance;
      expect(t.moyens(Object.values(t.nomsMoyens).join(", ")) + t.sansPaiement).not.toMatch(/Wave|Orange|MTN|PayDunya/);
    }
  });
});
