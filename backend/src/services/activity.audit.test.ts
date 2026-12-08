import { eq } from "drizzle-orm";
import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { activityLogs } from "../db/schema";
import { createManager, createTeamMember } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { effacerIdentiteDuJournal, logActivity } from "./activity.service";

// Audit par sabotage de activity.service.ts : l'acteur d'un collaborateur est LUI, pas le propriétaire ; effacement de
// l'identité d'une personne dans les deux colonnes du journal (adresses e-mail partout dans le texte, nom remplacé).
const requete = (user: Record<string, unknown>) => ({ user }) as unknown as Request;

describe("logActivity — acteur", () => {
  it("un collaborateur est nommé lui-même (identifiant et adresse), avec le libellé « Gestionnaire »", async () => {
    const proprietaire = await createManager();
    const collaborateur = await createTeamMember(proprietaire.id, { teamRole: "AGENT" });

    await logActivity({
      req: requete({ userId: proprietaire.id, collaboratorId: collaborateur.id, role: "MANAGER" }),
      managerId: proprietaire.id,
      action: "property.create",
      entityType: "property",
      entityId: "bien-1",
      entityLabel: "Studio A",
      details: "Bien ajouté",
    });

    const [ligne] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, proprietaire.id));
    expect(ligne.actorId).toBe(collaborateur.id);
    expect(ligne.actorLabel).toBe(`Gestionnaire (${collaborateur.email})`);
    expect(ligne.actorRole).toBe("MANAGER");
    expect(ligne.entityId).toBe("bien-1");
    expect(ligne.details).toBe("Bien ajouté");
  });

  it("le propriétaire est nommé lui-même quand il agit seul", async () => {
    const proprietaire = await createManager();
    await logActivity({ req: requete({ userId: proprietaire.id, role: "MANAGER" }), managerId: proprietaire.id, action: "a", entityType: "t", entityLabel: "l" });

    const [ligne] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, proprietaire.id));
    expect(ligne.actorId).toBe(proprietaire.id);
    expect(ligne.actorLabel).toBe(`Gestionnaire (${proprietaire.email})`);
  });
});

describe("effacerIdentiteDuJournal", () => {
  it("efface toute adresse e-mail et remplace le nom, dans le libellé ET dans les détails, chacun gardant son texte", async () => {
    const proprietaire = await createManager();
    await testDb.insert(activityLogs).values({
      managerId: proprietaire.id,
      actorLabel: "Gestionnaire (agence@exemple.com)",
      action: "tenant.create",
      entityType: "tenant",
      entityLabel: "Locataire ajouté : Awa Sow (awa.sow+loyer@exemple.com)",
      details: "Awa Sow a changé son adresse de awa@ancienne-adresse.sn vers awa.sow@nouvelle.adresse.com ; Awa Sow",
    });

    const { entityLabel, details } = effacerIdentiteDuJournal("Awa Sow", "Locataire anonymisé");
    await testDb.update(activityLogs).set({ entityLabel, details }).where(eq(activityLogs.managerId, proprietaire.id));

    const [ligne] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, proprietaire.id));
    expect(ligne.entityLabel).toBe("Locataire ajouté : Locataire anonymisé (adresse effacée)");
    expect(ligne.details).toBe("Locataire anonymisé a changé son adresse de adresse effacée vers adresse effacée ; Locataire anonymisé");
    // L'adresse du gestionnaire qui a agi est dans une autre colonne, que ceci ne touche jamais.
    expect(ligne.actorLabel).toBe("Gestionnaire (agence@exemple.com)");
  });

  it("laisse intact un texte sans nom ni adresse, et une adresse trop courte pour en être une", async () => {
    const proprietaire = await createManager();
    await testDb.insert(activityLogs).values({
      managerId: proprietaire.id,
      actorLabel: "x",
      action: "a",
      entityType: "t",
      entityLabel: "Bien Studio A",
      details: "contact a@b.c ou rien",
    });
    const { entityLabel, details } = effacerIdentiteDuJournal("Awa Sow", "Anonyme");
    await testDb.update(activityLogs).set({ entityLabel, details }).where(eq(activityLogs.managerId, proprietaire.id));
    const [ligne] = await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, proprietaire.id));
    expect(ligne.entityLabel).toBe("Bien Studio A");
    expect(ligne.details).toBe("contact a@b.c ou rien");
  });
});
