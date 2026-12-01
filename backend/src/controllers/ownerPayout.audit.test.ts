import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { db } from "../db/client";
import { activityLogs, agencySettings, expenses, ownerPayouts } from "../db/schema";
import * as emailService from "../services/email.service";
import { authHeader, createContract, createInvoice, createManager, createOwner, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { formaterDate } from "../utils/langue";
import { formaterMontant } from "../utils/montant";

/**
 * Audit par sabotage de ownerPayout.controller.ts (reversements aux propriétaires). 115 mutations du contrôleur ont été jouées
 * contre les tests existants : 66 survivaient. Ce fichier en tue 59 ; les 7 autres n'ont aucun effet observable. Chaque test dit ce qu'il garde.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - `moisAbsolu` décalé d'un mois ou multiplié par 13 au lieu de 12 : la comparaison « mois futur » reste la même pour des mois de 1 à 12 ;
 *  - `ownerId: req.params.ownerId` à l'insertion : c'est l'identifiant par lequel le propriétaire vient d'être chargé ;
 *  - `managerId: req.user.userId` dans le journal : après `loadOwnerForManager`, c'est le même gestionnaire que `owner.managerId` ;
 *  - le montant brut dans l'e-mail : le format n'affiche que deux décimales, comme le montant arrondi.
 *
 * Aujourd'hui (horloge figée) : lundi 12 octobre 2026, 10 h.
 */
let envoi: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 12, 10));
  envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Septembre 2026 : 1 000 € encaissés, 100 € de charges, 10 % de commission → 800 € à reverser. */
async function agence(ownerOverrides: Parameters<typeof createOwner>[1] = {}) {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const owner = await createOwner(manager.id, { managementFeeRate: 10, ...ownerOverrides });
  const property = await createProperty(manager.id, { title: "Villa Ngor", ownerId: owner.id });
  const tenant = await createTenant(manager.id);
  const contract = await createContract(property.id, tenant.id, { startDate: new Date(2025, 0, 1) });
  await createInvoice(contract.id, { periodMonth: 9, amount: 1000, status: "PAID", paidAt: new Date(2026, 8, 5) });
  await testDb.insert(expenses).values({ propertyId: property.id, category: "MAINTENANCE", title: "Plomberie", amount: 100, expenseDate: new Date(2026, 8, 10) });
  return { manager, owner, property, tenant, contract, h: authHeader(tokenFor(manager)) };
}

/** Un propriétaire de plus dans la même agence, avec 800 € à reverser en septembre 2026. */
async function autreProprietaire(manager: { id: string }, tenant: { id: string }, nom: string) {
  const owner = await createOwner(manager.id, { managementFeeRate: 10, firstName: nom, lastName: nom });
  const bien = await createProperty(manager.id, { title: `Bien de ${nom}`, ownerId: owner.id });
  const bail = await createContract(bien.id, tenant.id, { startDate: new Date(2025, 0, 1) });
  await createInvoice(bail.id, { periodMonth: 9, amount: 1000, status: "PAID", paidAt: new Date(2026, 8, 5) });
  await testDb.insert(expenses).values({ propertyId: bien.id, category: "MAINTENANCE", title: "Charges", amount: 100, expenseDate: new Date(2026, 8, 10) });
  return owner;
}

const reverser = (h: Record<string, string>, ownerId: string, corps: Record<string, unknown>) =>
  request(app)
    .post(`/api/crg/${ownerId}/payouts`)
    .set(h)
    .send({ month: 9, year: 2026, currency: "EUR", method: "MOBILE_MONEY", paidAt: "2026-10-05", ...corps });
const crg = (h: Record<string, string>, ownerId: string, mois = 9, annee = 2026) => request(app).get(`/api/crg/${ownerId}?month=${mois}&year=${annee}`).set(h);
const journal = async (managerId: string, action: string) =>
  (await testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId))).filter((l: { action: string }) => l.action === action);

describe("reversement : la forme de la saisie", () => {
  // Un refus par le schéma porte le code VALIDATION_ERROR_FIELD et le nom du champ. Le statut 400 seul ne suffit pas : d'autres
  // refus (« aucune activité dans cette devise », « montant nul ») répondent aussi 400 pour des saisies mal formées.
  it.each([
    ["mois 0", { month: 0 }, "month"],
    ["mois 13", { month: 13 }, "month"],
    ["mois décimal", { month: 9.5 }, "month"],
    ["année avant 2000", { year: 1999 }, "year"],
    ["année après 2100", { year: 2101 }, "year"],
    ["devise de 2 lettres", { currency: "EU" }, "currency"],
    ["devise de 4 lettres", { currency: "EURO" }, "currency"],
    ["montant négatif", { amount: -5 }, "amount"],
    ["référence de 121 caractères", { reference: "r".repeat(121) }, "reference"],
    ["référence démesurée", { reference: "r".repeat(5000) }, "reference"],
    ["note de 1 001 caractères", { note: "n".repeat(1001) }, "note"],
    ["note démesurée", { note: "n".repeat(20000) }, "note"],
  ])("refuse : %s", async (_nom, corps, champ) => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, ...corps });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
    expect(res.body.params).toEqual({ fields: champ });
    expect(await testDb.select().from(ownerPayouts)).toHaveLength(0);
  });

  it("accepte les valeurs limites : référence de 120 et note de 1 000 caractères (espaces de bord non comptés)", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, reference: `${"r".repeat(120)}   `, note: `  ${"n".repeat(1000)}   ` });
    expect(res.status).toBe(201);
    expect(res.body.reference).toBe("r".repeat(120));
    expect(res.body.note).toBe("n".repeat(1000));
  });

  it("la devise saisie en minuscules ou avec des espaces est mise en forme : « eur » devient EUR", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, currency: " eur " });
    expect(res.status).toBe(201);
    expect(res.body.currency).toBe("EUR");
  });

  it("une référence ou une note faite d'espaces n'est pas conservée : elle devient vide (null), jamais une chaîne vide", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, reference: "   ", note: "   " });
    expect(res.status).toBe(201);
    expect(res.body.reference).toBeNull();
    expect(res.body.note).toBeNull();
    const [ligne] = await testDb.select().from(ownerPayouts);
    expect(ligne.reference).toBeNull();
    expect(ligne.note).toBeNull();
  });

  it("la référence et la note sont enregistrées sans leurs espaces de bord", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, reference: "  VIR-1  ", note: "  à vérifier  " });
    expect(res.body).toMatchObject({ reference: "VIR-1", note: "à vérifier" });
  });
});

describe("reversement : ce qui est enregistré", () => {
  it("garde la date saisie, le moyen, le mois et l'année demandés, et l'auteur", async () => {
    const { manager, owner, contract, h } = await agence();
    // Septembre 2025 : une autre année, pour que l'année enregistrée ne puisse pas venir de l'horloge.
    await createInvoice(contract.id, { periodMonth: 9, periodYear: 2025, amount: 600, status: "PAID", paidAt: new Date(2025, 8, 5), dueDate: new Date(2025, 8, 5) });
    const res = await reverser(h, owner.id, { month: 9, year: 2025, amount: 100, method: "CHEQUE", paidAt: "2025-10-03" });
    expect(res.status).toBe(201);
    const [ligne] = await testDb.select().from(ownerPayouts);
    expect(ligne).toMatchObject({ ownerId: owner.id, periodMonth: 9, periodYear: 2025, currency: "EUR", amount: 100, method: "CHEQUE", createdBy: manager.id });
    expect(ligne.paidAt.toISOString()).toBe("2025-10-03T00:00:00.000Z");
  });

  it("le montant est arrondi au centime avant d'être enregistré", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10.006 });
    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(10.01);
  });

  it("un versement daté d'aujourd'hui, même plus tard dans la journée, n'est pas « dans le futur »", async () => {
    const { owner, h } = await agence();
    expect((await reverser(h, owner.id, { amount: 10, paidAt: "2026-10-12T18:00:00" })).status).toBe(201);
    // Le lendemain, lui, l'est.
    const demain = await reverser(h, owner.id, { amount: 10, paidAt: "2026-10-13T00:00:00" });
    expect(demain.status).toBe(400);
    expect(demain.body.code).toBe("PAYOUT_DATE_FUTURE");
  });

  it("le premier jour du mois soldé est accepté, la veille est refusée", async () => {
    const { owner, h } = await agence();
    expect((await reverser(h, owner.id, { amount: 10, paidAt: "2026-09-01T00:00:00" })).status).toBe(201);
    const veille = await reverser(h, owner.id, { amount: 10, paidAt: "2026-08-31T23:59:00" });
    expect(veille.status).toBe(400);
    expect(veille.body.code).toBe("PAYOUT_DATE_BEFORE_MONTH");
  });

  it("le mois en cours est accepté, le mois suivant est refusé (et un an plus tard aussi)", async () => {
    const { owner, h } = await agence();
    // Octobre n'a rien à reverser : le refus attendu est « il ne reste rien », pas « mois pas encore commencé ».
    const courant = await reverser(h, owner.id, { amount: 10, month: 10, paidAt: "2026-10-05" });
    expect(courant.body.code).toBe("PAYOUT_NOTHING_LEFT");
    const suivant = await reverser(h, owner.id, { amount: 10, month: 11 });
    expect(suivant.body.code).toBe("PAYOUT_MONTH_NOT_STARTED");
    const dansUnAn = await reverser(h, owner.id, { amount: 10, month: 1, year: 2027 });
    expect(dansUnAn.body.code).toBe("PAYOUT_MONTH_NOT_STARTED");
    // Décembre de l'an dernier n'est pas un mois futur.
    const passe = await reverser(h, owner.id, { amount: 10, month: 12, year: 2025, paidAt: "2026-01-05" });
    expect(passe.body.code).toBe("PAYOUT_NOTHING_LEFT");
  });

  it("une devise sans activité est refusée avec la devise en cause dans la réponse", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10, currency: "XOF" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "PAYOUT_NO_ACTIVITY_IN_CURRENCY", params: { currency: "XOF" } });
  });

  it("un montant qui s'arrondit à zéro est refusé avec son propre code, un montant nul par le schéma", async () => {
    const { owner, h } = await agence();
    expect((await reverser(h, owner.id, { amount: 0.004 })).body.code).toBe("PAYOUT_AMOUNT_POSITIVE");
    expect((await reverser(h, owner.id, { amount: 0 })).body.code).toBe("VALIDATION_ERROR_FIELD");
  });
});

describe("reversement : le reste à reverser", () => {
  it("un centime de trop est refusé ; le reste exact est accepté ; la réponse indique ce qui reste", async () => {
    const { owner, h } = await agence();
    const trop = await reverser(h, owner.id, { amount: 800.01 });
    expect(trop.status).toBe(409);
    expect(trop.body.code).toBe("PAYOUT_EXCEEDS_REMAINING");
    expect(trop.body.params).toEqual({ amount: formaterMontant(800, "EUR") });
    expect(trop.body.error).toContain(formaterMontant(800, "EUR"));
    expect((await reverser(h, owner.id, { amount: 800 })).status).toBe(201);
  });

  it("« il ne reste rien » porte son code et le statut 409", async () => {
    const { owner, h } = await agence();
    await reverser(h, owner.id, { amount: 800 });
    const res = await reverser(h, owner.id, { amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYOUT_NOTHING_LEFT");
  });

  it("le reste est arrondi au centime : 0,1 + 0,2 déjà reversés sur 0,6, il reste bien 0,30", async () => {
    // En virgule flottante, 0,6 − (0,1 + 0,2) vaut 0,29999999999999993 : sans arrondi, un reversement de 0,30 serait refusé.
    const { manager, owner } = await agence();
    const h = authHeader(tokenFor(manager));
    const petit = await createOwner(manager.id, { managementFeeRate: 0 });
    const bien = await createProperty(manager.id, { ownerId: petit.id });
    const bail = await createContract(bien.id, (await createTenant(manager.id)).id, { startDate: new Date(2025, 0, 1) });
    await createInvoice(bail.id, { periodMonth: 9, amount: 0.6, status: "PAID", paidAt: new Date(2026, 8, 5) });
    expect(owner.id).not.toBe(petit.id);
    expect((await reverser(h, petit.id, { amount: 0.1 })).status).toBe(201);
    expect((await reverser(h, petit.id, { amount: 0.2 })).status).toBe(201);
    const solde = await reverser(h, petit.id, { amount: 0.3 });
    expect(solde.status).toBe(201);
    expect((await crg(h, petit.id)).body.resteAReverserByCurrency).toEqual({ EUR: 0 });
  });

  it("seuls les reversements du MÊME propriétaire, du MÊME mois, de la MÊME année et de la MÊME devise comptent", async () => {
    const { manager, owner, property, tenant, contract, h } = await agence();
    // Même propriétaire, août 2026 : 700 € à reverser, tous reversés.
    await createInvoice(contract.id, { periodMonth: 8, amount: 777.78, status: "PAID", paidAt: new Date(2026, 7, 5), dueDate: new Date(2026, 7, 5) });
    const net = (await crg(h, owner.id, 8)).body.totalNetByCurrency.EUR;
    expect(net).toBeGreaterThan(600);
    expect((await reverser(h, owner.id, { month: 8, amount: net, paidAt: "2026-09-05" })).status).toBe(201);
    // Même propriétaire, septembre 2025 : 700 €, reversés.
    await createInvoice(contract.id, { periodMonth: 9, periodYear: 2025, amount: 777.78, status: "PAID", paidAt: new Date(2025, 8, 5), dueDate: new Date(2025, 8, 5) });
    const net2025 = (await crg(h, owner.id, 9, 2025)).body.totalNetByCurrency.EUR;
    expect((await reverser(h, owner.id, { year: 2025, amount: net2025, paidAt: "2025-10-05" })).status).toBe(201);
    // Même propriétaire, septembre 2026, autre devise : un bien et un bail en francs CFA.
    const bienXof = await createProperty(manager.id, { ownerId: owner.id, title: "Studio Plateau", currency: "XOF" });
    const bailXof = await createContract(bienXof.id, tenant.id, { currency: "XOF", rent: 300000, startDate: new Date(2025, 0, 1) });
    await createInvoice(bailXof.id, { periodMonth: 9, amount: 300000, currency: "XOF", status: "PAID", paidAt: new Date(2026, 8, 7), dueDate: new Date(2026, 8, 7) });
    const netXof = (await crg(h, owner.id)).body.totalNetByCurrency.XOF;
    expect(netXof).toBeGreaterThan(0);
    expect((await reverser(h, owner.id, { currency: "XOF", amount: netXof })).status).toBe(201);
    // Autre propriétaire de la même agence, même mois, même devise.
    const voisin = await autreProprietaire(manager, tenant, "Voisin");
    expect((await reverser(h, voisin.id, { amount: 800 })).status).toBe(201);

    // Tout cela étant déjà reversé, septembre 2026 en euros pour le premier propriétaire reste entier : 800 €.
    const res = await reverser(h, owner.id, { amount: 800 });
    expect(res.status).toBe(201);
    expect(property.id).toBeDefined();
  });

  it("le reversement attend le verrou du propriétaire AVANT de lire ce qui a déjà été reversé", async () => {
    // La base de test (PGlite) n'a qu'une connexion : deux saisies ne peuvent pas s'y chevaucher vraiment. On vérifie donc le
    // contrat lui-même : un verrou transactionnel propre à ce propriétaire, pris avant la lecture du total déjà reversé.
    const { owner, h } = await agence();
    const evenements: string[] = [];
    const vraie = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((fn: (tx: unknown) => Promise<unknown>, ...reste: unknown[]) =>
      (vraie as (f: unknown, ...r: unknown[]) => Promise<unknown>)(
        (tx: Record<string, unknown>) =>
          fn(
            new Proxy(tx, {
              get(cible, prop) {
                const v = Reflect.get(cible, prop, cible);
                if (typeof v !== "function") return v;
                if (prop === "execute") {
                  return (requete: { queryChunks: unknown[] }) => {
                    evenements.push(`execute:${JSON.stringify(requete.queryChunks)}`);
                    return v.call(cible, requete);
                  };
                }
                if (prop === "select") {
                  return (...args: unknown[]) => {
                    evenements.push("select");
                    return v.apply(cible, args);
                  };
                }
                return v.bind(cible);
              },
            })
          ),
        ...reste
      )) as never);

    expect((await reverser(h, owner.id, { amount: 10 })).status).toBe(201);
    expect(evenements[0]).toContain("pg_advisory_xact_lock");
    expect(evenements[0]).toContain(`"reversement:${owner.id}"`);
    expect(evenements.indexOf("select")).toBeGreaterThan(0);
  });
});

describe("reversement : le journal d'activité", () => {
  it("décrit le propriétaire, le montant, la période (mois sur deux chiffres) et le moyen", async () => {
    const { manager, owner, h } = await agence();
    await reverser(h, owner.id, { amount: 500, method: "MOBILE_MONEY" });
    const [entree] = await journal(manager.id, "owner.payout");
    expect(entree).toMatchObject({ entityType: "owner", entityId: owner.id });
    expect(entree.details).toBe(`Reversement de ${formaterMontant(500, "EUR")} au titre de 09/2026 (mobile money).`);
  });

  it.each([
    ["CASH", "espèces"],
    ["CHEQUE", "chèque"],
    ["MOBILE_MONEY", "mobile money"],
    ["OTHER", "autre moyen"],
  ])("le moyen %s est écrit « %s » dans le journal", async (methode, libelle) => {
    const { manager, owner, h } = await agence();
    await reverser(h, owner.id, { amount: 10, method: methode });
    const [entree] = await journal(manager.id, "owner.payout");
    expect(entree.details).toContain(`(${libelle})`);
  });
});

describe("reversement : l'e-mail au propriétaire", () => {
  it("n'écrit pas au propriétaire sans adresse, même si on le demande", async () => {
    const { owner, h } = await agence({ email: "" });
    const res = await reverser(h, owner.id, { amount: 10, notifyOwner: true });
    expect(res.status).toBe(201);
    expect(res.body.emailEnvoye).toBe(false);
    expect(envoi).not.toHaveBeenCalled();
  });

  it("ne l'écrit pas non plus quand on ne le demande pas", async () => {
    const { owner, h } = await agence();
    const res = await reverser(h, owner.id, { amount: 10 });
    expect(res.body.emailEnvoye).toBe(false);
    expect(envoi).not.toHaveBeenCalled();
  });

  it("le message porte le nom de l'agence, le montant arrondi, la date du versement et le moyen, dans la langue du propriétaire", async () => {
    const { manager, owner, h } = await agence({ language: "en" });
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Teranga Immobilier" });
    const res = await reverser(h, owner.id, { amount: 250, method: "CASH", notifyOwner: true, reference: "REF-9", paidAt: "2026-10-05" });
    expect(res.body.emailEnvoye).toBe(true);
    const [destinataire, sujet, html] = envoi.mock.calls[0] as [string, string, string];
    expect(destinataire).toBe(owner.email);
    expect(sujet).toBe("Payment of your rents — September 2026");
    expect(html).toContain("Teranga Immobilier");
    expect(html).toContain("REF-9");
    expect(html).toContain(formaterDate(new Date("2026-10-05"), "en"));
    // Le moyen est dit en anglais dans le message, alors que le journal de l'agence reste en français.
    expect(html).toContain("(cash)");
    expect(html).not.toContain("espèces");
  });

  it("sans nom d'agence enregistré, l'agence par défaut est nommée", async () => {
    const { owner, h } = await agence();
    await reverser(h, owner.id, { amount: 10, notifyOwner: true });
    expect((envoi.mock.calls[0] as [string, string, string])[2]).toContain("Agence Immobilière");
  });

  it("seul le reversement notifié est daté comme tel : les autres reversements du propriétaire ne le sont pas", async () => {
    const { owner, h } = await agence();
    const premier = await reverser(h, owner.id, { amount: 10 });
    const second = await reverser(h, owner.id, { amount: 20, notifyOwner: true });
    const lignes = await testDb.select().from(ownerPayouts);
    expect(lignes.find((l: { id: string }) => l.id === premier.body.id).ownerNotifiedAt).toBeNull();
    expect(lignes.find((l: { id: string }) => l.id === second.body.id).ownerNotifiedAt).not.toBeNull();
  });

  it("un e-mail qui ne part pas n'annule pas le reversement : il est enregistré, et la réponse dit que le message n'est pas parti", async () => {
    const { owner, h } = await agence();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    envoi.mockRejectedValueOnce(new Error("SMTP indisponible"));
    const res = await reverser(h, owner.id, { amount: 10, notifyOwner: true });
    expect(res.status).toBe(201);
    expect(res.body.emailEnvoye).toBe(false);
    const [ligne] = await testDb.select().from(ownerPayouts);
    expect(ligne.ownerNotifiedAt).toBeNull();
  });
});

describe("suppression d'un reversement : réponses et journal", () => {
  it("un reversement inconnu répond 404 avec son code", async () => {
    const { owner, h } = await agence();
    const res = await request(app).delete(`/api/crg/${owner.id}/payouts/inconnu`).set(h);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("PAYOUT_NOT_FOUND");
  });

  it("le journal décrit le montant et la période supprimés", async () => {
    const { manager, owner, h } = await agence();
    const r = await reverser(h, owner.id, { amount: 500 });
    await request(app).delete(`/api/crg/${owner.id}/payouts/${r.body.id}`).set(h);
    const [entree] = await journal(manager.id, "owner.payout_delete");
    expect(entree).toMatchObject({ entityType: "owner", entityId: owner.id });
    expect(entree.details).toBe(`Reversement de ${formaterMontant(500, "EUR")} au titre de 09/2026 supprimé.`);
  });
});

describe("synthèse des reversements : ce qu'elle accepte et ce qu'elle montre", () => {
  const synthese = (h: Record<string, string>, requete = "month=9&year=2026") => request(app).get(`/api/crg/payouts/summary?${requete}`).set(h);

  it.each([
    ["mois 0", "month=0&year=2026"],
    ["mois 13", "month=13&year=2026"],
    ["mois décimal", "month=9.5&year=2026"],
    ["année 1999", "month=9&year=1999"],
    ["année 2101", "month=9&year=2101"],
  ])("refuse : %s", async (_nom, requete) => {
    const { h } = await agence();
    const res = await synthese(h, requete);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR_FIELD");
  });

  it("rappelle le mois et l'année demandés", async () => {
    const { h } = await agence();
    const res = await synthese(h);
    expect(res.body).toMatchObject({ month: 9, year: 2026 });
  });

  it("ne montre que les propriétaires de l'agence, jamais ceux d'une autre", async () => {
    const { manager, tenant, h } = await agence();
    const autre = await createManager({ subscriptionStatus: "ACTIVE" });
    const etranger = await createOwner(autre.id, { firstName: "Etienne", lastName: "Etranger" });
    const mien = await autreProprietaire(manager, tenant, "Cheikh");
    const res = await synthese(h);
    const ids = res.body.owners.map((o: { ownerId: string }) => o.ownerId);
    expect(ids).toContain(mien.id);
    expect(ids).not.toContain(etranger.id);
    expect(res.body.owners).toHaveLength(2);
  });

  it("n'inclut pas les propriétaires anonymisés", async () => {
    const { manager, h } = await agence();
    const anonyme = await createOwner(manager.id, { firstName: "Ancien", lastName: "Partant", anonymizedAt: new Date() });
    const res = await synthese(h);
    expect(res.body.owners.map((o: { ownerId: string }) => o.ownerId)).not.toContain(anonyme.id);
    expect(res.body.owners).toHaveLength(1);
  });

  it("trie les propriétaires par nom, et chaque ligne porte le nom de SON propriétaire", async () => {
    const { manager, tenant, h } = await agence();
    // Créés dans le désordre : Zeina, puis Awa, puis Moussa ; le propriétaire de l'agence() est « Fatou Diop ».
    const zeina = await autreProprietaire(manager, tenant, "Zeina");
    const awa = await autreProprietaire(manager, tenant, "Awa");
    const moussa = await autreProprietaire(manager, tenant, "Moussa");
    const res = await synthese(h);
    const noms: string[] = res.body.owners.map((o: { ownerName: string }) => o.ownerName);
    expect(noms).toHaveLength(4);
    expect(noms).toEqual([...noms].sort((a, b) => a.localeCompare(b)));
    for (const [proprio, nom] of [[zeina, "Zeina"], [awa, "Awa"], [moussa, "Moussa"]] as const) {
      const ligne = res.body.owners.find((o: { ownerId: string }) => o.ownerId === proprio.id);
      expect(ligne.ownerName).toContain(nom);
    }
  });

  it("net, reversé et reste ne sont pas intervertis, et le reste suit les reversements", async () => {
    const { owner, h } = await agence();
    await reverser(h, owner.id, { amount: 300 });
    const ligne = (await synthese(h)).body.owners[0];
    expect(ligne.netByCurrency).toEqual({ EUR: 800 });
    expect(ligne.reverseByCurrency).toEqual({ EUR: 300 });
    expect(ligne.resteByCurrency).toEqual({ EUR: 500 });
    // Un autre mois n'a ni net ni reversement.
    const autreMois = (await synthese(h, "month=8&year=2026")).body.owners[0];
    expect(autreMois.reverseByCurrency).toEqual({});
    expect(autreMois.netByCurrency).not.toEqual({ EUR: 800 });
  });
});
