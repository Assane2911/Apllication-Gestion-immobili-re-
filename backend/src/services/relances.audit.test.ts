import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { activityLogs, agencySettings, contractCotenants, contractGuarantors, invoices } from "../db/schema";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import * as colocationService from "./colocation.service";
import * as emailService from "./email.service";
import { runOverdueReminders } from "./relances.service";
import * as whatsappService from "./whatsapp.service";

/**
 * Audit par sabotage de relances.service.ts — 150 mutations jouées, 125 attrapées par les tests existants, 25 survivantes :
 * 14 tuées par ce fichier, 11 équivalentes (aucun comportement observable ne les distingue de l'original).
 *
 * Équivalentes (11) :
 *  - plancher `Math.max(1, grace)` du seuil de grâce (1) : avec une grâce nulle, un retard de 0 jour donne le niveau `1 + floor(-1 / intervalle)` = 0.
 *  - sélection SQL redondante avec le calcul qui suit (7) : facture réglée incluse (`reste <= 0` l'écarte), échéance du jour incluse
 *    (niveau 0), niveau maximal inclus ou condition de niveau retirée (`niveau <= precedent` l'écarte).
 *  - garde `niveau <= precedent` (3 variantes : `<`, condition retirée, `niveau === 0` retiré) : la réclamation `WHERE niveau < nouveauNiveau` ne
 *    touche aucune ligne quand le niveau est déjà atteint, et l'envoi s'arrête à `if (!reclamee) return`.
 *  - repli `|| "EUR"` de la devise (1) : `invoices.currency` est `NOT NULL DEFAULT 'EUR'`.
 *  - agences sans relance activée (1) : sans le retour anticipé, la sélection vide donne le même résultat `{ sent: 0, echecs: 0, interrompu: false }`.
 *  - `"error" in resultatGarant || resultatGarant.error` (1) : `sendEmail` ne renvoie jamais une clé `error` fausse (`{ simulated }`, `{ simulated, messageId }`
 *    ou `{ simulated: false, error: true }`).
 */
const original = { ...env.whatsapp };
let envoi: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 12, 9));
  envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  env.whatsapp.templateNameOverdue = "relance_impaye";
});
afterEach(() => {
  Object.assign(env.whatsapp, original);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function agence(plan: "ENTERPRISE" | "STARTER" = "ENTERPRISE", reglages: Partial<typeof agencySettings.$inferInsert> = {}) {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: plan });
  await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence Teranga", overdueRemindersEnabled: true, ...reglages });
  const property = await createProperty(manager.id, { title: "Studio A" });
  const locataire = (extra: Parameters<typeof createTenant>[1] = {}) => createTenant(manager.id, { email: "awa@example.com", firstName: "Awa", lastName: "Sow", phone: "+221770000001", ...extra });
  const bail = async (tenantExtra: Parameters<typeof createTenant>[1] = {}) => {
    const tenant = await locataire(tenantExtra);
    const contract = await createContract(property.id, tenant.id, { status: "ACTIVE" });
    return { tenant, contract };
  };
  return { manager, property, bail };
}

/** Facture échue le `jour` octobre 2026 (le 12 octobre : 7 jours de retard pour un 5). */
const facture = (contractId: string, jour: number, extra: Partial<typeof invoices.$inferInsert> = {}) =>
  createInvoice(contractId, { periodMonth: 10, periodYear: 2026, amount: 500, status: "LATE", dueDate: new Date(2026, 9, jour), ...extra });
const niveauDe = async (id: string) => (await testDb.select().from(invoices).where(eq(invoices.id, id)))[0].overdueReminderLevel as number;
const journal = (managerId: string, action: string) =>
  testDb.select().from(activityLogs).where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action)));

describe("runOverdueReminders : aucune agence (audit)", () => {
  it("sans agence qui relance, le compte rendu est exactement { sent: 0, echecs: 0, interrompu: false }", async () => {
    const m = await agence("ENTERPRISE", { overdueRemindersEnabled: false });
    const { contract } = await m.bail();
    await facture(contract.id, 5);

    expect(await runOverdueReminders()).toEqual({ sent: 0, echecs: 0, interrompu: false });
  });
});

describe("runOverdueReminders : réclamation et relâchement (audit)", () => {
  it("la réclamation ne touche que la facture relancée : une facture dans le délai de grâce garde son niveau", async () => {
    const m = await agence();
    const a = await m.bail();
    const b = await m.bail({ email: "b@example.com" });
    const relancee = await facture(a.contract.id, 5);
    const enGrace = await facture(b.contract.id, 10);

    await runOverdueReminders();

    expect(await niveauDe(relancee.id)).toBe(1);
    expect(await niveauDe(enGrace.id)).toBe(0);
  });

  it("l'échec d'un e-mail ne relâche que sa facture : une autre facture déjà relancée garde son niveau", async () => {
    const m = await agence();
    const a = await m.bail();
    const b = await m.bail({ email: "b@example.com" });
    const enEchec = await facture(a.contract.id, 5);
    const dejaRelancee = await facture(b.contract.id, 1, { dueDate: new Date(2026, 8, 20), periodMonth: 9, overdueReminderLevel: 2 });
    envoi.mockImplementation((async (to: string) => (to === "awa@example.com" ? { simulated: false, error: true } : { simulated: true })) as never);

    const res = await runOverdueReminders();

    expect(res).toMatchObject({ sent: 0, echecs: 1 });
    expect(await niveauDe(enEchec.id)).toBe(0);
    expect(await niveauDe(dejaRelancee.id)).toBe(2);
  });
});

describe("runOverdueReminders : WhatsApp (audit)", () => {
  it("envoie au locataire, à son nom avec civilité, le lien du portail, et journalise le motif d'un échec WhatsApp", async () => {
    const m = await agence();
    const { contract } = await m.bail({ civility: "M" });
    await facture(contract.id, 5);
    const whatsapp = vi.spyOn(whatsappService, "envoyerMessageWhatsapp").mockResolvedValue({ simulated: false, error: true, raison: "numero_invalide" } as never);

    const res = await runOverdueReminders();

    expect(res).toMatchObject({ sent: 1, echecs: 0 });
    expect(whatsapp).toHaveBeenCalledTimes(1);
    const variables = whatsapp.mock.calls[0][2] as Record<string, string>;
    expect(variables["1"]).toBe("Monsieur Awa Sow");
    expect(variables["6"]).toBe(`${env.frontendUrl}/portail/paiements`);
    const [echec] = await journal(m.manager.id, "reminder.whatsapp_failed");
    expect(echec.details).toContain("1 message WhatsApp non délivré");
    expect(echec.details).toContain("dernier motif : numero_invalide");
  });

  it("sans la formule Pro, rien n'est tenté sur WhatsApp et aucun échec n'est journalisé", async () => {
    const m = await agence("STARTER");
    const { contract } = await m.bail();
    await facture(contract.id, 5);
    const whatsapp = vi.spyOn(whatsappService, "envoyerMessageWhatsapp");

    const res = await runOverdueReminders();

    expect(res).toMatchObject({ sent: 1 });
    expect(whatsapp).not.toHaveBeenCalled();
    expect(await journal(m.manager.id, "reminder.whatsapp_failed")).toHaveLength(0);
  });

  it("les copies WhatsApp aux colocataires : un échec compté avec son motif, aucun échec aucune ligne de journal", async () => {
    const m = await agence();
    const { contract } = await m.bail();
    await facture(contract.id, 5);
    vi.spyOn(whatsappService, "envoyerMessageWhatsapp").mockResolvedValue({ simulated: false } as never);
    const copies = vi.spyOn(colocationService, "envoyerCopieWhatsappAuxColocataires");

    copies.mockResolvedValueOnce({ envoyees: 1, echecs: 0 });
    await runOverdueReminders();
    expect(await journal(m.manager.id, "reminder.whatsapp_failed")).toHaveLength(0);

    vi.setSystemTime(new Date(2026, 9, 20)); // niveau 2
    copies.mockResolvedValueOnce({ envoyees: 0, echecs: 2, dernierMotif: "numero_invalide" });
    await runOverdueReminders();
    const [echec] = await journal(m.manager.id, "reminder.whatsapp_failed");
    expect(echec.details).toContain("2 messages WhatsApp non délivrés");
    expect(echec.details).toContain("dernier motif : numero_invalide");
  });
});

describe("runOverdueReminders : colocataires, garants et journal (audit)", () => {
  it("la copie au colocataire porte SON nom, pas celui du titulaire", async () => {
    const m = await agence();
    const { contract } = await m.bail();
    const coloc = await createTenant(m.manager.id, { email: "binta@example.com", firstName: "Binta", lastName: "Kane" });
    await testDb.insert(contractCotenants).values({ contractId: contract.id, tenantId: coloc.id });
    await facture(contract.id, 5);

    await runOverdueReminders();

    const copie = envoi.mock.calls.find((c: unknown[]) => c[0] === "binta@example.com")!;
    expect(copie[2]).toContain("Binta Kane");
    expect(copie[2]).not.toContain("Awa Sow");
  });

  it("n'avertit que les garants du bail relancé, pas ceux d'un autre bail", async () => {
    const m = await agence("ENTERPRISE", { overdueNotifyGuarantors: true });
    const a = await m.bail();
    const b = await m.bail({ email: "b@example.com" });
    await testDb.insert(contractGuarantors).values({ contractId: a.contract.id, firstName: "Ibrahima", lastName: "Fall", phone: "+221771234567", email: "garant-a@example.com" });
    await testDb.insert(contractGuarantors).values({ contractId: b.contract.id, firstName: "Moussa", lastName: "Ba", phone: "+221771234568", email: "garant-b@example.com" });
    await facture(a.contract.id, 1, { dueDate: new Date(2026, 8, 12) }); // 30 jours : dernier niveau
    await facture(b.contract.id, 10); // dans le délai de grâce

    await runOverdueReminders();

    const destinataires = envoi.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(destinataires).toContain("garant-a@example.com");
    expect(destinataires).not.toContain("garant-b@example.com");
  });

  it("le journal nomme le locataire sans civilité : « Awa Sow — Studio A »", async () => {
    const m = await agence();
    const { contract } = await m.bail({ civility: "M" });
    await facture(contract.id, 5);

    await runOverdueReminders();

    const [ligne] = await journal(m.manager.id, "invoice.overdue_reminder");
    expect(ligne.entityLabel).toBe("Awa Sow — Studio A");
  });
});
