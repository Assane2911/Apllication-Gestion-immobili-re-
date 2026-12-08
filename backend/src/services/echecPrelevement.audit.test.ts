import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { activityLogs } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { formaterMontant } from "../utils/montant";
import * as emailService from "./email.service";
import { signalerEchecPrelevement } from "./echecPrelevement.service";

/**
 * Audit par sabotage de echecPrelevement.service.ts : 57 variantes du code ont été introduites une à une.
 * Les tests indirects par le webhook Stripe (stripe.*.test.ts) en attrapaient 23. Les 34 autres se répartissent ainsi :
 *
 *  - 32 tuées par ce fichier, qui appelle le service directement : abonnement inconnu (« faux », sans panne signalée), repérage
 *    de l'essai (facture et numéro), déduplication par agence, par action et par facture (et « faux » à la réponse rejouée),
 *    devise du montant, jour sans zéro et date du prochain essai en UTC quel que soit le fuseau du serveur, phrases du
 *    courriel (réessai, dernier essai, fin du renouvellement, carte, titre, corps, bouton, pied), échappement du montant et du
 *    lien, type et libellé du journal, détail du journal, valeur « vrai » quand tout s'est bien passé, panne d'envoi
 *    (message en console, facture, erreur, « faux » rendu, aucune exception).
 *  - 2 équivalentes, non testables : `echec.prochainEssai && …` au lieu de `echec.prochainEssai?.…` (`null` et `undefined` sont
 *    tous deux faux dans le test qui suit) ; l'échappement de la date (le français n'écrit aucun mois avec `&`, `<`, `>`, `"`
 *    ni `'`).
 */
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const PROCHAIN = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const echec = (surcharge: Partial<Parameters<typeof signalerEchecPrelevement>[0]> = {}) => ({
  stripeSubscriptionId: "sub_audit",
  stripeInvoiceId: "in_1",
  tentative: 1,
  prochainEssai: PROCHAIN as Date | null,
  montant: 35000,
  devise: "XOF",
  ...surcharge,
});

function courriel() {
  return vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: false } as never);
}

async function compte() {
  return createManager({ stripeSubscriptionId: "sub_audit" });
}
const journal = (managerId: string) => testDb.select().from(activityLogs).where(eq(activityLogs.managerId, managerId));
const lignes = async (managerId: string) => (await journal(managerId)).filter((l: { action: string }) => l.action === "abonnement.prelevement_echoue");

async function entree(managerId: string, valeurs: { action: string; entityId: string; details: string }) {
  await testDb.insert(activityLogs).values({ managerId, actorLabel: "test", entityType: "subscription", entityLabel: "test", ...valeurs });
}

describe("abonnement inconnu", () => {
  it("ne prévient personne, rend faux, et ne signale aucune panne", async () => {
    const envoi = courriel();
    const erreurs = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await signalerEchecPrelevement(echec({ stripeSubscriptionId: "sub_inconnu" }))).toBe(false);

    expect(envoi).not.toHaveBeenCalled();
    expect(erreurs).not.toHaveBeenCalled();
  });
});

describe("prélèvement raté avec prochain essai", () => {
  it("écrit au gestionnaire et journalise, avec le montant dans sa devise et la date du prochain essai", async () => {
    const manager = await compte();
    const envoi = courriel();
    const montant = formaterMontant(35000, "XOF");

    expect(await signalerEchecPrelevement(echec())).toBe(true);

    const [ligne] = await lignes(manager.id);
    expect(ligne).toMatchObject({
      entityType: "subscription",
      entityId: "in_1",
      entityLabel: "Renouvellement de l'abonnement",
      details: `Prélèvement de ${montant} refusé (in_1 essai 1). Prochain essai automatique le 5 décembre 2026.`,
    });
    expect(envoi).toHaveBeenCalledTimes(1);
    const [destinataire, objet, html] = envoi.mock.calls[0] as [string, string, string];
    expect(destinataire).toBe(manager.email);
    expect(objet).toBe("Le prélèvement de votre abonnement a échoué");
    expect(html).toContain('<h2 style="color:#0f172a;">Le prélèvement de votre abonnement a échoué</h2>');
    expect(html).toContain(`Le renouvellement automatique de votre abonnement (<strong>${montant}</strong>) n'a pas pu être`);
    expect(html).toContain("prélevé sur votre carte.");
    expect(html).toContain("Stripe réessaiera automatiquement le <strong>5 décembre 2026</strong>.");
    expect(html).toContain("Si votre carte est en cause (expirée, plafond, fonds insuffisants), vous pouvez dès maintenant régler autrement depuis la page Abonnement.");
    expect(html).toContain(`href="${env.frontendUrl}/subscription"`);
    expect(html).toContain(">Ouvrir la page Abonnement</a>");
    expect(html).toContain("Votre accès reste actif jusqu'à la fin de la période déjà payée.");
    expect(html).not.toContain("dernier essai");
  });

  it("écrit le jour sans zéro devant, et le jour UTC quel que soit le fuseau du serveur", async () => {
    await compte();
    const fuseauInitial = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      // 23 h 30 UTC le 5 : le 6 à Auckland. Contrôle de l'environnement avant de conclure.
      const instant = new Date(Date.UTC(2026, 11, 5, 23, 30, 0));
      expect(instant.getDate()).toBe(6);
      const envoi = courriel();

      await signalerEchecPrelevement(echec({ prochainEssai: instant }));

      const html = (envoi.mock.calls[0] as [string, string, string])[2];
      expect(html).toContain("<strong>5 décembre 2026</strong>");
    } finally {
      if (fuseauInitial === undefined) delete process.env.TZ;
      else process.env.TZ = fuseauInitial;
    }
  });

  it("le numéro de l'essai et la facture composent le repérage du journal", async () => {
    const manager = await compte();
    courriel();

    await signalerEchecPrelevement(echec({ stripeInvoiceId: "in_ABC", tentative: 3 }));

    const [ligne] = await lignes(manager.id);
    expect(ligne.details).toContain("(in_ABC essai 3)");
    expect(ligne.entityId).toBe("in_ABC");
  });
});

describe("dernier essai", () => {
  it("sans prochain essai, le courriel dit qu'il n'y en aura plus et que le renouvellement s'arrête", async () => {
    const manager = await compte();
    const envoi = courriel();

    await signalerEchecPrelevement(echec({ prochainEssai: null }));

    const html = (envoi.mock.calls[0] as [string, string, string])[2];
    expect(html).toContain("Stripe a fait son dernier essai : <strong>aucun nouvel essai automatique n'aura lieu</strong>");
    expect(html).toContain("et le renouvellement automatique va s'arrêter. Pour garder votre accès, renouvelez votre abonnement depuis la page Abonnement.");
    expect(html).not.toContain("réessaiera");
    const [ligne] = await lignes(manager.id);
    expect(ligne.details).toMatch(/refusé \(in_1 essai 1\)\. Aucun nouvel essai automatique\.$/);
  });
});

describe("un même essai rejoué ne prévient qu'une fois", () => {
  it("rend faux à la relecture, sans second courriel ni second journal ; un autre essai ou une autre facture passent", async () => {
    const manager = await compte();
    const envoi = courriel();

    expect(await signalerEchecPrelevement(echec())).toBe(true);
    expect(await signalerEchecPrelevement(echec())).toBe(false);
    expect(envoi).toHaveBeenCalledTimes(1);
    expect(await lignes(manager.id)).toHaveLength(1);

    expect(await signalerEchecPrelevement(echec({ tentative: 2 }))).toBe(true);
    expect(await signalerEchecPrelevement(echec({ stripeInvoiceId: "in_2" }))).toBe(true);
    expect(envoi).toHaveBeenCalledTimes(3);
  });

  it("la déduplication est propre à l'agence : l'entrée d'une autre agence n'empêche pas d'avertir celle-ci", async () => {
    const autre = await createManager();
    await entree(autre.id, { action: "abonnement.prelevement_echoue", entityId: "in_1", details: "Prélèvement refusé (in_1 essai 1)." });
    await compte();
    const envoi = courriel();

    expect(await signalerEchecPrelevement(echec())).toBe(true);
    expect(envoi).toHaveBeenCalledTimes(1);
  });

  it("la déduplication est propre à l'action : une autre entrée du journal ne compte pas", async () => {
    const manager = await compte();
    await entree(manager.id, { action: "autre.action", entityId: "in_1", details: "Prélèvement refusé (in_1 essai 1)." });
    const envoi = courriel();

    expect(await signalerEchecPrelevement(echec())).toBe(true);
    expect(envoi).toHaveBeenCalledTimes(1);
  });

  it("la déduplication est propre à la facture : une entrée d'une autre facture qui cite le même repérage ne compte pas", async () => {
    const manager = await compte();
    await entree(manager.id, { action: "abonnement.prelevement_echoue", entityId: "in_autre", details: "Prélèvement refusé (in_1 essai 1)." });
    const envoi = courriel();

    expect(await signalerEchecPrelevement(echec())).toBe(true);
    expect(envoi).toHaveBeenCalledTimes(1);
  });
});

describe("textes saisis ou calculés : échappés dans le courriel", () => {
  it("un code de devise inconnu (écrit tel quel) et une adresse du site avec « & » sont échappés", async () => {
    await compte();
    const envoi = courriel();
    const adresseInitiale = env.frontendUrl;
    (env as { frontendUrl: string }).frontendUrl = "https://exemple.test/?a=1&b=2";
    try {
      await signalerEchecPrelevement(echec({ devise: "<b>", montant: 12 }));
    } finally {
      (env as { frontendUrl: string }).frontendUrl = adresseInitiale;
    }

    const html = (envoi.mock.calls[0] as [string, string, string])[2];
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("12 <b>");
    expect(html).toContain('href="https://exemple.test/?a=1&amp;b=2/subscription"');
  });
});

describe("panne d'envoi", () => {
  it("ne lève jamais : rend faux et écrit la panne en console, avec la facture et l'erreur", async () => {
    await compte();
    const erreur = new Error("serveur de courriel injoignable");
    vi.spyOn(emailService, "sendEmail").mockRejectedValue(erreur);
    const erreurs = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(signalerEchecPrelevement(echec())).resolves.toBe(false);

    expect(erreurs).toHaveBeenCalledTimes(1);
    expect(erreurs).toHaveBeenCalledWith("[stripe] Échec du signalement d'un prélèvement raté (in_1):", erreur);
  });
});
