import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { agencySettings, leaseSettlements } from "../db/schema";
import { authHeader, createContract, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { calculerSolde, donneesDuSolde } from "./soldeDeToutCompte.service";

/**
 * Second audit par sabotage de soldeDeToutCompte.service.ts : 119 variantes introduites une à une. 98 étaient attrapées par les
 * tests existants (soldeDeToutCompte.calcul.test.ts, settlement.*.test.ts, soldeDoubleEmission.test.ts) ; ce fichier tue 13 des
 * 21 survivantes :
 *
 *  - les sommes en virgule flottante : 0,1 + 0,2 ne doit jamais s'afficher 0,30000000000000004 sur un solde, ni dans une ligne
 *    (montant, retenu, trop-perçu), ni dans les totaux (impayé, trop-perçu, retenues) ;
 *  - le dépôt de garantie est arrondi comme le reste ;
 *  - la fenêtre anti-doublon de 24 heures (un solde identique émis il y a 23 h 30 est refusé) ;
 *  - le document : texte de l'erreur « bail introuvable », date de sortie (pas la date d'émission), date de règlement, début du
 *    bail (pas sa fin) et nom d'agence par défaut quand le nom enregistré est vide.
 *
 * Huit variantes restent vivantes et sont ÉQUIVALENTES :
 *  - l'ordre de MODES_DERNIER_MOIS : la seule lecture est `z.enum(...)`, qui ne se sert que de l'appartenance ;
 *  - `if (!brut) return []` dans lireRetenues : une valeur vide ou nulle passe par `JSON.parse` puis par `Array.isArray` ou par le
 *    `catch`, et donne aussi `[]` ;
 *  - `Array.isArray(liste) ? … : []` : un JSON qui n'est pas un tableau lève une erreur sur `.filter`, attrapée par le même `catch` ;
 *  - le prorata appliqué à tous les mois au lieu du seul mois de sortie, et `>=` au lieu de `===` : un mois entièrement couvert a
 *    autant de jours « après » que « avant », donc `apres.jours < avant.jours` est faux ; les mois plus tard sont écartés plus haut ;
 *  - la fin effective sans le plafond de la fin du bail : au-delà de la fin, « après » a plus de jours que « avant », même issue ;
 *  - le test `avant.jours > 0` retiré : `apres.jours` ne peut pas être négatif (plancher à 0 dans periodeCouverte) ;
 *  - la garde « locataire absent » : le locataire d'un bail est une clé étrangère NOT NULL, il existe toujours.
 */
const SORTIE = new Date(Date.UTC(2025, 2, 31));

async function bail(overrides: Parameters<typeof createContract>[2] = {}) {
  const manager = await createManager();
  const property = await createProperty(manager.id, { title: "Villa Ngor", address: "12 Corniche Ouest" });
  const tenant = await createTenant(manager.id, { firstName: "Aminata", lastName: "Ba", email: "aminata@test.local" });
  const contract = await createContract(property.id, tenant.id, {
    rent: 1000,
    deposit: 2000,
    startDate: new Date(Date.UTC(2025, 0, 1)),
    endDate: new Date(Date.UTC(2027, 0, 1)),
    ...overrides,
  });
  return { manager, property, tenant, contract };
}
type Facture = Partial<Parameters<typeof createInvoice>[1]>;
const facture = (contractId: string, mois: number, extra: Facture = {}) =>
  createInvoice(contractId, { periodMonth: mois, periodYear: 2025, amount: 1000, status: "PENDING", ...extra });

async function emettre(contractId: string, managerId: string, extra: Partial<typeof leaseSettlements.$inferInsert> = {}) {
  const [s] = await testDb
    .insert(leaseSettlements)
    .values({ contractId, managerId, exitDate: SORTIE, depositAmount: 2000, balance: 2000, details: "{}", ...extra })
    .returning();
  return s;
}

describe("calculerSolde — les sommes ne portent jamais de reste de virgule flottante", () => {
  it("une facture de 100,004 s'affiche à 100 dans le montant, le retenu et le reste dû", async () => {
    const { contract } = await bail();
    await facture(contract.id, 1, { amount: 100.004 });

    const s = await calculerSolde(contract, { exitDate: SORTIE });

    expect(s.lignes[0]).toMatchObject({ amount: 100, retenu: 100, due: 100 });
  });

  it("le trop-perçu d'une ligne et le total des trop-perçus sont arrondis (0,3 − 0,1 puis 0,1 + 0,2)", async () => {
    const { contract } = await bail();
    await facture(contract.id, 1, { amount: 0.1, amountPaid: 0.2 });
    await facture(contract.id, 2, { amount: 0.1, amountPaid: 0.3 });

    const s = await calculerSolde(contract, { exitDate: SORTIE });

    expect(s.lignes.map((l) => l.credit)).toEqual([0.1, 0.2]);
    expect(s.creditTotal).toBe(0.3);
  });

  it("le total des restes dus est arrondi (0,1 + 0,2)", async () => {
    const { contract } = await bail();
    await facture(contract.id, 1, { amount: 0.1 });
    await facture(contract.id, 2, { amount: 0.2 });

    const s = await calculerSolde(contract, { exitDate: SORTIE });

    expect(s.unpaidTotal).toBe(0.3);
  });

  it("le total des retenues sur le dépôt est arrondi (0,1 + 0,2)", async () => {
    const { contract } = await bail({
      deposit: 10,
      depositRefundedAt: new Date(),
      depositDeductions: JSON.stringify([
        { label: "Clé", amount: 0.1 },
        { label: "Peinture", amount: 0.2 },
      ]),
    });

    const s = await calculerSolde(contract, { exitDate: SORTIE });

    expect(s.deductionsTotal).toBe(0.3);
  });

  it("le dépôt de garantie est arrondi au centime", async () => {
    const { contract } = await bail({ deposit: 100.004 });

    const s = await calculerSolde(contract, { exitDate: SORTIE });

    expect(s.depositAmount).toBe(100);
  });
});

describe("donneesDuSolde — le document", () => {
  it("un bail introuvable : le texte de l'erreur, en plus de son statut et de son code", async () => {
    const { manager, contract } = await bail();
    const solde = await emettre(contract.id, manager.id);

    await expect(donneesDuSolde({ ...solde, contractId: "bail-inexistant" })).rejects.toMatchObject({ message: "Contrat introuvable" });
  });

  it("reprend la date de sortie et la date de règlement du solde, et la date de DÉBUT du bail", async () => {
    const { manager, contract } = await bail({ startDate: new Date(Date.UTC(2025, 0, 1)), endDate: new Date(Date.UTC(2027, 5, 30)) });
    const sortie = new Date(Date.UTC(2025, 2, 31));
    const regle = new Date(Date.UTC(2025, 3, 15));
    const solde = await emettre(contract.id, manager.id, { exitDate: sortie, settledAt: regle, createdAt: new Date(Date.UTC(2025, 3, 2)) });

    const d = await donneesDuSolde(solde);

    expect(d.exitDate).toEqual(sortie);
    expect(d.settledAt).toEqual(regle);
    expect(d.contractStartDate).toEqual(new Date(Date.UTC(2025, 0, 1)));
  });

  it("un nom d'agence vide donne le nom par défaut", async () => {
    const { manager, contract } = await bail();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "" });
    const solde = await emettre(contract.id, manager.id);

    const d = await donneesDuSolde(solde);

    expect(d.agency.name).toBe("Agence Immobilière");
  });
});

describe("émission — la fenêtre anti-doublon dure 24 heures", () => {
  it("un solde identique émis il y a 23 h 30 est encore refusé", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id, { title: "Studio Plateau", address: "12 rue Carnot, Dakar" });
    const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Diop", email: "awa@test.local" });
    const contract = await createContract(property.id, tenant.id, {
      status: "ENDED",
      startDate: new Date(2025, 0, 1),
      endDate: new Date(2028, 0, 1),
      deposit: 1000,
      rent: 500,
      currency: "XOF",
    });
    await createInvoice(contract.id, { periodMonth: 1, periodYear: 2025, amount: 500, status: "PAID", paidAt: new Date(2025, 0, 5), dueDate: new Date(2025, 0, 5) });
    const h = authHeader(tokenFor(manager));
    const emettreSolde = () => request(app).post(`/api/contracts/${contract.id}/settlements`).set(h).send({ exitDate: "2025-03-15" });

    const premier = await emettreSolde();
    expect(premier.status).toBe(201);
    await testDb
      .update(leaseSettlements)
      .set({ createdAt: new Date(Date.now() - 23.5 * 3_600_000) })
      .where(eq(leaseSettlements.contractId, contract.id));

    const doublon = await emettreSolde();

    expect(doublon.status).toBe(409);
    expect(doublon.body.code).toBe("SETTLEMENT_DUPLICATE");
  });
});
