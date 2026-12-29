/**
 * Audit par sabotage de email.service.ts, tranche 2 : les modèles d'e-mails.
 *
 * Chaque modèle est vérifié sur ce que le destinataire lit vraiment : texte saisi échappé, langue par défaut,
 * textes de la bonne langue, dates et montants écrits dans la langue (et la devise) de la personne, liens, et les
 * cas particuliers (pluriels, valeurs absentes, seuils).
 */
import { describe, expect, it } from "vitest";
import * as E from "./email.service";
import { escapeHtml } from "../utils/html";
import { formaterDate, formaterDateHeure, nomDuMois, LANGUES, type Langue } from "../utils/langue";
import { formaterMontant } from "../utils/montant";
import { TEXTES_COMPTE } from "./email.comptes.textes";
import { TEXTES_LOCATAIRE } from "./email.locataire.textes";
import { TEXTES_SUITE } from "./email.suite.textes";

const COMPTE = TEXTES_COMPTE as any;
const SUITE = TEXTES_SUITE as any;
const LOC = TEXTES_LOCATAIRE as any;

const HOSTILE = `<b>"&'`;
const HOSTILE_ECHAPPE = escapeHtml(HOSTILE);
const D1 = new Date("2026-03-05T10:30:00.000Z");
const D2 = new Date("2026-11-20T15:45:00.000Z");
const MONTANT = 1234567.5;
const URL_APP = "https://app.exemple.test";

const m = (n: number, devise: string, l: Langue) => escapeHtml(formaterMontant(n, devise, l));
const d = (x: Date, l: Langue) => escapeHtml(formaterDate(x, l));
const dh = (x: Date, l: Langue) => escapeHtml(formaterDateHeure(x, l));

type Resultat = { subject: string; html: string };
type Cas = {
  nom: string;
  fn: (p: any) => Resultat;
  base: Record<string, any>;
  /** Paramètres texte saisis par une personne : ils doivent être échappés dans le HTML. */
  hostiles: string[];
  /** Textes propres à la langue qui doivent figurer dans le message. */
  marq?: (l: Langue) => string[];
  /** Dates et montants que le message doit écrire dans la langue. */
  att?: (l: Langue, p: any) => string[];
  /** Liens présents tels quels. */
  liens?: string[];
  /** Le modèle n'a pas de paramètre de langue. */
  sansLangue?: boolean;
};

const bonjourPied = (l: Langue) => [COMPTE[l].bonjour, COMPTE[l].pied];

const CAS: Cas[] = [
  {
    nom: "passwordResetEmail",
    fn: E.passwordResetEmail,
    base: { resetUrl: `${URL_APP}/reset?t=1` },
    hostiles: [],
    marq: (l) => [COMPTE[l].motDePasseOublie.titre, COMPTE[l].motDePasseOublie.bouton, ...bonjourPied(l)],
    liens: [`href="${URL_APP}/reset?t=1"`],
  },
  {
    nom: "teamInvitationEmail",
    fn: E.teamInvitationEmail,
    base: { agencyName: "Agence Test", ownerName: "Awa Diop", inviteUrl: `${URL_APP}/invite?t=2` },
    hostiles: ["agencyName", "ownerName"],
    marq: (l) => [COMPTE[l].invitationEquipe.titre, COMPTE[l].invitationEquipe.bouton, ...bonjourPied(l)],
    liens: [`href="${URL_APP}/invite?t=2"`],
  },
  {
    nom: "ownerInvitationEmail",
    fn: E.ownerInvitationEmail,
    base: { ownerName: "Moussa Fall", agencyName: "Agence Test", inviteUrl: `${URL_APP}/invite?t=3` },
    hostiles: ["ownerName", "agencyName"],
    marq: (l) => [COMPTE[l].invitationProprietaire.titre, COMPTE[l].invitationProprietaire.bouton, COMPTE[l].pied],
    liens: [`href="${URL_APP}/invite?t=3"`],
  },
  {
    nom: "emailVerificationEmail",
    fn: E.emailVerificationEmail,
    base: { verifyUrl: `${URL_APP}/verify?t=4` },
    hostiles: [],
    marq: (l) => [COMPTE[l].confirmationAdresse.titre, COMPTE[l].confirmationAdresse.bouton, ...bonjourPied(l)],
    liens: [`href="${URL_APP}/verify?t=4"`],
  },
  {
    nom: "googleWelcomeEmail",
    fn: E.googleWelcomeEmail,
    base: { appUrl: `${URL_APP}/app`, trialDays: 17 },
    hostiles: [],
    marq: (l) => [COMPTE[l].bienvenueGoogle.titre, COMPTE[l].bienvenueGoogle.intro(17), COMPTE[l].bienvenueGoogle.bouton, ...bonjourPied(l)],
    liens: [`href="${URL_APP}/app"`],
  },
  {
    nom: "accountAlreadyExistsEmail",
    fn: E.accountAlreadyExistsEmail,
    base: { loginUrl: `${URL_APP}/login`, resetUrl: `${URL_APP}/reset` },
    hostiles: ["loginUrl", "resetUrl"],
    marq: (l) => [COMPTE[l].compteDejaExistant.titre, COMPTE[l].compteDejaExistant.bouton, ...bonjourPied(l)],
    liens: [`href="${URL_APP}/login"`],
  },
  {
    nom: "contractEndingReminderEmail",
    fn: E.contractEndingReminderEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", endDate: D1, daysLeft: 12 },
    hostiles: ["tenantName", "propertyTitle"],
    marq: (l) => [SUITE[l].finDeContrat.titre, SUITE[l].finDeContrat.conseil, ...bonjourPied(l)],
    att: (l, p) => [d(p.endDate, l)],
  },
  {
    nom: "insurancePolicyExpiryReminderEmail",
    fn: E.insurancePolicyExpiryReminderEmail,
    base: { propertyTitle: "Villa Rose", insurerName: "Assureur SA", policyNumber: "POL-9", expiryDate: D2, daysLeft: 9 },
    hostiles: ["propertyTitle", "insurerName", "policyNumber"],
    marq: (l) => [SUITE[l].assurance.titre, SUITE[l].assurance.conseil, ...bonjourPied(l)],
    att: (l, p) => [d(p.expiryDate, l)],
  },
  {
    nom: "referralRewardEmail",
    fn: E.referralRewardEmail,
    base: { days: 30, newEndDate: D2, frontendUrl: URL_APP },
    hostiles: [],
    marq: (l) => [SUITE[l].parrainage.titre, SUITE[l].parrainage.bouton, SUITE[l].parrainage.suite, ...bonjourPied(l)],
    att: (l, p) => [d(p.newEndDate, l)],
    liens: [`href="${URL_APP}/parrainage"`],
  },
  {
    nom: "adminMessageEmail",
    fn: E.adminMessageEmail,
    base: { subject: "Sujet libre", message: "Texte libre" },
    hostiles: ["subject", "message"],
    marq: (l) => [COMPTE[l].bonjour],
  },
  {
    nom: "newMessageFromManagerEmail",
    fn: E.newMessageFromManagerEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", content: "Bonjour, un mot", frontendUrl: URL_APP },
    hostiles: ["tenantName", "propertyTitle", "content"],
    marq: (l) => [SUITE[l].message.titre, SUITE[l].message.bouton, ...SUITE[l].guillemets, COMPTE[l].pied],
    liens: [`href="${URL_APP}/portail/messages"`],
  },
  {
    nom: "maintenanceAnnouncementEmail",
    fn: E.maintenanceAnnouncementEmail,
    base: { debut: D1, fin: D2, message: "Mot de l'équipe" },
    hostiles: ["message"],
    marq: (l) => [SUITE[l].maintenance.titre, SUITE[l].maintenance.pendant, SUITE[l].maintenance.messageEquipe, SUITE[l].maintenance.conseil, ...bonjourPied(l)],
    att: (l, p) => [dh(p.debut, l), dh(p.fin, l)],
  },
  {
    nom: "newMessageForOwnerEmail",
    fn: E.newMessageForOwnerEmail,
    base: { ownerName: "Moussa Fall", content: "Un mot pour vous", frontendUrl: URL_APP },
    hostiles: ["ownerName", "content"],
    marq: (l) => [SUITE[l].messageProprietaire.titre, SUITE[l].messageProprietaire.bouton, ...SUITE[l].guillemets, COMPTE[l].pied],
    liens: [`href="${URL_APP}/proprietaire/messages"`],
  },
  {
    nom: "rentDueReminderEmail",
    fn: E.rentDueReminderEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", amount: MONTANT, currency: "EUR", periodMonth: 3, periodYear: 2026, dueDate: D1, frontendUrl: URL_APP },
    hostiles: ["tenantName", "propertyTitle", "currency"],
    marq: (l) => [LOC[l].avisEcheance.bandeau, LOC[l].avisEcheance.boutonSansPaiement, LOC[l].avisEcheance.conformite, LOC[l].avisEcheance.sansPaiement, LOC[l].avisEcheance.pied, LOC[l].avisEcheance.montantLabel],
    att: (l, p) => [m(p.amount, "EUR", l), d(p.dueDate, l), nomDuMois(p.periodMonth, l)],
    liens: [`href="${URL_APP}/portail/paiements"`],
  },
  {
    nom: "rentDueSoonReminderEmail",
    fn: E.rentDueSoonReminderEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", amount: MONTANT, currency: "EUR", periodMonth: 3, periodYear: 2026, daysLeft: 3, dueDate: D1, frontendUrl: URL_APP },
    hostiles: ["tenantName", "propertyTitle", "currency"],
    marq: (l) => [LOC[l].rappelAvantEcheance.bandeau, LOC[l].rappelAvantEcheance.boutonSansPaiement, LOC[l].rappelAvantEcheance.pied],
    att: (l, p) => [m(p.amount, "EUR", l), d(p.dueDate, l), nomDuMois(p.periodMonth, l)],
    liens: [`href="${URL_APP}/portail/paiements"`],
  },
  {
    nom: "rentRevisionEmail",
    fn: E.rentRevisionEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", previousRent: 1000.5, newRent: MONTANT, currency: "EUR", effectiveDate: D2, motif: "indexation", note: "Une note" },
    hostiles: ["tenantName", "propertyTitle", "motif", "note", "currency"],
    marq: (l) => [SUITE[l].revision.bandeau, SUITE[l].revision.loyerActuel, SUITE[l].revision.nouveauLoyer, SUITE[l].revision.base, SUITE[l].revision.suite],
    att: (l, p) => [m(p.previousRent, "EUR", l), m(p.newRent, "EUR", l), escapeHtml(formaterDate(p.effectiveDate, l, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }))],
  },
  {
    nom: "ownerPayoutEmail",
    fn: E.ownerPayoutEmail,
    base: { ownerName: "Moussa Fall", agencyName: "Agence Test", amount: MONTANT, currency: "EUR", periodMonth: 3, periodYear: 2026, paidAt: D2, methodLabel: "virement", reference: "REF-1" },
    hostiles: ["ownerName", "agencyName", "methodLabel", "reference", "currency"],
    marq: (l) => [SUITE[l].reversement.bandeau, SUITE[l].reversement.detail],
    att: (l, p) => [m(p.amount, "EUR", l), d(p.paidAt, l), escapeHtml(`${nomDuMois(p.periodMonth, l)} ${p.periodYear}`)],
  },
  {
    nom: "overdueReminderEmail",
    fn: E.overdueReminderEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", amount: MONTANT, currency: "EUR", periodMonth: 3, periodYear: 2026, dueDate: D1, daysLate: 6, niveau: 2, agencyName: "Agence Test" },
    hostiles: ["tenantName", "propertyTitle", "agencyName", "currency"],
    marq: (l) => [LOC[l].relance.titres[2], LOC[l].relance.resteAPayer, LOC[l].relance.instructionSansPaiement],
    att: (l, p) => [m(p.amount, "EUR", l), d(p.dueDate, l), escapeHtml(`${nomDuMois(p.periodMonth, l)} ${p.periodYear}`)],
  },
  {
    nom: "guarantorUnpaidNoticeEmail",
    fn: E.guarantorUnpaidNoticeEmail,
    base: { guarantorName: "Fatou Ba", maxAmount: 500000.5, tenantName: "Awa Diop", propertyTitle: "Villa Rose", amount: MONTANT, currency: "EUR", periodMonth: 3, periodYear: 2026, agencyName: "Agence Test" },
    hostiles: ["guarantorName", "tenantName", "propertyTitle", "agencyName", "currency"],
    att: (l, p) => [m(p.amount, "EUR", l), m(p.maxAmount, "EUR", l), escapeHtml(`${nomDuMois(p.periodMonth, l)} ${p.periodYear}`)],
  },
  {
    nom: "paymentReceiptEmail",
    fn: E.paymentReceiptEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", periodMonth: 3, periodYear: 2026, amount: MONTANT, currency: "EUR" },
    hostiles: ["tenantName", "propertyTitle", "currency"],
    marq: (l) => [LOC[l].quittance.titre, LOC[l].quittance.jointe, COMPTE[l].pied],
    att: (l, p) => [m(p.amount, "EUR", l), nomDuMois(p.periodMonth, l)],
  },
  {
    nom: "partialPaymentReceiptEmail",
    fn: E.partialPaymentReceiptEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", periodMonth: 3, periodYear: 2026, currency: "EUR", paymentAmount: 300.25, paymentDate: D1, paymentMethod: "CASH", rent: MONTANT, alreadyPaid: 700.75, remaining: 4321.5, agencyName: "Agence Test" },
    hostiles: ["tenantName", "propertyTitle", "agencyName", "currency", "paymentMethod"],
    marq: (l) => [LOC[l].recuPartiel.titre, LOC[l].recuPartiel.loyer, LOC[l].recuPartiel.dejaRegle, LOC[l].recuPartiel.reste, LOC[l].recuPartiel.note, COMPTE[l].pied],
    att: (l, p) => [m(p.paymentAmount, "EUR", l), m(p.rent, "EUR", l), m(p.alreadyPaid, "EUR", l), m(p.remaining, "EUR", l), escapeHtml(formaterDate(p.paymentDate, l, {}))],
  },
  // Modèles sans langue (français seulement)
  {
    nom: "depositRefundEmail",
    fn: E.depositRefundEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", deposit: MONTANT, deductions: [{ label: "Peinture", amount: 100.5 }], refundedAmount: 2000.25, currency: "EUR", frontendUrl: URL_APP },
    hostiles: ["tenantName", "propertyTitle", "currency"],
    att: (_l, p) => [m(p.deposit, "EUR", "fr"), m(p.refundedAmount, "EUR", "fr")],
    liens: [`href="${URL_APP}/portail/contrats"`],
    sansLangue: true,
  },
  {
    nom: "formalNoticeEmail",
    fn: E.formalNoticeEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", totalDue: MONTANT, currency: "EUR", deadlineDays: 8, agencyName: "Agence Test", reference: "MED-1" },
    hostiles: ["tenantName", "propertyTitle", "agencyName", "reference", "currency"],
    att: (_l, p) => [m(p.totalDue, "EUR", "fr")],
    sansLangue: true,
  },
  {
    nom: "settlementEmail",
    fn: E.settlementEmail,
    base: { tenantName: "Awa Diop", propertyTitle: "Villa Rose", balance: MONTANT, currency: "EUR", agencyName: "Agence Test", reference: "STC-1" },
    hostiles: ["tenantName", "propertyTitle", "agencyName", "reference", "currency"],
    att: (_l, p) => [m(p.balance, "EUR", "fr")],
    sansLangue: true,
  },
  {
    nom: "guarantorFormalNoticeEmail",
    fn: E.guarantorFormalNoticeEmail,
    base: { guarantorName: "Fatou Ba", maxAmount: 500000.5, tenantName: "Awa Diop", propertyTitle: "Villa Rose", totalDue: MONTANT, currency: "EUR", deadlineDays: 8, agencyName: "Agence Test", reference: "MED-1" },
    hostiles: ["guarantorName", "tenantName", "propertyTitle", "agencyName", "currency"],
    att: (_l, p) => [m(p.totalDue, "EUR", "fr"), m(p.maxAmount, "EUR", "fr")],
    sansLangue: true,
  },
];

const TOUTES = LANGUES as readonly Langue[];
const baseDe = (nom: string) => CAS.find((c) => c.nom === nom)!.base;

describe("modèles d'e-mails : ce que le destinataire lit", () => {
  for (const cas of CAS) {
    describe(cas.nom, () => {
      for (const cle of cas.hostiles) {
        it(`échappe « ${cle} » saisi par une personne`, () => {
          const { html } = cas.fn({ ...cas.base, [cle]: HOSTILE });
          expect(html).not.toContain("<b>");
          expect(html).toContain(HOSTILE_ECHAPPE);
        });
      }

      it("écrit en français sans paramètre de langue, comme avec langue « fr »", () => {
        const sans = cas.fn(cas.base);
        const avec = cas.fn({ ...cas.base, langue: "fr" });
        expect(sans.html).toBe(avec.html);
        expect(sans.subject).toBe(avec.subject);
        if (cas.marq) for (const t of cas.marq("fr")) expect(sans.html).toContain(t);
      });

      if (!cas.sansLangue) {
        for (const l of TOUTES) {
          it(`utilise les textes, dates et montants de la langue « ${l} »`, () => {
            const { html } = cas.fn({ ...cas.base, langue: l });
            if (cas.marq) for (const t of cas.marq(l)) expect(html).toContain(t);
            if (cas.att) for (const t of cas.att(l, cas.base)) expect(html).toContain(t);
          });
        }
      } else {
        it("écrit dates et montants en français", () => {
          const { html } = cas.fn(cas.base);
          if (cas.att) for (const t of cas.att("fr", cas.base)) expect(html).toContain(t);
        });
      }

      if (cas.liens) {
        it("pointe vers les bons liens", () => {
          const { html } = cas.fn(cas.base);
          for (const lien of cas.liens!) expect(html).toContain(lien);
        });
      }
    });
  }
});

describe("devise par défaut : l'euro", () => {
  it("rentDueReminderEmail, rentRevisionEmail, overdueReminderEmail et guarantorUnpaidNoticeEmail écrivent en euros sans devise", () => {
    const euros = (n: number) => escapeHtml(formaterMontant(n, "EUR", "fr"));
    const loyer = E.rentDueReminderEmail({ ...baseDe("rentDueReminderEmail"), currency: undefined } as any).html;
    expect(loyer).toContain(euros(MONTANT));
    const revision = E.rentRevisionEmail({ ...baseDe("rentRevisionEmail"), currency: undefined } as any).html;
    expect(revision).toContain(euros(MONTANT));
    const relance = E.overdueReminderEmail({ ...baseDe("overdueReminderEmail"), currency: undefined } as any).html;
    expect(relance).toContain(euros(MONTANT));
    const garant = E.guarantorUnpaidNoticeEmail({ ...baseDe("guarantorUnpaidNoticeEmail"), currency: undefined } as any).html;
    expect(garant).toContain(euros(MONTANT));
    expect(garant).toContain(euros(500000.5));
  });
});

describe("invitations : valeurs par défaut", () => {
  it("teamInvitationEmail nomme l'agence et le gestionnaire quand ils sont connus", () => {
    const { subject, html } = E.teamInvitationEmail({ agencyName: "Agence Test", ownerName: "Awa Diop", inviteUrl: URL_APP });
    expect(subject).toBe(COMPTE.fr.invitationEquipe.sujet("Awa Diop", "Agence Test"));
    expect(html).toContain(COMPTE.fr.invitationEquipe.intro("Awa Diop", "Agence Test"));
  });

  for (const l of TOUTES) {
    it(`teamInvitationEmail remplace un nom absent (null, vide) par le libellé par défaut (${l})`, () => {
      const t = COMPTE[l].invitationEquipe;
      for (const vide of [null, undefined, ""]) {
        const { subject, html } = E.teamInvitationEmail({ agencyName: vide, ownerName: vide, inviteUrl: URL_APP, langue: l });
        expect(subject).toBe(t.sujet(t.gestionnaireParDefaut, t.agenceParDefaut));
        expect(html).toContain(t.intro(escapeHtml(t.gestionnaireParDefaut), escapeHtml(t.agenceParDefaut)));
      }
    });

    it(`ownerInvitationEmail remplace une agence absente par le libellé par défaut (${l})`, () => {
      const t = COMPTE[l].invitationProprietaire;
      for (const vide of [null, undefined, ""]) {
        const { subject, html } = E.ownerInvitationEmail({ ownerName: "Moussa", agencyName: vide, inviteUrl: URL_APP, langue: l });
        expect(subject).toBe(t.sujet(t.agenceParDefaut));
        expect(html).toContain(t.intro(escapeHtml(t.agenceParDefaut)));
      }
      const connue = E.ownerInvitationEmail({ ownerName: "Moussa", agencyName: "Agence Test", inviteUrl: URL_APP, langue: l });
      expect(connue.subject).toBe(t.sujet("Agence Test"));
      expect(connue.html).toContain(t.intro("Agence Test"));
    });
  }

  it("teamInvitationEmail : un nom d'agence ou de gestionnaire seul garde l'autre par défaut", () => {
    const t = COMPTE.fr.invitationEquipe;
    expect(E.teamInvitationEmail({ agencyName: "Agence Test", ownerName: null, inviteUrl: URL_APP }).subject).toBe(t.sujet(t.gestionnaireParDefaut, "Agence Test"));
    expect(E.teamInvitationEmail({ agencyName: null, ownerName: "Awa Diop", inviteUrl: URL_APP }).subject).toBe(t.sujet("Awa Diop", t.agenceParDefaut));
  });

  it("le sujet d'une invitation reste du texte brut (pas de &amp;)", () => {
    const { subject } = E.teamInvitationEmail({ agencyName: "Martin & Fils", ownerName: "A & B", inviteUrl: URL_APP });
    expect(subject).toContain("Martin & Fils");
    expect(subject).not.toContain("&amp;");
  });
});

describe("e-mails de rappel : sujets et corps", () => {
  for (const l of TOUTES) {
    it(`contractEndingReminderEmail (${l}) : sujet et intro portent le bien, le nom, la date et le délai`, () => {
      const p = { tenantName: "Awa <Diop>", propertyTitle: "Villa Rose", endDate: D1, daysLeft: 12, langue: l };
      const { subject, html } = E.contractEndingReminderEmail(p);
      const t = SUITE[l].finDeContrat;
      expect(subject).toBe(t.sujet("Villa Rose", 12));
      expect(html).toContain(t.intro(escapeHtml("Awa <Diop>"), "Villa Rose", d(D1, l), 12));
    });

    it(`insurancePolicyExpiryReminderEmail (${l}) : sujet et intro`, () => {
      const p = { propertyTitle: "Villa Rose", insurerName: "Assureur & Fils", policyNumber: "POL-9", expiryDate: D2, daysLeft: 9, langue: l };
      const { subject, html } = E.insurancePolicyExpiryReminderEmail(p);
      const t = SUITE[l].assurance;
      expect(subject).toBe(t.sujet("Villa Rose", 9));
      expect(html).toContain(t.intro("POL-9", escapeHtml("Assureur & Fils"), "Villa Rose", d(D2, l), 9));
    });

    it(`documentExpiryReminderEmail (${l}) : une ligne par document, échappée, avec son délai`, () => {
      const documents = [
        { title: HOSTILE, target: "<i>Villa</i>", expiryDate: D1, daysLeft: 1 },
        { title: "Diagnostic", target: "Studio", expiryDate: D2, daysLeft: 20 },
      ];
      const { subject, html } = E.documentExpiryReminderEmail({ documents, windowDays: 30, langue: l });
      const t = SUITE[l].documents;
      expect(subject).toBe(t.sujet(2));
      expect(html).toContain(t.intro(2, 30));
      expect(html).toContain(t.titre);
      expect(html).toContain(t.conseil);
      expect(html).toContain(t.ligne(HOSTILE_ECHAPPE, escapeHtml("<i>Villa</i>"), d(D1, l), t.delai(1)));
      expect(html).toContain(t.ligne("Diagnostic", "Studio", d(D2, l), t.delai(20)));
      expect(html).not.toContain("<b>");
      expect(html).not.toContain("<i>");
      expect(html).toContain(COMPTE[l].bonjour);
      expect(html).toContain(COMPTE[l].pied);
    });

    it(`documentExpiryReminderEmail (${l}) : sans document, aucune ligne`, () => {
      const { subject, html } = E.documentExpiryReminderEmail({ documents: [], windowDays: 15, langue: l });
      expect(subject).toBe(SUITE[l].documents.sujet(0));
      expect(html).toContain("<ul");
      expect(html).not.toContain("<li");
    });

    it(`referralRewardEmail (${l}) : sujet et introduction portent les jours offerts`, () => {
      const { subject, html } = E.referralRewardEmail({ days: 45, newEndDate: D2, frontendUrl: URL_APP, langue: l });
      expect(subject).toBe(SUITE[l].parrainage.sujet(45));
      expect(html).toContain(SUITE[l].parrainage.intro(45));
      expect(html).toContain(SUITE[l].parrainage.nouvelleEcheance);
    });

    it(`accessEndEmail (${l}) : chaque cas a son texte, son délai, sa date et le lien d'abonnement`, () => {
      const cas = ["essaiBientot", "essaiTermine", "abonnementBientot", "abonnementTermine"] as const;
      for (const c of cas) {
        const { subject, html } = E.accessEndEmail({ cas: c, endDate: D2, daysLeft: 3, frontendUrl: URL_APP, langue: l });
        const t = SUITE[l].finAcces[c];
        expect(subject).toBe(t.sujet(3));
        expect(html).toContain(t.titre);
        expect(html).toContain(t.intro(d(D2, l), SUITE[l].documents.delai(3)));
        expect(html).toContain(t.suite);
        expect(html).toContain(t.bouton);
        expect(html).toContain(`href="${URL_APP}/subscription"`);
        expect(html).toContain(COMPTE[l].bonjour);
        expect(html).toContain(COMPTE[l].pied);
      }
    });

    it(`accessEndEmail (${l}) : sans langue, texte français`, () => {
      const { subject } = E.accessEndEmail({ cas: "essaiBientot", endDate: D2, daysLeft: 3, frontendUrl: URL_APP });
      expect(subject).toBe(SUITE.fr.finAcces.essaiBientot.sujet(3));
    });
  }
});

describe("issueStatusUpdateEmail", () => {
  const base = { tenantName: "Awa Diop", issueTitle: "Fuite", propertyTitle: "Villa Rose", frontendUrl: URL_APP };
  const STYLES: Record<string, [string, string]> = {
    OPEN: ["#2563eb", "📋"],
    IN_PROGRESS: ["#d97706", "🔧"],
    RESOLVED: ["#059669", "✅"],
    REJECTED: ["#dc2626", "✖️"],
  };

  for (const l of TOUTES) {
    for (const [statut, [couleur, emoji]] of Object.entries(STYLES)) {
      it(`statut ${statut} (${l}) : couleur, pictogramme et libellé traduit`, () => {
        const t = SUITE[l].signalement;
        const { subject, html } = E.issueStatusUpdateEmail({ ...base, status: statut, langue: l });
        expect(subject).toBe(t.sujet(emoji, "Fuite"));
        expect(html).toContain(t.titre(emoji));
        expect(html).toContain(`color:${couleur};`);
        expect(html).toContain(`background:${couleur}1a`);
        expect(html).toContain(`border:1px solid ${couleur}40`);
        expect(html).toContain(escapeHtml(t.statuts[statut]));
        expect(html).toContain(t.intro("Fuite", "Villa Rose"));
        expect(html).toContain(t.bonjour("Awa Diop"));
        expect(html).toContain(t.bouton);
        expect(html).toContain(COMPTE[l].pied);
      });
    }
  }

  it("un statut inconnu s'affiche tel quel, en gris, avec le pictogramme neutre", () => {
    const { subject, html } = E.issueStatusUpdateEmail({ ...base, status: "<ARCHIVE>" });
    expect(subject).toBe(SUITE.fr.signalement.sujet("ℹ️", "Fuite"));
    expect(html).toContain("color:#334155;");
    expect(html).toContain("background:#3341551a");
    expect(html).toContain(escapeHtml("<ARCHIVE>"));
    expect(html).not.toContain("<ARCHIVE>");
  });

  it("le rendez-vous d'intervention n'apparaît que s'il y en a un, écrit dans la langue", () => {
    for (const l of TOUTES) {
      const avec = E.issueStatusUpdateEmail({ ...base, status: "OPEN", scheduledAt: D2, langue: l }).html;
      expect(avec).toContain(SUITE[l].signalement.intervention(dh(D2, l)));
    }
    for (const vide of [null, undefined]) {
      const sans = E.issueStatusUpdateEmail({ ...base, status: "OPEN", scheduledAt: vide }).html;
      expect(sans).not.toContain(SUITE.fr.signalement.intervention(""));
      expect(sans).not.toContain("#eff6ff");
    }
  });

  it("la note du gestionnaire n'apparaît que s'il y en a une, échappée", () => {
    for (const l of TOUTES) {
      const avec = E.issueStatusUpdateEmail({ ...base, status: "OPEN", managerNote: HOSTILE, langue: l }).html;
      expect(avec).toContain(`<strong>${SUITE[l].signalement.note}</strong><br/>${HOSTILE_ECHAPPE}`);
      expect(avec).not.toContain("<b>");
    }
    for (const vide of [null, undefined, ""]) {
      const sans = E.issueStatusUpdateEmail({ ...base, status: "OPEN", managerNote: vide }).html;
      expect(sans).not.toContain(SUITE.fr.signalement.note);
      expect(sans).not.toContain("#f8fafc");
    }
  });

  it("le bouton mène aux incidents du portail", () => {
    expect(E.issueStatusUpdateEmail({ ...base, status: "OPEN" }).html).toContain(`href="${URL_APP}/portail/incidents"`);
  });
});

describe("depositRefundEmail", () => {
  const base = { tenantName: "Awa Diop", propertyTitle: "Villa Rose", deposit: 2000, refundedAmount: 1700, currency: "EUR", frontendUrl: URL_APP };

  it("avec retenues : un tableau, une ligne par retenue, montant précédé d'un tiret", () => {
    const { html } = E.depositRefundEmail({ ...base, deductions: [{ label: HOSTILE, amount: 1234567.5 }, { label: "Peinture", amount: 7654321.25 }] });
    expect(html).toContain("<table");
    expect(html).not.toContain("Aucune retenue");
    expect(html).toContain(`${HOSTILE_ECHAPPE}</td><td style="padding:4px 0; text-align:right; color:#dc2626;">- ${m(1234567.5, "EUR", "fr")}</td>`);
    expect(html).toContain(`Peinture</td><td style="padding:4px 0; text-align:right; color:#dc2626;">- ${m(7654321.25, "EUR", "fr")}</td>`);
    expect(html).not.toContain("<b>");
  });

  it("une seule retenue suffit à ouvrir le tableau", () => {
    const { html } = E.depositRefundEmail({ ...base, deductions: [{ label: "Peinture", amount: 50 }] });
    expect(html).toContain("<table");
    expect(html).not.toContain("Aucune retenue");
  });

  it("sans retenue : restitution intégrale, pas de tableau", () => {
    const { html } = E.depositRefundEmail({ ...base, deductions: [] });
    expect(html).not.toContain("<table");
    expect(html).toContain("Aucune retenue : le dépôt vous est restitué intégralement.");
  });

  it("le sujet, le dépôt initial, le montant restitué et le lien", () => {
    const { subject, html } = E.depositRefundEmail({ ...base, deductions: [] });
    expect(subject).toBe("💰 Restitution de votre dépôt de garantie — Villa Rose");
    expect(html).toContain(`(déposé initialement : ${m(2000, "EUR", "fr")})`);
    expect(html).toContain(`margin-top:4px;">${m(1700, "EUR", "fr")}</div>`);
    expect(html).toContain("Bonjour Awa Diop,");
    expect(html).toContain(`href="${URL_APP}/portail/contrats"`);
  });
});

describe("aperçu des messages : 220 caractères au plus", () => {
  const cas = [
    { nom: "newMessageFromManagerEmail", fn: (content: string, l: Langue) => E.newMessageFromManagerEmail({ tenantName: "A", propertyTitle: "B", content, frontendUrl: URL_APP, langue: l }) },
    { nom: "newMessageForOwnerEmail", fn: (content: string, l: Langue) => E.newMessageForOwnerEmail({ ownerName: "A", content, frontendUrl: URL_APP, langue: l }) },
  ];
  for (const c of cas) {
    for (const l of TOUTES) {
      it(`${c.nom} (${l}) : un message de 220 caractères est repris en entier`, () => {
        const [ouvrant, fermant] = SUITE[l].guillemets;
        const { html } = c.fn("x".repeat(220), l);
        expect(html).toContain(`${ouvrant}${"x".repeat(220)}${fermant}`);
        expect(html).not.toContain("…");
      });

      it(`${c.nom} (${l}) : un message de 221 caractères est coupé à 220 puis « … »`, () => {
        const [ouvrant, fermant] = SUITE[l].guillemets;
        const { html } = c.fn(`${"x".repeat(220)}Z`, l);
        expect(html).toContain(`${ouvrant}${"x".repeat(220)}…${fermant}`);
        expect(html).not.toContain("Z");
      });
    }
  }
});

describe("adminMessageEmail", () => {
  it("les retours à la ligne (\\n et \\r\\n) deviennent <br/>, tous, sans retour chariot résiduel", () => {
    const { html } = E.adminMessageEmail({ subject: "Sujet", message: "a\r\nb\nc\r\nd" });
    expect(html).toContain("a<br/>b<br/>c<br/>d");
    expect(html).not.toContain("\r");
  });

  it("le sujet reste brut, sa copie dans le corps est échappée", () => {
    const { subject, html } = E.adminMessageEmail({ subject: HOSTILE, message: "x" });
    expect(subject).toBe(HOSTILE);
    expect(html).toContain(`<h2 style="color:#0f172a;">${HOSTILE_ECHAPPE}</h2>`);
  });

  const TEXTES: Record<Langue, [string, string]> = {
    fr: ["L'équipe ImmoPlatform Pro", "Vous pouvez répondre directement à cet e-mail."],
    en: ["The ImmoPlatform Pro team", "You can reply directly to this email."],
    es: ["El equipo de ImmoPlatform Pro", "Puede responder directamente a este correo."],
    pt: ["A equipa ImmoPlatform Pro", "Pode responder diretamente a este e-mail."],
  };
  for (const l of TOUTES) {
    it(`signature et invitation à répondre en « ${l} »`, () => {
      const { html } = E.adminMessageEmail({ subject: "S", message: "M", langue: l });
      expect(html).toContain(TEXTES[l][0]);
      expect(html).toContain(TEXTES[l][1]);
    });
  }
  it("sans langue : signature française", () => {
    expect(E.adminMessageEmail({ subject: "S", message: "M" }).html).toContain(TEXTES.fr[0]);
  });
});

describe("maintenanceAnnouncementEmail : le message de l'équipe", () => {
  const base = { debut: D1, fin: D2 };

  it("un message est nettoyé de ses espaces autour et ses retours à la ligne deviennent <br />", () => {
    const { html } = E.maintenanceAnnouncementEmail({ ...base, message: "  ligne 1\nligne 2\nligne 3  \n" });
    expect(html).toContain("<br />ligne 1<br />ligne 2<br />ligne 3</p>");
  });

  it("un message vide, d'espaces seuls ou absent n'ajoute pas le bloc", () => {
    for (const vide of ["", "   \n  ", null, undefined]) {
      const { html } = E.maintenanceAnnouncementEmail({ ...base, message: vide });
      expect(html).not.toContain(SUITE.fr.maintenance.messageEquipe);
    }
  });

  it("le sujet donne le début en UTC dans la langue", () => {
    for (const l of TOUTES) {
      expect(E.maintenanceAnnouncementEmail({ ...base, langue: l }).subject).toBe(SUITE[l].maintenance.sujet(formaterDateHeure(D1, l)));
    }
  });
});

describe("rentRevisionEmail : motif et note facultatifs", () => {
  const base = { tenantName: "Awa", propertyTitle: "Villa", previousRent: 1000, newRent: 1100, currency: "EUR", effectiveDate: D2 };

  it("sans motif ni note, rien n'est ajouté", () => {
    for (const vide of [null, undefined, ""]) {
      const { html } = E.rentRevisionEmail({ ...base, motif: vide, note: vide });
      expect(html).not.toContain(SUITE.fr.revision.base);
    }
  });

  it("le motif apparaît précédé de son intitulé, la note seule", () => {
    const { html } = E.rentRevisionEmail({ ...base, motif: "indexation IRL", note: "Merci" });
    expect(html).toContain(`<strong>${SUITE.fr.revision.base}</strong> indexation IRL</p>`);
    expect(html).toContain(">Merci</p>");
  });

  it("la date d'effet est celle du jour UTC, quel que soit le fuseau de la machine", () => {
    const tard = new Date("2026-03-31T23:30:00.000Z");
    const { subject } = E.rentRevisionEmail({ ...base, effectiveDate: tard });
    const attendu = formaterDate(tard, "fr", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    expect(attendu).toContain("31");
    expect(subject).toBe(SUITE.fr.revision.sujet(attendu));
  });
});

describe("ownerPayoutEmail : la référence est facultative", () => {
  const base = { ownerName: "Moussa", agencyName: "Agence", amount: 1000, currency: "EUR", periodMonth: 3, periodYear: 2026, paidAt: D2, methodLabel: "virement" };
  it("avec référence, elle est rappelée dans la langue", () => {
    for (const l of TOUTES) {
      expect(E.ownerPayoutEmail({ ...base, reference: "REF-9", langue: l }).html).toContain(SUITE[l].reversement.reference("REF-9"));
    }
  });
  it("sans référence (null, absente, vide), rien", () => {
    for (const vide of [null, undefined, ""]) {
      const { html } = E.ownerPayoutEmail({ ...base, reference: vide });
      expect(html).not.toContain(SUITE.fr.reversement.reference(""));
      expect(html).not.toContain("<br><span style=\"font-size: 12px; color: #64748b;\">");
    }
  });
  it("le sujet nomme la période dans la langue", () => {
    for (const l of TOUTES) {
      expect(E.ownerPayoutEmail({ ...base, langue: l }).subject).toBe(SUITE[l].reversement.sujet(`${nomDuMois(3, l)} 2026`));
    }
  });
});

describe("overdueReminderEmail : le ton monte avec le niveau", () => {
  const base = { tenantName: "Awa", propertyTitle: "Villa", amount: 1000, currency: "EUR", periodMonth: 3, periodYear: 2026, dueDate: D1, daysLate: 6, agencyName: "Agence" };
  for (const l of TOUTES) {
    for (const niveau of [1, 2, 3] as const) {
      it(`niveau ${niveau} (${l}) : titre, corps, fond et sujet`, () => {
        const t = LOC[l].relance;
        const periode = `${nomDuMois(3, l)} 2026`;
        const { subject, html } = E.overdueReminderEmail({ ...base, niveau, langue: l });
        expect(subject).toBe(`${t.titres[niveau]} — ${periode}`);
        expect(html).toContain(t.corps[niveau](escapeHtml(periode)));
        expect(html).toContain(t.echeance(d(D1, l), 6));
        expect(html).toContain(`background: ${niveau === 3 ? "#7f1d1d" : "#0f172a"};`);
        if (niveau !== 3) expect(html).not.toContain("#7f1d1d");
      });
    }
  }
});

describe("garants : plafond de l'engagement", () => {
  const baseImpaye = { guarantorName: "Fatou", tenantName: "Awa", propertyTitle: "Villa", amount: 1000, currency: "EUR", periodMonth: 3, periodYear: 2026, agencyName: "Agence" };
  const baseMed = { guarantorName: "Fatou", tenantName: "Awa", propertyTitle: "Villa", totalDue: 1000, currency: "EUR", deadlineDays: 8, agencyName: "Agence", reference: "R" };

  for (const l of TOUTES) {
    it(`guarantorUnpaidNoticeEmail (${l}) : avec plafond, il est rappelé ; sans (null, absent), rien`, () => {
      const t = SUITE[l].garant;
      expect(E.guarantorUnpaidNoticeEmail({ ...baseImpaye, maxAmount: 250000.5, langue: l }).html).toContain(t.plafond(m(250000.5, "EUR", l)));
      expect(E.guarantorUnpaidNoticeEmail({ ...baseImpaye, maxAmount: 0, langue: l }).html).toContain(t.plafond(m(0, "EUR", l)));
      for (const vide of [null, undefined]) {
        const { html } = E.guarantorUnpaidNoticeEmail({ ...baseImpaye, maxAmount: vide, langue: l });
        expect(html).not.toContain(t.plafond(""));
        expect(html).not.toContain("undefined");
        expect(html).not.toContain("NaN");
      }
    });

    it(`guarantorUnpaidNoticeEmail (${l}) : sujet, salutation, corps et contact`, () => {
      const t = SUITE[l].garant;
      const periode = `${nomDuMois(3, l)} 2026`;
      const { subject, html } = E.guarantorUnpaidNoticeEmail({ ...baseImpaye, langue: l });
      expect(subject).toBe(t.sujet("Awa", periode));
      expect(html).toContain(t.bonjour("Fatou"));
      expect(html).toContain(t.corps("Awa", "Villa", escapeHtml(periode), m(1000, "EUR", l)));
      expect(html).toContain(t.contact("Agence"));
    });
  }

  it("guarantorFormalNoticeEmail : plafond rappelé en français quand il existe, absent sinon", () => {
    const t = SUITE.fr.garant;
    expect(E.guarantorFormalNoticeEmail({ ...baseMed, maxAmount: 250000.5 }).html).toContain(t.plafond(m(250000.5, "EUR", "fr")));
    for (const vide of [null, undefined]) {
      const { html } = E.guarantorFormalNoticeEmail({ ...baseMed, maxAmount: vide });
      expect(html).not.toContain(t.plafond(""));
      expect(html).not.toContain("undefined");
    }
  });
});

describe("mises en demeure : pluriel du délai", () => {
  const base = { tenantName: "Awa", propertyTitle: "Villa", totalDue: 1000, currency: "EUR", agencyName: "Agence", reference: "MED-7" };
  it("formalNoticeEmail : 1 jour au singulier, plusieurs au pluriel", () => {
    expect(E.formalNoticeEmail({ ...base, deadlineDays: 1 }).html).toContain("sous 1 jour à compter de la réception");
    expect(E.formalNoticeEmail({ ...base, deadlineDays: 2 }).html).toContain("sous 2 jours à compter de la réception");
    expect(E.formalNoticeEmail({ ...base, deadlineDays: 15 }).html).toContain("sous 15 jours à compter de la réception");
  });

  it("guarantorFormalNoticeEmail : 1 jour au singulier, plusieurs au pluriel", () => {
    const g = { ...base, guarantorName: "Fatou" };
    expect(E.guarantorFormalNoticeEmail({ ...g, deadlineDays: 1 }).html).toContain("à régler sous 1 jour. Le courrier");
    expect(E.guarantorFormalNoticeEmail({ ...g, deadlineDays: 2 }).html).toContain("à régler sous 2 jours. Le courrier");
  });

  it("sujets et références", () => {
    expect(E.formalNoticeEmail({ ...base, deadlineDays: 8 }).subject).toBe("Mise en demeure de payer — Villa (réf. MED-7)");
    expect(E.guarantorFormalNoticeEmail({ ...base, guarantorName: "Fatou", deadlineDays: 8 }).subject).toBe("Copie : mise en demeure de payer adressée à Awa (réf. MED-7)");
  });
});

describe("settlementEmail : le sens du solde", () => {
  const base = { tenantName: "Awa", propertyTitle: "Villa", currency: "EUR", agencyName: "Agence", reference: "STC-7" };

  it("solde positif : somme à restituer", () => {
    const { html } = E.settlementEmail({ ...base, balance: 1234.5 });
    expect(html).toContain("Somme à vous restituer");
    expect(html).toContain("Après déduction de ce qui était dû, une somme vous revient.");
    expect(html).toContain(m(1234.5, "EUR", "fr"));
  });

  it("solde négatif : reste à régler, montant sans signe", () => {
    const { html } = E.settlementEmail({ ...base, balance: -1234.5 });
    expect(html).toContain("Reste à régler");
    expect(html).toContain("Après imputation du dépôt de garantie, il reste une somme à régler à l&#39;agence.".replace("&#39;", "'"));
    expect(html).toContain(m(1234.5, "EUR", "fr"));
    expect(html).not.toContain(escapeHtml(formaterMontant(-1234.5, "EUR", "fr")));
  });

  it("solde nul : compte soldé", () => {
    const { html } = E.settlementEmail({ ...base, balance: 0 });
    expect(html).toContain("Compte soldé");
    expect(html).toContain("Aucune somme n'est due de part ni d'autre.");
    expect(html).not.toContain("Somme à vous restituer");
    expect(html).not.toContain("Reste à régler");
  });

  it("sujet avec référence", () => {
    expect(E.settlementEmail({ ...base, balance: 5 }).subject).toBe("Solde de tout compte — Villa (réf. STC-7)");
  });
});

describe("reçus : agence facultative", () => {
  const base = { tenantName: "Awa", propertyTitle: "Villa", periodMonth: 3, periodYear: 2026, currency: "EUR", paymentAmount: 100, paymentDate: D1, paymentMethod: null, rent: 1000, alreadyPaid: 100, remaining: 900 };

  it("le nom de l'agence précède le pied de page, échappé ; sans agence, rien", () => {
    const avec = E.partialPaymentReceiptEmail({ ...base, agencyName: "Martin & Fils" }).html;
    expect(avec).toContain(`Martin &amp; Fils — ${COMPTE.fr.pied}`);
    for (const vide of [null, undefined, ""]) {
      const sans = E.partialPaymentReceiptEmail({ ...base, agencyName: vide }).html;
      expect(sans).not.toContain(` — ${COMPTE.fr.pied}`);
      expect(sans).toContain(COMPTE.fr.pied);
    }
  });

  it("moyen de paiement non précisé : libellé dans la langue", () => {
    for (const l of TOUTES) {
      const { html } = E.partialPaymentReceiptEmail({ ...base, langue: l });
      expect(html).toContain(LOC[l].recuPartiel.corps(m(100, "EUR", l), escapeHtml(formaterDate(D1, l, {})), escapeHtml((({ fr: "Non précisé", en: "Not specified", es: "No especificado", pt: "Não especificado" }) as any)[l]), nomDuMois(3, l), 2026, "Villa"));
    }
  });

  it("sujets des quittances et reçus", () => {
    for (const l of TOUTES) {
      expect(E.paymentReceiptEmail({ tenantName: "A", propertyTitle: "V", periodMonth: 3, periodYear: 2026, amount: 1, currency: "EUR", langue: l }).subject).toBe(LOC[l].quittance.sujet(nomDuMois(3, l), 2026));
      expect(E.partialPaymentReceiptEmail({ ...base, langue: l }).subject).toBe(LOC[l].recuPartiel.sujet(nomDuMois(3, l), 2026));
    }
  });
});

describe("rentDueReminderEmail et rentDueSoonReminderEmail : sujets", () => {
  it("avis d'échéance : mois, année et date limite dans la langue", () => {
    for (const l of TOUTES) {
      const { subject } = E.rentDueReminderEmail({ ...baseDe("rentDueReminderEmail"), langue: l } as any);
      expect(subject).toBe(LOC[l].avisEcheance.sujet(nomDuMois(3, l), 2026, formaterDate(D1, l)));
    }
  });

  it("rappel avant échéance : mois et jours restants", () => {
    for (const l of TOUTES) {
      const { subject, html } = E.rentDueSoonReminderEmail({ ...baseDe("rentDueSoonReminderEmail"), langue: l } as any);
      expect(subject).toBe(LOC[l].rappelAvantEcheance.sujet(nomDuMois(3, l), 3));
      expect(html).toContain(LOC[l].rappelAvantEcheance.intro(nomDuMois(3, l), 2026, "Villa Rose", d(D1, l), 3));
    }
  });
});
