import { describe, expect, it } from "vitest";
import { leaseNotices } from "../db/schema";
import { createContract, createInspection, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { calculerDateDeSortie, congesActifsParBail, dernierMoisFacturable, etapesDeSortie, facturesApresLaSortie, indexDuMois } from "./conge.service";

/**
 * Audit par sabotage de conge.service.ts (les congés d'un bail : date de sortie, dernier mois facturé, factures après la sortie,
 * congés en cours d'une liste de baux, étapes de la sortie).
 * 71 mutations du service ont été jouées contre leaseNotice.test.ts, leaseNotice.audit.test.ts, leaseNotice.modification.test.ts,
 * miseEnDemeureCongeSolde.durcissement.test.ts, invoice.service.test.ts et soldeDeToutCompte.calcul.test.ts : 18 survivaient. Ce
 * fichier en tue 15 ; les 3 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - le `limit(1)` de `dernierMoisFacturable` : un bail n'a qu'un congé EN COURS à la fois (index unique sur les congés actifs), la
 *    requête ne ramène donc jamais plus d'une ligne ;
 *  - le test « liste vide » de `congesActifsParBail` : sans identifiant, `inArray` ne retient aucune ligne, la carte est vide de toute façon ;
 *  - le tri des états des lieux de sortie par date de création : `etapesDeSortie` ne lit que leur présence et leurs statuts, jamais leur ordre.
 *
 * Ces fonctions n'étaient vues qu'à travers les contrôleurs : on les appelle ici telles quelles, avec plusieurs baux pour que
 * le filtre par bail compte.
 */

const jour = (a: number, m: number, j: number) => new Date(Date.UTC(a, m - 1, j));

async function agence() {
  const manager = await createManager();
  const bien = await createProperty(manager.id, { title: "Villa A" });
  const locataire = await createTenant(manager.id);
  return { manager, bien, locataire };
}

/** Un bail de plus pour la même agence. */
async function unBail(managerId: string, titre: string, surcharges: Parameters<typeof createContract>[2] = {}) {
  const bien = await createProperty(managerId, { title: titre });
  const locataire = await createTenant(managerId);
  return createContract(bien.id, locataire.id, surcharges);
}

async function conge(managerId: string, contractId: string, surcharges: Partial<typeof leaseNotices.$inferInsert> = {}) {
  const [c] = await testDb
    .insert(leaseNotices)
    .values({
      contractId,
      managerId,
      givenBy: "TENANT",
      deliveryMode: "REGISTERED_MAIL",
      servedAt: jour(2026, 1, 10),
      periodValue: 2,
      periodUnit: "MONTHS",
      exitDate: jour(2026, 3, 10),
      ...surcharges,
    })
    .returning();
  return c;
}

describe("calculerDateDeSortie — un nombre de mois négatif remonte dans le temps", () => {
  it("retranche des mois à travers le changement d'année", () => {
    expect(calculerDateDeSortie(jour(2026, 1, 15), -1, "MONTHS")).toEqual(jour(2025, 12, 15));
    expect(calculerDateDeSortie(jour(2026, 3, 31), -1, "MONTHS")).toEqual(jour(2026, 2, 28));
    expect(calculerDateDeSortie(jour(2026, 2, 10), -14, "MONTHS")).toEqual(jour(2024, 12, 10));
  });
});

describe("indexDuMois", () => {
  it("compte l'année en douze mois et le mois à partir de zéro", () => {
    expect(indexDuMois(jour(2026, 1, 1))).toBe(2026 * 12);
    expect(indexDuMois(jour(2026, 3, 31))).toBe(2026 * 12 + 2);
    expect(indexDuMois(jour(2027, 1, 1)) - indexDuMois(jour(2026, 12, 31))).toBe(1);
  });
});

describe("dernierMoisFacturable", () => {
  it("rend le mois de sortie du congé EN COURS de CE bail, et rien pour un bail sans congé ou au congé retiré", async () => {
    const { manager, bien, locataire } = await agence();
    const avecConge = await createContract(bien.id, locataire.id);
    await conge(manager.id, avecConge.id, { exitDate: jour(2026, 3, 10) });
    const autre = await unBail(manager.id, "Villa B");
    await conge(manager.id, autre.id, { exitDate: jour(2027, 6, 30) });
    const sansConge = await unBail(manager.id, "Villa C");
    const retire = await unBail(manager.id, "Villa D");
    await conge(manager.id, retire.id, { status: "WITHDRAWN" });

    expect(await dernierMoisFacturable(avecConge.id)).toBe(2026 * 12 + 2);
    expect(await dernierMoisFacturable(autre.id)).toBe(2027 * 12 + 5);
    expect(await dernierMoisFacturable(sansConge.id)).toBeNull();
    expect(await dernierMoisFacturable(retire.id)).toBeNull();
  });

  it("lit le congé à travers le client qu'on lui passe (une transaction qui n'a pas encore validé)", async () => {
    const { manager, bien, locataire } = await agence();
    const bail = await createContract(bien.id, locataire.id);

    const dansLaTransaction = await testDb.transaction(async (tx: typeof testDb) => {
      await tx.insert(leaseNotices).values({
        contractId: bail.id,
        managerId: manager.id,
        givenBy: "TENANT",
        deliveryMode: "EMAIL",
        servedAt: jour(2026, 1, 10),
        periodValue: 1,
        periodUnit: "MONTHS",
        exitDate: jour(2026, 2, 10),
      });
      return dernierMoisFacturable(bail.id, tx as never);
    });

    expect(dansLaTransaction).toBe(2026 * 12 + 1);
  });
});

describe("facturesApresLaSortie", () => {
  it("ne compte que les factures NON annulées de CE bail dont la période tombe après le mois de sortie", async () => {
    const { manager, bien, locataire } = await agence();
    const bail = await createContract(bien.id, locataire.id);
    const autre = await unBail(manager.id, "Villa B");
    // Sortie en mars 2026 : avril et mai comptent, mars non, juin est annulée.
    await createInvoice(bail.id, { periodMonth: 3, periodYear: 2026 });
    await createInvoice(bail.id, { periodMonth: 4, periodYear: 2026 });
    await createInvoice(bail.id, { periodMonth: 5, periodYear: 2026, status: "PAID" });
    await createInvoice(bail.id, { periodMonth: 6, periodYear: 2026, status: "CANCELLED" });
    // Une facture d'un autre bail, après la sortie : hors compte.
    await createInvoice(autre.id, { periodMonth: 8, periodYear: 2026 });

    expect(await facturesApresLaSortie(bail.id, jour(2026, 3, 10))).toBe(2);
    expect(await facturesApresLaSortie(bail.id, jour(2026, 5, 31))).toBe(0);
    expect(await facturesApresLaSortie(autre.id, jour(2026, 3, 10))).toBe(1);
    expect(manager.id).toBeTruthy();
  });
});

describe("congesActifsParBail", () => {
  it("ne rend que les congés EN COURS des baux demandés, par bail, avec leur résumé", async () => {
    const { manager, bien, locataire } = await agence();
    const a = await createContract(bien.id, locataire.id);
    const b = await unBail(manager.id, "Villa B");
    const horsListe = await unBail(manager.id, "Villa C");
    const retireSeul = await unBail(manager.id, "Villa D");
    const congeA = await conge(manager.id, a.id, { givenBy: "LANDLORD", deliveryMode: "BAILIFF", servedAt: jour(2026, 1, 10), exitDate: jour(2026, 4, 10) });
    // Un ancien congé retiré sur le même bail : il ne doit pas masquer le congé en cours.
    await conge(manager.id, a.id, { status: "WITHDRAWN", givenBy: "TENANT", deliveryMode: "EMAIL", exitDate: jour(2025, 12, 31) });
    const congeB = await conge(manager.id, b.id, { givenBy: "TENANT", deliveryMode: "HAND_DELIVERY", servedAt: jour(2026, 2, 1), exitDate: jour(2026, 5, 1) });
    await conge(manager.id, horsListe.id);
    await conge(manager.id, retireSeul.id, { status: "WITHDRAWN" });

    const carte = await congesActifsParBail([a.id, b.id, retireSeul.id]);

    expect([...carte.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(carte.get(a.id)).toEqual({ id: congeA.id, givenBy: "LANDLORD", deliveryMode: "BAILIFF", servedAt: jour(2026, 1, 10), exitDate: jour(2026, 4, 10) });
    expect(carte.get(b.id)).toEqual({ id: congeB.id, givenBy: "TENANT", deliveryMode: "HAND_DELIVERY", servedAt: jour(2026, 2, 1), exitDate: jour(2026, 5, 1) });
  });

  it("une liste vide donne une carte vide", async () => {
    const { manager, bien, locataire } = await agence();
    const bail = await createContract(bien.id, locataire.id);
    await conge(manager.id, bail.id);

    expect((await congesActifsParBail([])).size).toBe(0);
  });
});

describe("etapesDeSortie", () => {
  it("dit où en est la sortie de CE bail : aucun, brouillon ou finalisé, sans tenir compte des autres baux ni des états des lieux d'entrée", async () => {
    const { manager, bien, locataire } = await agence();
    const sansEdl = await createContract(bien.id, locataire.id);
    const brouillon = await unBail(manager.id, "Villa B");
    const finalise = await unBail(manager.id, "Villa C");
    const entreeSeule = await unBail(manager.id, "Villa D");
    await createInspection(brouillon, manager.id, { type: "EXIT", status: "DRAFT" });
    await createInspection(finalise, manager.id, { type: "EXIT", status: "DRAFT" });
    await createInspection(finalise, manager.id, { type: "EXIT", status: "COMPLETED" });
    await createInspection(entreeSeule, manager.id, { type: "ENTRY", status: "COMPLETED" });

    expect((await etapesDeSortie(sansEdl)).etatDesLieuxDeSortie).toBe("NONE");
    expect((await etapesDeSortie(brouillon)).etatDesLieuxDeSortie).toBe("DRAFT");
    expect((await etapesDeSortie(finalise)).etatDesLieuxDeSortie).toBe("COMPLETED");
    expect((await etapesDeSortie(entreeSeule)).etatDesLieuxDeSortie).toBe("NONE");
  });

  it("le dépôt est restitué dès qu'une date de restitution existe", async () => {
    const { manager, bien, locataire } = await agence();
    const rendu = await createContract(bien.id, locataire.id, { depositRefundedAt: jour(2026, 4, 15) });
    const garde = await unBail(manager.id, "Villa Z");

    expect((await etapesDeSortie(rendu)).depotRestitue).toBe(true);
    expect((await etapesDeSortie(garde)).depotRestitue).toBe(false);
  });
});
