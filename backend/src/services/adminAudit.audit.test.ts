import type { Request } from "express";
import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import { adminAuditLogs } from "../db/schema";
import { createAdmin, createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import {
  ADMIN_AUDIT_ACTION_LABELS,
  ADMIN_AUDIT_ACTIONS,
  actionFinanciere,
  logAdminAction,
  PREFIXES_ACTIONS_FINANCIERES,
} from "./adminAudit.service";

// Même doublure que admin.audit.test.ts : captureException devient espionnable.
vi.mock("@sentry/node", () => ({
  init: () => {},
  setupExpressErrorHandler: () => {},
  flush: async () => true,
  captureException: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(Sentry.captureException).mockClear();
});

/**
 * Audit par sabotage de adminAudit.service.ts : 71 variantes du code ont été introduites une à une.
 * Les tests existants (admin.audit.test.ts et ceux des contrôleurs d'administration) en attrapaient 21. Les 50 autres
 * se répartissent ainsi :
 *
 *  - 49 tuées par ce fichier : la liste fermée des 21 actions et leurs 21 libellés (écrits ici en toutes lettres : le filtre
 *    de la page d'audit et le CSV remis au comptable en dépendent), les cinq façons de se tromper dans `actionFinanciere`,
 *    l'administrateur retrouvé par son identifiant (et non le premier compte venu), la cible et son libellé laissés vides,
 *    le message écrit en console et le masquage des valeurs de la requête, l'erreur et la source envoyées à Sentry.
 *  - 1 équivalente, non testable : `if (admin) adminEmail = admin.email` sans le `if`. La colonne `admin_id` est une clé
 *    étrangère vers `users` : un administrateur introuvable ferait déjà échouer l'insertion, avec le même effet (aucune
 *    ligne écrite, erreur remontée à Sentry).
 *
 * À noter : `actionFinanciere` n'est appelée nulle part dans le code de production (la purge de conservation.service.ts
 * utilise directement `PREFIXES_ACTIONS_FINANCIERES`). Elle est testée ici parce qu'elle est exportée et documentée comme
 * la règle de reconnaissance ; la retirer serait une décision à part.
 */
describe("liste fermée des actions et libellés", () => {
  it("la liste des actions journalisables est exactement celle-ci, dans cet ordre", () => {
    expect([...ADMIN_AUDIT_ACTIONS]).toEqual([
      "subscription.bank_transfer.confirm",
      "subscription.bank_transfer.reject",
      "platform.bank_details.update",
      "platform.maintenance.schedule",
      "platform.maintenance.cancel",
      "platform.maintenance.end",
      "manager.suspend",
      "manager.reactivate",
      "manager.delete",
      "manager.trial_reminder",
      "user.message",
      "subscription.grant_days",
      "subscription.change_plan",
      "subscription.grant_unlimited",
      "subscription.revoke_unlimited",
      "listing.hide",
      "listing.restore",
      "listing.feature",
      "listing.unfeature",
      "export.managers",
      "export.audit",
    ]);
  });

  it("chaque action a son libellé français, tel qu'il sort dans le CSV du comptable", () => {
    expect(ADMIN_AUDIT_ACTION_LABELS).toEqual({
      "subscription.bank_transfer.confirm": "Virement confirmé",
      "subscription.bank_transfer.reject": "Virement rejeté",
      "platform.bank_details.update": "Coordonnées bancaires modifiées",
      "platform.maintenance.schedule": "Maintenance programmée",
      "platform.maintenance.cancel": "Maintenance annulée",
      "platform.maintenance.end": "Maintenance terminée",
      "manager.suspend": "Compte suspendu",
      "manager.reactivate": "Suspension levée",
      "manager.delete": "Compte supprimé",
      "manager.trial_reminder": "Rappel de fin d'essai envoyé",
      "user.message": "Message envoyé à un compte",
      "subscription.grant_days": "Jours offerts",
      "subscription.change_plan": "Formule modifiée",
      "subscription.grant_unlimited": "Accès illimité accordé",
      "subscription.revoke_unlimited": "Accès illimité retiré",
      "listing.hide": "Annonce masquée",
      "listing.restore": "Annonce rétablie",
      "listing.feature": "Annonce mise en avant",
      "listing.unfeature": "Mise en avant retirée",
      "export.managers": "Export des gestionnaires",
      "export.audit": "Export du journal d'audit",
    });
  });
});

describe("actionFinanciere : une pièce financière se reconnaît à son préfixe, au début de l'action", () => {
  it("les préfixes protégés sont « subscription. » et « platform.bank_details. »", () => {
    expect([...PREFIXES_ACTIONS_FINANCIERES]).toEqual(["subscription.", "platform.bank_details."]);
  });

  it("reconnaît chaque action financière de la liste, sous l'un ou l'autre préfixe", () => {
    expect(actionFinanciere("subscription.grant_days")).toBe(true);
    expect(actionFinanciere("subscription.bank_transfer.confirm")).toBe(true);
    expect(actionFinanciere("platform.bank_details.update")).toBe(true);
    expect(actionFinanciere("subscription.une_action_future")).toBe(true);
  });

  it("refuse toute autre action, y compris celles qui contiennent le préfixe ailleurs qu'au début", () => {
    for (const action of ADMIN_AUDIT_ACTIONS.filter((a) => !a.startsWith("subscription.") && !a.startsWith("platform.bank_details."))) {
      expect(actionFinanciere(action)).toBe(false);
    }
    expect(actionFinanciere("xsubscription.grant_days")).toBe(false);
    expect(actionFinanciere("manager.subscription.grant_days")).toBe(false);
    expect(actionFinanciere("platform.maintenance.end")).toBe(false);
  });

  it("le préfixe s'arrête au point : « subscriptions.x » et « subscription » seul ne sont pas financiers", () => {
    expect(actionFinanciere("subscriptions.grant_days")).toBe(false);
    expect(actionFinanciere("subscription")).toBe(false);
    expect(actionFinanciere("platform.bank_details")).toBe(false);
    expect(actionFinanciere("platform.bank_detailsX.update")).toBe(false);
  });
});

describe("logAdminAction : ce qui est écrit dans le journal", () => {
  const requete = (userId: string) => ({ user: { userId } }) as unknown as Request;

  it("retrouve l'administrateur par son identifiant, même quand d'autres comptes existent avant lui", async () => {
    await createManager();
    await createManager();
    const admin = await createAdmin();

    await logAdminAction({ req: requete(admin.id), action: "manager.suspend" });

    const [ligne] = await testDb.select().from(adminAuditLogs);
    expect(ligne).toMatchObject({ adminId: admin.id, adminEmail: admin.email, action: "manager.suspend" });
  });

  it("sans cible ni détail, la cible et son libellé restent vides (null en base)", async () => {
    const admin = await createAdmin();

    await logAdminAction({ req: requete(admin.id), action: "export.audit" });

    const [ligne] = await testDb.select().from(adminAuditLogs);
    expect(ligne.targetUserId).toBeNull();
    expect(ligne.targetLabel).toBeNull();
    expect(ligne.details).toBeNull();
  });

  it("enregistre la cible, son libellé et le détail tels quels", async () => {
    const admin = await createAdmin();

    await logAdminAction({
      req: requete(admin.id),
      action: "manager.suspend",
      targetUserId: "cible-1",
      targetLabel: "agence@example.com",
      details: "Impayé répété",
    });

    const [ligne] = await testDb.select().from(adminAuditLogs);
    expect(ligne).toMatchObject({ targetUserId: "cible-1", targetLabel: "agence@example.com", details: "Impayé répété" });
  });
});

describe("logAdminAction : un échec d'écriture ne fait pas échouer l'action, mais reste visible", () => {
  async function provoquerUnePanne(erreur: Error) {
    const admin = await createAdmin();
    const console_ = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = db.insert.bind(db);
    vi.spyOn(db, "insert").mockImplementation(((table: unknown) => {
      if (table === adminAuditLogs) throw erreur;
      return insert(table as never);
    }) as never);

    await expect(logAdminAction({ req: { user: { userId: admin.id } } as unknown as Request, action: "manager.suspend" })).resolves.toBeUndefined();
    return console_;
  }

  it("écrit un message en console, avec l'erreur dont les valeurs de la requête sont masquées", async () => {
    const erreur = new Error("Failed query: insert into admin_audit_logs\nparams: awa@exemple.sn,secret");

    const console_ = await provoquerUnePanne(erreur);

    expect(console_).toHaveBeenCalledTimes(1);
    const [message, loggee] = console_.mock.calls[0];
    expect(message).toBe("[admin-audit] Échec de l'enregistrement du journal d'audit:");
    expect((loggee as Error).message).toContain("[valeurs masquées]");
    expect((loggee as Error).message).not.toContain("awa@exemple.sn");
  });

  it("remonte l'erreur à Sentry, avec la source du service", async () => {
    const erreur = new Error("panne journal");

    await provoquerUnePanne(erreur);

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [capturee, contexte] = vi.mocked(Sentry.captureException).mock.calls[0];
    expect(capturee).toBe(erreur);
    expect(contexte).toEqual({ tags: { source: "adminAudit.service.logAdminAction" } });
  });
});
