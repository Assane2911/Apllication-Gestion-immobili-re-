import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contracts, invoices, rentRevisions } from "../db/schema";
import * as emailService from "./email.service";
import { TEXTES_SUITE } from "./email.suite.textes";
import { oublierAdressesDeReponse } from "./reponseAgence.service";
import {
  annulerRevision,
  appliquerRevisionsDues,
  bauxAReviser,
  calculerNouveauLoyer,
  creerRevision,
  motifRevision,
  numeroAvenant,
  revisionsAppliquees,
} from "./rentRevision.service";
import { MONTANT_MAXIMUM } from "../utils/montant";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Second audit par sabotage de rentRevision.service.ts : 241 variantes introduites une à une. 202 étaient attrapées par les tests
 * existants (dont rentRevision.cas.test.ts, issu d'un premier audit) ; ce fichier tue 27 des 39 survivantes :
 *
 *  - le statut HTTP et le texte de chaque refus (pourcentage, indice, loyer nul, plafond, identique, bail inactif, date d'effet,
 *    mois déjà encaissé, révision déjà annulée) : ils partent à l'interface ;
 *  - le loyer qui n'est pas un nombre fini (NaN, infini), distinct du plafond ;
 *  - l'arrondi du loyer actuel avant la comparaison « identique », et l'arrondi du nouveau loyer dans la devise du bail (franc CFA) ;
 *  - motifRevision face à une ligne incohérente (méthode et valeurs qui ne vont pas ensemble) ;
 *  - l'horloge passée à creerRevision, celle par défaut de appliquerRevisionsDues, et la date d'effet (pas celle du jour) qui fixe
 *    les factures recalculées quand le cron applique une révision en retard ;
 *  - une erreur sur une révision qui n'arrête pas les suivantes ;
 *  - le départage par date de création de revisionsAppliquees et de numeroAvenant ;
 *  - la date suggérée qui ne remonte jamais avant le mois courant.
 *
 * Douze variantes restent vivantes et sont ÉQUIVALENTES, chacune pour une raison :
 *  - `f.currency ?? contrat.currency` : la devise d'une facture est NOT NULL (défaut « EUR »), le repli n'est jamais lu ;
 *  - `immediate` avec `<=` au lieu de `===` : une date d'effet antérieure au mois courant est refusée plus haut, donc `<` n'arrive pas ;
 *  - `!bien || …` sans le premier terme, et `!contrat || …` dans le cron : le bien et le bail sont des clés étrangères NOT NULL, ils
 *    existent toujours ;
 *  - `effectiveDate: p.effectiveDate` au lieu de `effet` : le garde-fou plus haut a vérifié qu'ils sont égaux à la milliseconde ;
 *  - `percent` et `indexName` conditionnés autrement : réécritures du même résultat (les autres modes n'ont ni pourcentage ni nom
 *    d'indice, `undefined?.trim() || null` vaut `null`) ;
 *  - le statut PENDING dans la requête du cron : la réclamation de la ligne (UPDATE conditionnel sur PENDING) écarte déjà les autres ;
 *  - le retour anticipé de bauxAReviser quand il n'y a aucun bail : la boucle suivante ne produirait de toute façon rien ;
 *  - la requête des révisions de bauxAReviser sans filtre d'agence : chaque bail ne lit ensuite que celles de son propre `contractId` ;
 *  - `apresAnniversaire <= moisCourant` au lieu de `<` : à égalité les deux valeurs sont identiques ;
 *  - `derniereRevision` sans filtre sur APPLIED : une révision programmée écarte déjà le bail avant ce calcul, et les annulées sont
 *    exclues par la requête.
 * Aujourd'hui (horloge figée) : 12 octobre 2026.
 */
const MAINTENANT = new Date("2026-10-12T09:00:00Z");
const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);

beforeEach(() => {
  oublierAdressesDeReponse();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MAINTENANT);
  vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function agence(contratExtra: Partial<typeof contracts.$inferInsert> = {}) {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const property = await createProperty(manager.id, { title: "Studio A" });
  const tenant = await createTenant(manager.id, { email: "locataire@example.com", firstName: "Awa", lastName: "Ndiaye" });
  const contract = await createContract(property.id, tenant.id, { rent: 500, startDate: utc("2026-01-01"), endDate: utc("2027-12-31"), ...contratExtra });
  return { manager, property, tenant, contract };
}

const creer = (managerId: string, contractId: string, extra: Partial<Parameters<typeof creerRevision>[0]> = {}) =>
  creerRevision({
    contractId,
    managerId,
    entree: { mode: "PERCENT", percent: 10 },
    effectiveDate: utc("2026-11-01"),
    prevenirLocataire: false,
    maintenant: MAINTENANT,
    ...extra,
  });

const revision = async (contractId: string, extra: Partial<typeof rentRevisions.$inferInsert> = {}) => {
  const [ligne] = await testDb
    .insert(rentRevisions)
    .values({ contractId, previousRent: 500, newRent: 550, effectiveDate: utc("2026-11-01"), method: "AMOUNT", ...extra })
    .returning();
  return ligne;
};
const lire = async (id: string) => (await testDb.select().from(rentRevisions).where(eq(rentRevisions.id, id)))[0];
const montant = async (id: string) => (await testDb.select().from(invoices).where(eq(invoices.id, id)))[0].amount;

describe("calculerNouveauLoyer — statut et texte de chaque refus", () => {
  const erreur = (entree: Parameters<typeof calculerNouveauLoyer>[1], loyer = 500, devise?: string) => {
    try {
      calculerNouveauLoyer(loyer, entree, devise);
    } catch (err) {
      return err as { statusCode: number; message: string; code: string; params?: unknown };
    }
    throw new Error("aucune erreur levée");
  };

  it("pourcentage hors bornes : 400, texte avec les bornes, paramètres min et max", () => {
    const e = erreur({ mode: "PERCENT", percent: 101 });
    expect(e.statusCode).toBe(400);
    expect(e.message).toBe("Le pourcentage doit être compris entre -50 % et 100 %.");
    expect(e.code).toBe("REVISION_PERCENT_RANGE");
    expect(e.params).toEqual({ min: -50, max: 100 });
  });

  it("valeur d'indice nulle : 400 et son texte", () => {
    const e = erreur({ mode: "INDEX", indexOld: 0, indexNew: 142 });
    expect(e.statusCode).toBe(400);
    expect(e.message).toBe("Les deux valeurs de l'indice doivent être positives.");
  });

  it("loyer nul : 400 et son texte", () => {
    const e = erreur({ mode: "AMOUNT", newRent: 0 });
    expect(e.statusCode).toBe(400);
    expect(e.message).toBe("Le nouveau loyer doit être supérieur à zéro.");
  });

  it("un loyer qui n'est pas un nombre fini est refusé comme un loyer nul, pas comme un dépassement de plafond", () => {
    expect(erreur({ mode: "AMOUNT", newRent: Number.NaN }).code).toBe("REVISION_RENT_POSITIVE");
    expect(erreur({ mode: "AMOUNT", newRent: Number.POSITIVE_INFINITY }).code).toBe("REVISION_RENT_POSITIVE");
  });

  it("dépassement du plafond : 400 et son texte", () => {
    const e = erreur({ mode: "AMOUNT", newRent: MONTANT_MAXIMUM + 1000 });
    expect(e.statusCode).toBe(400);
    expect(e.message).toBe("Le nouveau loyer dépasse le plafond accepté : vérifiez le montant, le pourcentage ou les valeurs de l'indice.");
  });

  it("loyer identique : 400 et son texte, et le loyer actuel est arrondi avant la comparaison", () => {
    const e = erreur({ mode: "AMOUNT", newRent: 500 });
    expect(e.statusCode).toBe(400);
    expect(e.message).toBe("Le nouveau loyer est identique au loyer actuel.");
    // 100,004 s'arrondit à 100 : proposer 100 ne change rien.
    expect(erreur({ mode: "AMOUNT", newRent: 100 }, 100.004).code).toBe("REVISION_RENT_UNCHANGED");
  });
});

describe("motifRevision — une ligne dont la méthode et les valeurs ne vont pas ensemble", () => {
  const base = { method: "PERCENT", percent: null, indexName: null, indexOld: null, indexNew: null };
  const fr = TEXTES_SUITE.fr.revision.motif;

  it("la méthode décide : un indice avec un pourcentage résiduel s'écrit comme un indice", () => {
    expect(motifRevision({ ...base, method: "INDEX", percent: 5, indexOld: 100, indexNew: 105 })).toBe(`${fr.indice}${fr.deuxPoints}100 → 105`);
  });

  it("un montant n'a pas de motif, même avec un pourcentage ou des indices résiduels", () => {
    expect(motifRevision({ ...base, method: "AMOUNT", percent: 5 })).toBeNull();
    expect(motifRevision({ ...base, method: "AMOUNT", indexOld: 100, indexNew: 105 })).toBeNull();
  });

  it("il faut les DEUX valeurs de l'indice : une seule ne donne aucun motif", () => {
    expect(motifRevision({ ...base, method: "INDEX", indexOld: 100 })).toBeNull();
    expect(motifRevision({ ...base, method: "INDEX", indexNew: 105 })).toBeNull();
  });
});

describe("creerRevision — horloge, devise et refus", () => {
  it("utilise l'horloge qu'on lui passe, pas celle du jour : une révision du mois de cette horloge est appliquée tout de suite", async () => {
    const { manager, contract } = await agence({ startDate: utc("2030-01-01"), endDate: utc("2031-12-31") });
    const maintenant = new Date("2030-03-10T08:00:00Z");

    const res = await creer(manager.id, contract.id, { effectiveDate: utc("2030-03-01"), maintenant });

    expect(res.appliquee).toBe(true);
    expect(res.revision.status).toBe("APPLIED");
    expect(res.revision.appliedAt?.getTime()).toBe(maintenant.getTime());
  });

  it("arrondit le nouveau loyer dans la devise du bail : un bail en francs CFA reste un nombre entier", async () => {
    const { manager, contract } = await agence({ rent: 100000, currency: "XOF" });

    const res = await creer(manager.id, contract.id, { entree: { mode: "PERCENT", percent: 3.3333 } });

    expect(res.revision.newRent).toBe(103333);
  });

  it("un bail terminé refuse la révision, avec son texte", async () => {
    const { manager, contract } = await agence({ status: "ENDED" });

    const err = await creer(manager.id, contract.id).catch((e) => e);

    expect(err.statusCode).toBe(409);
    expect(err.message).toBe("Seul un contrat actif peut voir son loyer révisé.");
  });

  it("une date d'effet avant le début du bail : 400 et son texte", async () => {
    const { manager, contract } = await agence({ startDate: utc("2026-12-01"), endDate: utc("2027-06-01") });

    const err = await creer(manager.id, contract.id, { effectiveDate: utc("2026-11-01") }).catch((e) => e);

    expect(err.statusCode).toBe(400);
    expect(err.message).toBe("La date d'effet doit suivre le début du bail.");
  });

  it("un mois déjà encaissé refuse la révision, avec la période dans le texte", async () => {
    const { manager, contract } = await agence();
    await createInvoice(contract.id, { periodMonth: 3, periodYear: 2027, amount: 500, status: "PAID", amountPaid: 500 });

    const err = await creer(manager.id, contract.id).catch((e) => e);

    expect(err.message).toBe("Le loyer de 03/2027 est déjà encaissé : choisissez un mois suivant.");
  });
});

describe("appliquerRevisionsDues — horloge, date d'effet et erreurs", () => {
  it("sans horloge passée, applique les révisions échues à la date du jour", async () => {
    const { contract } = await agence();
    const rev = await revision(contract.id, { effectiveDate: utc("2026-10-01") });

    const res = await appliquerRevisionsDues();

    expect(res).toEqual({ appliquees: 1, annulees: 0 });
    expect((await lire(rev.id)).status).toBe("APPLIED");
  });

  it("appliquée en retard, une révision recalcule les factures à partir de SA date d'effet, pas de celle du jour", async () => {
    const { contract } = await agence();
    const rev = await revision(contract.id, { effectiveDate: utc("2026-08-01"), newRent: 550 });
    const aout = await createInvoice(contract.id, { periodMonth: 8, periodYear: 2026, amount: 500, status: "PENDING" });
    const septembre = await createInvoice(contract.id, { periodMonth: 9, periodYear: 2026, amount: 500, status: "PENDING" });
    const juillet = await createInvoice(contract.id, { periodMonth: 7, periodYear: 2026, amount: 500, status: "PENDING" });

    await appliquerRevisionsDues(MAINTENANT);

    expect(await montant(aout.id)).toBe(550);
    expect(await montant(septembre.id)).toBe(550);
    expect(await montant(juillet.id)).toBe(500);
    expect((await lire(rev.id)).status).toBe("APPLIED");
  });

  it("l'échec d'une révision est journalisé et n'empêche pas les autres", async () => {
    const { manager, contract } = await agence();
    const journal = vi.spyOn(console, "error").mockImplementation(() => {});
    const premier = await revision(contract.id, { effectiveDate: utc("2026-09-01") });
    const autreBien = await createProperty(manager.id, { title: "Studio B" });
    const autreLocataire = await createTenant(manager.id, { email: "autre@example.com" });
    const autreContrat = await createContract(autreBien.id, autreLocataire.id, { rent: 500, startDate: utc("2026-01-01"), endDate: utc("2027-12-31") });
    const second = await revision(autreContrat.id, { effectiveDate: utc("2026-09-01") });
    vi.spyOn(testDb, "transaction").mockRejectedValueOnce(new Error("panne"));

    const res = await appliquerRevisionsDues(MAINTENANT);

    expect(res).toEqual({ appliquees: 1, annulees: 0 });
    expect(journal).toHaveBeenCalledTimes(1);
    expect(String(journal.mock.calls[0][0])).toContain("[rent-revision] Échec de l'application de la révision");
    const statuts = [(await lire(premier.id)).status, (await lire(second.id)).status].sort();
    expect(statuts).toEqual(["APPLIED", "PENDING"]);
  });
});

describe("annulerRevision — déjà annulée", () => {
  it("refuse une révision déjà annulée, en 409 avec son texte", async () => {
    const { contract } = await agence();
    const rev = await revision(contract.id, { status: "CANCELLED" });

    const err = await annulerRevision(contract.id, rev.id).catch((e) => e);

    expect(err.statusCode).toBe(409);
    expect(err.message).toBe("Cette révision est déjà annulée.");
    expect(err.code).toBe("REVISION_ALREADY_CANCELLED");
  });
});

describe("départage par date de création", () => {
  it("revisionsAppliquees : à date d'effet égale, la plus ancienne d'abord, quel que soit l'ordre d'enregistrement", async () => {
    const { contract } = await agence();
    const tardive = await revision(contract.id, { status: "APPLIED", effectiveDate: utc("2026-11-01"), createdAt: new Date("2026-02-01T00:00:00Z") });
    const precoce = await revision(contract.id, { status: "APPLIED", effectiveDate: utc("2026-11-01"), createdAt: new Date("2026-01-01T00:00:00Z") });

    const liste = await revisionsAppliquees(contract.id);

    expect(liste.map((r) => r.id)).toEqual([precoce.id, tardive.id]);
  });

  it("numeroAvenant : à date d'effet égale, le rang suit la date de création", async () => {
    const { contract } = await agence();
    const tardive = await revision(contract.id, { status: "APPLIED", effectiveDate: utc("2026-11-01"), createdAt: new Date("2026-02-01T00:00:00Z") });
    const precoce = await revision(contract.id, { status: "APPLIED", effectiveDate: utc("2026-11-01"), createdAt: new Date("2026-01-01T00:00:00Z") });

    expect(await numeroAvenant(precoce)).toBe(1);
    expect(await numeroAvenant(tardive)).toBe(2);
  });
});

describe("bauxAReviser — la date suggérée ne remonte pas avant le mois courant", () => {
  it("un bail commencé un 1er, dont l'anniversaire date de 30 jours, se voit proposer le mois courant", async () => {
    const manager = await createManager();
    const property = await createProperty(manager.id, { title: "Bien du 1er" });
    const tenant = await createTenant(manager.id, { email: "premier@example.com" });
    await createContract(property.id, tenant.id, { rent: 500, startDate: utc("2025-11-01"), endDate: utc("2028-12-31"), status: "ACTIVE" });

    const liste = await bauxAReviser(manager.id, utc("2026-12-01"));

    expect(liste).toHaveLength(1);
    expect(liste[0].anniversaire).toEqual(utc("2026-11-01"));
    expect(liste[0].dateSuggeree).toEqual(utc("2026-12-01"));
  });
});
