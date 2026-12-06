import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { contracts, invoices, leaseNotices } from "../db/schema";
import { createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { type FactureExistantePourGeneration, generateInvoicesForContract } from "./invoice.service";

/**
 * Second audit par sabotage de invoice.service.ts : 94 variantes introduites une à une. 86 étaient attrapées par les tests existants
 * (dont facturation.cas.test.ts, issu d'un premier audit) ; ce fichier tue 5 des 8 survivantes :
 *
 *  - le mois de sortie d'un congé reste facturé (la limite est « strictement après le mois de sortie », sans décalage d'un mois) ;
 *  - l'avertissement de chevauchement dit QUELLE période n'a pas été facturée : c'est la seule trace d'un mois de loyer dû qui ne
 *    s'affiche nulle part ailleurs ;
 *  - les factures s'écrivent par lots de 500, bien en deçà du plafond de paramètres de PostgreSQL : un contrat avec des décennies
 *    d'historique n'envoie pas une requête par facture ;
 *  - un bail sans date de facturation commence à facturer à son début (le même test, avec un bail antérieur à 1970, tue la variante
 *    qui lisait cette absence comme le 1er janvier 1970).
 *
 * Trois variantes restent vivantes et sont ÉQUIVALENTES :
 *  - `cutoff = today` au lieu de « la fin du bail si elle est passée » : les mois après la fin n'ont aucun jour couvert
 *    (periodeCouverte rend 0), la boucle les parcourt pour rien et n'y crée aucune facture ;
 *  - la lecture du nombre de jours de l'autre bail (`sienne.jours === 0`) retirée : un bail sans jour ce mois-là renvoie premier et
 *    dernier jour à 0, ce qui rend déjà faux le test de chevauchement qui suit ;
 *  - `slice(i, i + LOT_FACTURES - 0)` : une réécriture sans effet.
 */
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function bail(extra: Partial<typeof contracts.$inferInsert> = {}) {
  const manager = await createManager();
  const property = await createProperty(manager.id);
  const tenant = await createTenant(manager.id);
  const [contract] = await testDb
    .insert(contracts)
    .values({ propertyId: property.id, tenantId: tenant.id, rent: 500, deposit: 1000, startDate: new Date(2026, 0, 1), endDate: new Date(2027, 11, 31), ...extra })
    .returning();
  return { manager, contract };
}
const mois = async (contractId: string) =>
  (await testDb.select().from(invoices).where(eq(invoices.contractId, contractId))).map((i: { periodMonth: number }) => i.periodMonth).sort((a: number, b: number) => a - b);

describe("congé en cours — le mois de sortie reste facturé", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15));
  });

  it("factures de janvier à mars pour une sortie le 10 mars ; ni avril, ni mai, ni juin", async () => {
    const { manager, contract } = await bail();
    await testDb.insert(leaseNotices).values({
      contractId: contract.id,
      managerId: manager.id,
      givenBy: "TENANT",
      deliveryMode: "REGISTERED_MAIL",
      servedAt: new Date(2026, 0, 10),
      periodValue: 2,
      periodUnit: "MONTHS",
      exitDate: new Date(2026, 2, 10),
    });

    await generateInvoicesForContract(contract, testDb);

    expect(await mois(contract.id)).toEqual([1, 2, 3]);
  });
});

describe("chevauchement de baux — l'avertissement nomme la période non facturée", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 20));
  });

  it("dit le bail, le bien et le mois concernés", async () => {
    const { contract } = await bail({ startDate: new Date(2026, 2, 1), endDate: new Date(2026, 11, 31) });
    const autre: FactureExistantePourGeneration = {
      contractId: "autre-contrat",
      periodMonth: 3,
      periodYear: 2026,
      status: "PENDING",
      contractStart: new Date(2026, 0, 1),
      contractEnd: new Date(2026, 11, 31),
    };
    const avertissement = vi.spyOn(console, "warn").mockImplementation(() => {});

    await generateInvoicesForContract(contract, testDb, [autre]);

    expect(avertissement).toHaveBeenCalledWith(
      `[invoice] Contrat ${contract.id} (bien ${contract.propertyId}) : facture 3/2026 non générée — chevauchement de dates détecté avec un autre contrat actif du même bien sur cette période.`
    );
  });
});

describe("écriture par lots de 500", () => {
  it("804 factures (de janvier 1960 à décembre 2026) s'écrivent en deux requêtes : 500, puis 304", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 15));
    const { contract } = await bail({ startDate: new Date(1960, 0, 1), endDate: new Date(2100, 11, 31) });
    const ecritures = vi.spyOn(testDb, "insert");

    const creees = await generateInvoicesForContract(contract, testDb);

    expect(creees).toHaveLength(804);
    expect(ecritures).toHaveBeenCalledTimes(2);
  });
});
