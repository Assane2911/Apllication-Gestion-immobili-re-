import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLogs, adminAuditLogs, contractCotenants, listingLeads, listings, rateLimitHits, users } from "../db/schema";
import { createContract, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { jourDecale } from "../utils/dates";
import { donneesArriveesAEcheance, purgerDonneesDeLaPlateforme } from "./conservation.service";

/**
 * Audit par sabotage de conservation.service.ts (purge automatique des données de la plateforme et signalement des données arrivées à
 * échéance). 83 mutations du service ont été jouées contre conservation.test.ts et conservation.controller.test.ts : 43 survivaient.
 * Ce fichier en tue 39 ; les 4 autres n'ont aucun effet observable. Presque toutes touchaient des BORNES : les durées (un jour de plus ou de moins) et
 * le seuil exact, que les tests existants n'approchaient jamais. L'horloge est figée pour que chaque seuil soit connu à la milliseconde.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - retirer `continue` après l'ajout d'une fiche sans bail : la ligne est ensuite évaluée comme « bail clos », mais sans bail il n'y a
 *    pas de date de fin, donc rien n'est ajouté une seconde fois ;
 *  - signaler une fin de bail « sans date » : `contracts.endDate` est obligatoire en base, la date n'est donc jamais absente ;
 *  - la jointure sur `tenants` et le filtre d'agence de la lecture des colocations : elles ne produisent des entrées que pour d'autres
 *    agences, et ces entrées ne sont jamais consultées (la table est indexée par locataire).
 */
const MAINTENANT = new Date(2026, 8, 24, 12);
const H = 3_600_000;
/**
 * Les durées sont écrites ICI, en dur, et non lues dans `DUREES` : un test qui lirait la constante du service suivrait sa valeur au lieu
 * de la vérifier (une durée passée de 365 à 364 jours déplacerait le seuil du test avec elle). Ce sont les repères du service : un an
 * pour les journaux, trois mois pour une fiche sans bail, cinq ans après un bail, trois ans pour une demande de contact.
 */
const DUREES = { journauxJours: 365, journalAdminJours: 365, ficheSansBailJours: 90, apresFinDeBailJours: 5 * 365, leadProspectionJours: 3 * 365 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MAINTENANT);
});
afterEach(() => {
  vi.useRealTimers();
});

const jours = (n: number) => jourDecale(-n, MAINTENANT);
const decale = (d: Date, heures: number) => new Date(d.getTime() + heures * H);

describe("purge : jetons périmés", () => {
  it("purge chaque jeton périmé séparément et laisse chaque jeton encore valide", async () => {
    const resetPerime = await createManager({ resetPasswordTokenHash: "reset-perime", resetPasswordExpiresAt: decale(MAINTENANT, -1) });
    const confirmationPerimee = await createManager({ emailVerificationTokenHash: "confirmation-perimee", emailVerificationExpiresAt: decale(MAINTENANT, -1) });
    const resetValide = await createManager({ resetPasswordTokenHash: "reset-valide", resetPasswordExpiresAt: decale(MAINTENANT, 1) });
    const confirmationValide = await createManager({ emailVerificationTokenHash: "confirmation-valide", emailVerificationExpiresAt: decale(MAINTENANT, 1) });

    const resultat = await purgerDonneesDeLaPlateforme();

    const lire = async (id: string) => (await testDb.select().from(users)).find((u: { id: string }) => u.id === id);
    expect(await lire(resetPerime.id)).toMatchObject({ resetPasswordTokenHash: null, resetPasswordExpiresAt: null });
    expect(await lire(confirmationPerimee.id)).toMatchObject({ emailVerificationTokenHash: null, emailVerificationExpiresAt: null });
    expect(await lire(resetValide.id)).toMatchObject({ resetPasswordTokenHash: "reset-valide" });
    expect(await lire(confirmationValide.id)).toMatchObject({ emailVerificationTokenHash: "confirmation-valide" });
    expect(resultat.jetonsEffaces).toBe(2);
  });
});

describe("purge : journal d'activité (un an)", () => {
  it("garde ce qui date de moins d'un an et le seuil exact, efface ce qui le dépasse d'une demi-journée", async () => {
    const manager = await createManager();
    const seuil = jours(DUREES.journauxJours);
    const entree = (libelle: string, createdAt: Date) => ({ managerId: manager.id, actorLabel: manager.email, action: "property.create", entityType: "property", entityLabel: libelle, createdAt });
    await testDb.insert(activityLogs).values([
      entree("recente", jours(30)),
      entree("juste-avant-le-seuil", decale(seuil, 12)),
      entree("seuil-exact", seuil),
      entree("juste-apres-le-seuil", decale(seuil, -12)),
      entree("tres-ancienne", jours(800)),
    ]);

    const resultat = await purgerDonneesDeLaPlateforme();

    const restantes = (await testDb.select().from(activityLogs)).map((l: { entityLabel: string }) => l.entityLabel).sort();
    expect(restantes).toEqual(["juste-avant-le-seuil", "recente", "seuil-exact"]);
    expect(resultat.journauxEffaces).toBe(2);
  });
});

describe("purge : journal d'audit de l'administration (un an, sauf les pièces financières)", () => {
  const entree = (action: string, createdAt: Date) => ({ adminEmail: "admin@test.local", action, targetLabel: "agence@test.local", details: "x", createdAt });
  const restantes = async () => (await testDb.select().from(adminAuditLogs)).map((l: { action: string }) => l.action).sort();

  it("garde le seuil exact et ce qui est plus récent, efface au-delà d'une demi-journée", async () => {
    const seuil = jours(DUREES.journalAdminJours);
    await testDb.insert(adminAuditLogs).values([
      entree("manager.suspend.recent", jours(30)),
      entree("manager.suspend.juste-avant", decale(seuil, 12)),
      entree("manager.suspend.seuil", seuil),
      entree("manager.suspend.juste-apres", decale(seuil, -12)),
    ]);

    const resultat = await purgerDonneesDeLaPlateforme();

    expect(await restantes()).toEqual(["manager.suspend.juste-avant", "manager.suspend.recent", "manager.suspend.seuil"]);
    expect(resultat.journauxAdminEfface).toBe(1);
  });

  it("ne protège que les actions qui COMMENCENT par un préfixe financier : le même mot au milieu d'une action n'est pas protégé", async () => {
    await testDb.insert(adminAuditLogs).values([
      entree("subscription.grant", jours(900)),
      entree("platform.bank_details.update", jours(900)),
      entree("listing.subscription.note", jours(900)),
      entree("manager.platform.bank_details.vue", jours(900)),
    ]);

    await purgerDonneesDeLaPlateforme();

    expect(await restantes()).toEqual(["platform.bank_details.update", "subscription.grant"]);
  });
});

describe("purge : compteurs de limitation de fréquence (un jour de marge)", () => {
  it("garde ce qui a expiré depuis moins d'un jour calendaire et ce qui est en cours, efface le reste", async () => {
    const seuil = jours(1);
    await testDb.insert(rateLimitHits).values([
      { cle: "en-cours", hits: 1, resetAt: decale(MAINTENANT, 1) },
      { cle: "expire-dans-la-marge", hits: 2, resetAt: decale(seuil, 12) },
      { cle: "expire-hors-de-la-marge", hits: 3, resetAt: decale(seuil, -12) },
    ]);

    const resultat = await purgerDonneesDeLaPlateforme();

    const restants = (await testDb.select().from(rateLimitHits)).map((r: { cle: string }) => r.cle).sort();
    expect(restants).toEqual(["en-cours", "expire-dans-la-marge"]);
    expect(resultat.compteursEfface).toBe(1);
  });
});

describe("signalement : fiches sans bail (trois mois)", () => {
  it("signale au-delà du seuil, jamais le seuil exact, les plus récentes d'abord", async () => {
    const manager = await createManager();
    const seuil = jours(DUREES.ficheSansBailJours);
    await createTenant(manager.id, { lastName: "Ancienne", createdAt: jours(200) });
    await createTenant(manager.id, { lastName: "JusteApres", createdAt: decale(seuil, -12) });
    await createTenant(manager.id, { lastName: "Seuil", createdAt: seuil });
    await createTenant(manager.id, { lastName: "JusteAvant", createdAt: decale(seuil, 12) });

    const echeances = await donneesArriveesAEcheance(manager.id);

    expect(echeances.fichesSansBail.map((t) => t.lastName)).toEqual(["JusteApres", "Ancienne"]);
  });
});

describe("signalement : baux terminés depuis plus de cinq ans", () => {
  /** Une fiche, avec un bail sur un bien à part. */
  async function ficheAvecBail(manager: { id: string }, nom: string, endDate: Date, status: "ACTIVE" | "ENDED" = "ENDED") {
    const bien = await createProperty(manager.id);
    const locataire = await createTenant(manager.id, { lastName: nom });
    const bail = await createContract(bien.id, locataire.id, { startDate: new Date(2010, 0, 1), endDate, status });
    return { locataire, bail };
  }
  const signales = async (managerId: string) => (await donneesArriveesAEcheance(managerId)).bauxClosDepuisLongtemps.map((t) => t.lastName).sort();

  it("la limite est de cinq ans : ni quatre ans, ni le seuil exact, ni une demi-journée avant ; une demi-journée après, oui", async () => {
    const manager = await createManager();
    const seuil = jours(DUREES.apresFinDeBailJours);
    await ficheAvecBail(manager, "QuatreAns", jours(4 * 365));
    await ficheAvecBail(manager, "JusteAvant", decale(seuil, 12));
    await ficheAvecBail(manager, "Seuil", seuil);
    await ficheAvecBail(manager, "JusteApres", decale(seuil, -12));
    await ficheAvecBail(manager, "TresAncien", jours(3000));

    expect(await signales(manager.id)).toEqual(["JusteApres", "TresAncien"]);
  });

  it("rend la date de fin du dernier bail pour chaque fiche signalée", async () => {
    const manager = await createManager();
    const fin = jours(2200);
    await ficheAvecBail(manager, "Parti", fin);
    const [ligne] = (await donneesArriveesAEcheance(manager.id)).bauxClosDepuisLongtemps;
    expect(new Date(ligne.finDuDernierBail as Date).getTime()).toBe(fin.getTime());
  });

  it("retient le bail qui finit en DERNIER : un locataire dont un bail récent est terminé n'est pas signalé", async () => {
    const manager = await createManager();
    const locataire = await createTenant(manager.id, { lastName: "DeuxBaux" });
    const premier = await createProperty(manager.id);
    const second = await createProperty(manager.id);
    await createContract(premier.id, locataire.id, { startDate: new Date(2010, 0, 1), endDate: jours(2400), status: "ENDED" });
    await createContract(second.id, locataire.id, { startDate: new Date(2020, 0, 1), endDate: jours(700), status: "ENDED" });

    expect(await signales(manager.id)).toEqual([]);
  });

  it("un bail en cours écarte toute échéance, même quand sa date de fin est dépassée de plusieurs années", async () => {
    const manager = await createManager();
    await ficheAvecBail(manager, "EnCours", jours(2400), "ACTIVE");
    // Un seul bail en cours suffit : ni le nombre de baux, ni les autres baux terminés n'y changent rien.
    const autre = await ficheAvecBail(manager, "EnCoursEtTermine", jours(2400), "ACTIVE");
    const ancien = await createProperty(manager.id);
    await createContract(ancien.id, autre.locataire.id, { startDate: new Date(2005, 0, 1), endDate: jours(3000), status: "ENDED" });

    expect(await signales(manager.id)).toEqual([]);
  });
});

describe("signalement : colocataires", () => {
  async function bailDe(manager: { id: string }, nom: string, endDate: Date, status: "ACTIVE" | "ENDED" = "ENDED") {
    const bien = await createProperty(manager.id);
    const titulaire = await createTenant(manager.id, { lastName: nom });
    const bail = await createContract(bien.id, titulaire.id, { startDate: new Date(2010, 0, 1), endDate, status });
    return { titulaire, bail };
  }
  const colocataire = async (manager: { id: string }, nom: string, contractIds: string[]) => {
    const locataire = await createTenant(manager.id, { lastName: nom });
    for (const contractId of contractIds) await testDb.insert(contractCotenants).values({ contractId, tenantId: locataire.id });
    return locataire;
  };
  const fiches = async (managerId: string) => (await donneesArriveesAEcheance(managerId)).bauxClosDepuisLongtemps;
  const noms = (liste: { lastName: string }[]) => liste.map((t) => t.lastName).sort();

  it("un bail en cours occupé en colocation écarte l'échéance, même quand sa date de fin est dépassée de plusieurs années", async () => {
    const manager = await createManager();
    const hote = await bailDe(manager, "HoteEnCours", jours(2400), "ACTIVE");
    await colocataire(manager, "OccupantEnCours", [hote.bail.id]);

    expect(noms(await fiches(manager.id))).toEqual([]);
  });

  it("un bail terminé occupé en colocation est signalé, comme un bail terminé dont on est titulaire", async () => {
    const manager = await createManager();
    const hote = await bailDe(manager, "HoteParti", jours(2400));
    await colocataire(manager, "OccupantParti", [hote.bail.id]);

    expect(noms(await fiches(manager.id))).toEqual(["HoteParti", "OccupantParti"]);
  });

  it("avec plusieurs colocations, c'est la fin la plus tardive qui compte, quel que soit l'ordre", async () => {
    const manager = await createManager();
    const ancien = await bailDe(manager, "HoteAncien", jours(2600));
    const recent = await bailDe(manager, "HoteRecent", jours(700));
    // Le lien vers le bail ancien est enregistré en premier.
    await colocataire(manager, "Multiple", [ancien.bail.id, recent.bail.id]);

    expect(noms(await fiches(manager.id))).toEqual(["HoteAncien"]);
  });

  it("la date de fin affichée est la plus tardive entre le bail du titulaire et celui de la colocation", async () => {
    const manager = await createManager();
    const hoteAncien = await bailDe(manager, "HoteAncien", jours(2600));
    const hoteRecent = await bailDe(manager, "HoteRecent", jours(2200));
    // Titulaire d'un bail terminé il y a 2 200 jours, et colocataire d'un bail terminé il y a 2 600 jours : 2 200 jours.
    const titulaireTardif = await bailDe(manager, "TitulaireTardif", jours(2200));
    await testDb.insert(contractCotenants).values({ contractId: hoteAncien.bail.id, tenantId: titulaireTardif.titulaire.id });
    // Titulaire d'un bail terminé il y a 2 600 jours, et colocataire d'un bail terminé il y a 2 200 jours : 2 200 jours.
    const colocTardive = await bailDe(manager, "ColocTardive", jours(2600));
    await testDb.insert(contractCotenants).values({ contractId: hoteRecent.bail.id, tenantId: colocTardive.titulaire.id });

    const parNom = new Map((await fiches(manager.id)).map((t) => [t.lastName, new Date(t.finDuDernierBail as Date).getTime()]));
    expect(parNom.get("TitulaireTardif")).toBe(jours(2200).getTime());
    expect(parNom.get("ColocTardive")).toBe(jours(2200).getTime());
  });
});

describe("signalement : demandes de contact (trois ans) et réponse", () => {
  async function annonce(managerId: string) {
    const [a] = await testDb.insert(listings).values({ managerId, title: "Villa", description: "Belle villa", price: 100000, location: "Dakar", country: "SN" }).returning();
    return a;
  }
  const demande = async (listingId: string, managerId: string, nom: string, createdAt: Date) => {
    const [l] = await testDb.insert(listingLeads).values({ listingId, managerId, prospectName: nom, prospectEmail: `${nom}@test.local`, prospectPhone: "+221771234567", createdAt }).returning();
    return l;
  };

  it("signale au-delà du seuil, jamais le seuil exact, la plus récente d'abord", async () => {
    const manager = await createManager();
    const bien = await annonce(manager.id);
    const seuil = jours(DUREES.leadProspectionJours);
    await demande(bien.id, manager.id, "TresAncienne", jours(2000));
    await demande(bien.id, manager.id, "JusteApres", decale(seuil, -12));
    await demande(bien.id, manager.id, "Seuil", seuil);
    await demande(bien.id, manager.id, "JusteAvant", decale(seuil, 12));

    const echeances = await donneesArriveesAEcheance(manager.id);

    expect(echeances.leadsAnciens.map((l) => l.prospectName)).toEqual(["JusteApres", "TresAncienne"]);
  });

  it("rend le total (fiches, baux terminés et demandes), les durées appliquées et la date du calcul", async () => {
    const manager = await createManager();
    const bien = await annonce(manager.id);
    await createTenant(manager.id, { lastName: "SansBail", createdAt: jours(200) });
    const logement = await createProperty(manager.id);
    const parti = await createTenant(manager.id, { lastName: "Parti" });
    await createContract(logement.id, parti.id, { startDate: new Date(2010, 0, 1), endDate: jours(2400), status: "ENDED" });
    await demande(bien.id, manager.id, "Ancienne", jours(2000));

    const echeances = await donneesArriveesAEcheance(manager.id);

    expect(echeances.fichesSansBail).toHaveLength(1);
    expect(echeances.bauxClosDepuisLongtemps).toHaveLength(1);
    expect(echeances.leadsAnciens).toHaveLength(1);
    expect(echeances.total).toBe(3);
    expect(echeances.durees).toEqual(DUREES);
    expect(echeances.calculeLe).toBe(MAINTENANT.toISOString());
  });
});
