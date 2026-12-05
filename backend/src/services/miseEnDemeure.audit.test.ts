import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agencySettings, contractCotenants, contractGuarantors, contracts, formalNotices, invoices, users } from "../db/schema";
import { createContract, createInvoice, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { nomAvecCivilite, nomComplet } from "../utils/nom";
import * as emailService from "./email.service";
import { formalNoticeEmail, guarantorFormalNoticeEmail } from "./email.service";
import {
  bauxAMettreEnDemeure,
  donneesDuCourrier,
  emettreMiseEnDemeure,
  impayesDuBail,
  referenceMiseEnDemeure,
} from "./miseEnDemeure.service";

/**
 * Audit par sabotage de miseEnDemeure.service.ts (la mise en demeure de payer : impayés d'un bail, baux à mettre en demeure,
 * données du courrier, émission et envois).
 * 208 mutations du service ont été jouées contre les 8 fichiers de tests qui l'exercent (miseEnDemeure.test.ts,
 * miseEnDemeure.cas.test.ts, formalNotice.audit.test.ts, miseEnDemeureCongeSolde.durcissement.test.ts, les tests d'isolation…) : 44 survivaient.
 * Ce fichier en tue 35 ; les 9 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - le calcul des jours de retard à partir de l'instant plutôt que du début de la journée (maturité d'une facture, retard affiché) :
 *    `joursEntre` ramène déjà les deux dates à leur jour civil, l'heure ne change jamais le résultat ;
 *  - la garde « aucun bail » avant la lecture des mises en demeure déjà émises : une liste vide d'identifiants ne ramène aucune ligne ;
 *  - le décompte négatif des factures mûres : la liste ne retient un bail que si ce décompte n'est pas nul, et un décompte négatif
 *    n'est pas nul non plus ;
 *  - le « contrat introuvable » des données du courrier : la mise en demeure est liée à son bail par une clé étrangère, un courrier
 *    sans bail n'existe pas (trois mutations : le contrôle, son statut, son code) ;
 *  - le tri des factures dans la signature anti-doublon : les deux listes comparées sortent toutes deux de `impayesDuBail`, déjà triée
 *    par échéance ; seul l'ordre de deux échéances identiques, que la base ne garantit pas, pourrait les distinguer ;
 *  - le verrou du bail (`FOR UPDATE`) : il ne protège que de deux requêtes simultanées, que la base de test, à une seule connexion,
 *    ne peut pas jouer.
 *
 * Ce que les tests existants ne voyaient pas : l'échéance du jour (à minuit ou plus tard dans la journée) qui n'est pas un impayé, les
 * réglages et le pays d'UNE agence, les garants d'UN bail, la devise, le début du bail et le droit applicable du courrier, le nom
 * d'agence vide, deux mises en demeure aux montants identiques mais aux factures différentes, la fenêtre anti-doublon propre à
 * chaque bail, le texte exact des e-mails (locataire, colocataire, garant) avec leur pièce jointe, et la mise à jour de la seule
 * mise en demeure émise.
 */

const MAINTENANT = new Date(2026, 6, 1, 12, 0, 0);
const jours = (n: number) => new Date(2026, 6, 1 - n);

afterEach(() => {
  vi.restoreAllMocks();
});

async function agence(overrides: Partial<typeof contracts.$inferInsert> = {}) {
  const manager = await createManager();
  const property = await createProperty(manager.id, { title: "Villa des Almadies", address: "5 route des Almadies, Dakar" });
  const tenant = await createTenant(manager.id, { firstName: "Awa", lastName: "Diop", email: "awa@test.local", civility: "MME" });
  const contract = await createContract(property.id, tenant.id, { status: "ACTIVE", startDate: new Date(2025, 0, 1), endDate: new Date(2028, 0, 1), ...overrides });
  return { manager, property, tenant, contract };
}

/** Un bail de plus pour la même agence. */
async function unBail(managerId: string, titre: string, overrides: { currency?: string } = {}) {
  const property = await createProperty(managerId, { title: titre });
  const tenant = await createTenant(managerId, { firstName: "Moi", lastName: titre });
  const contract = await createContract(property.id, tenant.id, { status: "ACTIVE", startDate: new Date(2025, 0, 1), endDate: new Date(2028, 0, 1), ...overrides });
  return { property, tenant, contract };
}

const emettre = (a: { manager: { id: string }; contract: { id: string } }, extra: Partial<Parameters<typeof emettreMiseEnDemeure>[0]> = {}) =>
  emettreMiseEnDemeure({
    contractId: a.contract.id,
    managerId: a.manager.id,
    deadlineDays: 8,
    envoyerParEmail: false,
    prevenirGarants: false,
    createdBy: a.manager.id,
    maintenant: MAINTENANT,
    ...extra,
  });

describe("l'échéance du jour n'est pas un impayé", () => {
  it("impayesDuBail : ni l'échéance posée à minuit, ni celle plus tard dans la journée ; la veille au soir, si", async () => {
    const { contract } = await agence();
    await createInvoice(contract.id, { status: "PENDING", dueDate: new Date(2026, 6, 1, 0, 0, 0), periodMonth: 7 });
    await createInvoice(contract.id, { status: "PENDING", dueDate: new Date(2026, 6, 1, 8, 0, 0), periodMonth: 8 });
    await createInvoice(contract.id, { status: "PENDING", dueDate: new Date(2026, 5, 30, 23, 0, 0), periodMonth: 6 });

    const impayes = await impayesDuBail(contract.id, MAINTENANT);

    expect(impayes.map((f: { periodMonth: number }) => f.periodMonth)).toEqual([6]);
  });

  it("bauxAMettreEnDemeure : les échéances du jour n'entrent ni dans le nombre d'impayés ni dans le total", async () => {
    const a = await agence();
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5, amount: 500 });
    await createInvoice(a.contract.id, { status: "PENDING", dueDate: new Date(2026, 6, 1, 0, 0, 0), periodMonth: 7, amount: 300 });
    await createInvoice(a.contract.id, { status: "PENDING", dueDate: new Date(2026, 6, 1, 8, 0, 0), periodMonth: 8, amount: 200 });

    const liste = await bauxAMettreEnDemeure(a.manager.id, MAINTENANT);

    expect(liste).toHaveLength(1);
    expect(liste[0]).toMatchObject({ unpaidCount: 1, totalDue: 500 });
  });
});

describe("bauxAMettreEnDemeure", () => {
  it("lit les réglages de SON agence, pas ceux d'une autre", async () => {
    // Une autre agence, créée avant, relance vite : une facture de 15 jours y serait déjà mûre.
    const autre = await createManager();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Autre", overdueRemindersEnabled: true, overdueGraceDays: 2, overdueIntervalDays: 2 });
    const a = await agence();
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(15), periodMonth: 6 });

    // Sans relances (réglage par défaut de l'agence) : il faut 30 jours de retard.
    expect(await bauxAMettreEnDemeure(a.manager.id, MAINTENANT)).toEqual([]);
  });

  it("rend la devise du bail", async () => {
    const a = await agence({ currency: "XOF" });
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5, currency: "XOF" });

    const [bail] = await bauxAMettreEnDemeure(a.manager.id, MAINTENANT);

    expect(bail.currency).toBe("XOF");
  });

  it("classe du bail le plus en retard au moins en retard", async () => {
    const a = await agence();
    const b = await unBail(a.manager.id, "Villa B");
    // Le bail le moins en retard est créé en premier : l'ordre de la base ne suffit pas.
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(35), periodMonth: 5 });
    await createInvoice(b.contract.id, { status: "LATE", dueDate: jours(60), periodMonth: 4 });

    const liste = await bauxAMettreEnDemeure(a.manager.id, MAINTENANT);

    expect(liste.map((l: { daysLate: number }) => l.daysLate)).toEqual([60, 35]);
  });
});

describe("donneesDuCourrier", () => {
  it("ne lit que les réglages, le pays et les garants du bon gestionnaire et du bon bail ; rend la devise, le début du bail et le droit applicable", async () => {
    // Une autre agence, créée avant, avec ses réglages, son pays, un bail et un garant.
    const autre = await createManager();
    await testDb.update(users).set({ country: "FR" }).where(eq(users.id, autre.id));
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence Autre", phone: "+33100000000" });
    const bailAutre = await unBail(autre.id, "Villa Autre");
    await testDb.insert(contractGuarantors).values({ contractId: bailAutre.contract.id, firstName: "Intrus", lastName: "Garant", phone: "+33100000001" });

    const a = await agence({ currency: "XOF", applicableLaw: "OHADA" });
    await testDb.update(users).set({ country: "SN" }).where(eq(users.id, a.manager.id));
    await testDb.insert(agencySettings).values({ userId: a.manager.id, agencyName: "Agence Teranga", phone: "+221338000000" });
    await testDb.insert(contractGuarantors).values({ contractId: a.contract.id, firstName: "Moussa", lastName: "Sow", phone: "+221770000000" });
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), currency: "XOF" });
    const { notice } = await emettre(a);

    const d = await donneesDuCourrier(notice);

    expect(d.agency.name).toBe("Agence Teranga");
    expect(d.agency.phone).toBe("+221338000000");
    expect(d.pays).toBe("SN");
    expect(d.garants).toEqual(["Moussa Sow"]);
    expect(d.currency).toBe("XOF");
    expect(d.contractStartDate).toEqual(new Date(2025, 0, 1));
    expect(d.applicableLaw).toBe("OHADA");
  });

  it("remplace un nom d'agence vide par le nom par défaut", async () => {
    const a = await agence();
    await testDb.insert(agencySettings).values({ userId: a.manager.id, agencyName: "" });
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40) });
    const { notice } = await emettre(a);

    expect((await donneesDuCourrier(notice)).agency.name).toBe("Agence Immobilière");
  });
});

describe("émission : le doublon", () => {
  it("deux mises en demeure de même montant mais sur des factures différentes ne sont pas des doublons", async () => {
    const a = await agence();
    const premiere = await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5, amount: 500 });
    await emettre(a);
    // La première facture est réglée ; une autre, du même montant, est échue : ce n'est pas la même réclamation.
    await testDb.update(invoices).set({ status: "PAID" }).where(eq(invoices.id, premiere.id));
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(35), periodMonth: 6, amount: 500 });

    const seconde = await emettre(a, { maintenant: new Date(MAINTENANT.getTime() + 3_600_000) });

    expect(seconde.notice.id).toBeTruthy();
    expect(await testDb.select().from(formalNotices)).toHaveLength(2);
  });

  it("la fenêtre anti-doublon est celle du bail : la dernière mise en demeure d'un AUTRE bail ne la masque pas", async () => {
    const a = await agence();
    const b = await unBail(a.manager.id, "Villa B");
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5 });
    await createInvoice(b.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5 });
    await emettre(a);
    await emettre({ manager: a.manager, contract: b.contract }, { maintenant: new Date(MAINTENANT.getTime() + 3_600_000) });

    await expect(emettre(a, { maintenant: new Date(MAINTENANT.getTime() + 2 * 3_600_000) })).rejects.toMatchObject({
      statusCode: 409,
      code: "FORMAL_NOTICE_DUPLICATE",
    });
  });
});

describe("émission : les e-mails", () => {
  it("écrit au locataire, aux colocataires et aux garants du BAIL, avec le texte attendu et le courrier en pièce jointe", async () => {
    const a = await agence({ currency: "XOF" });
    await testDb.insert(agencySettings).values({ userId: a.manager.id, agencyName: "Agence Teranga", email: "agence@test.local" });
    const coloc = await createTenant(a.manager.id, { firstName: "Ibou", lastName: "Fall", email: "ibou@test.local", civility: "M" });
    await testDb.insert(contractCotenants).values({ contractId: a.contract.id, tenantId: coloc.id });
    await testDb.insert(contractGuarantors).values({ contractId: a.contract.id, civility: "M", firstName: "Moussa", lastName: "Sow", phone: "+221770000000", email: "moussa@test.local", maxAmount: 1000 });
    // Un autre bail de la même agence, avec son propre garant : il ne doit rien recevoir.
    const b = await unBail(a.manager.id, "Villa B");
    await testDb.insert(contractGuarantors).values({ contractId: b.contract.id, firstName: "Intrus", lastName: "Garant", phone: "+221770000009", email: "intrus@test.local" });
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), amount: 500, currency: "XOF" });
    const envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);

    const res = await emettre(a, { envoyerParEmail: true, prevenirGarants: true, deadlineDays: 15 });

    const reference = referenceMiseEnDemeure(res.notice);
    const fichier = `mise-en-demeure-${reference}.pdf`;
    expect(envoi.mock.calls.map((c) => c[0])).toEqual(["awa@test.local", "ibou@test.local", "moussa@test.local"]);
    expect(res.notice.currency).toBe("XOF");
    const commun = { propertyTitle: "Villa des Almadies", totalDue: res.notice.totalDue, currency: res.notice.currency, deadlineDays: 15, agencyName: "Agence Teranga", reference };
    const [locataire, colocataire, garant] = envoi.mock.calls;

    const attenduLocataire = formalNoticeEmail({ ...commun, tenantName: nomAvecCivilite({ ...a.tenant }) });
    expect(locataire[1]).toBe(attenduLocataire.subject);
    expect(locataire[2]).toBe(attenduLocataire.html);
    const attenduColoc = formalNoticeEmail({ ...commun, tenantName: nomAvecCivilite(coloc) });
    expect(colocataire[1]).toBe(attenduColoc.subject);
    expect(colocataire[2]).toBe(attenduColoc.html);
    const attenduGarant = guarantorFormalNoticeEmail({ ...commun, guarantorName: "Monsieur Moussa Sow", maxAmount: 1000, tenantName: nomComplet(a.tenant) });
    expect(garant[1]).toBe(attenduGarant.subject);
    expect(garant[2]).toBe(attenduGarant.html);

    for (const appel of envoi.mock.calls) {
      const pieces = appel[3] as Array<{ filename: string; contentType: string }>;
      expect(pieces).toHaveLength(1);
      expect(pieces[0]).toMatchObject({ filename: fichier, contentType: "application/pdf" });
    }
    expect(res).toMatchObject({ emailEnvoye: true, colocatairesPrevenus: 1, garantsPrevenus: 1 });
  });

  it("ne met à jour que la mise en demeure émise : celle d'un autre bail garde sa date d'envoi et son nombre de garants", async () => {
    const a = await agence();
    const b = await unBail(a.manager.id, "Villa B");
    await createInvoice(a.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5 });
    await createInvoice(b.contract.id, { status: "LATE", dueDate: jours(40), periodMonth: 5 });
    const autre = await emettre({ manager: a.manager, contract: b.contract });
    vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    await testDb.insert(contractGuarantors).values({ contractId: a.contract.id, firstName: "Moussa", lastName: "Sow", phone: "+221770000000", email: "moussa@test.local" });

    await emettre(a, { envoyerParEmail: true, prevenirGarants: true });

    const [intacte] = await testDb.select().from(formalNotices).where(eq(formalNotices.id, autre.notice.id));
    expect(intacte.emailSentAt).toBeNull();
    expect(intacte.guarantorsNotified).toBe(0);
  });
});
