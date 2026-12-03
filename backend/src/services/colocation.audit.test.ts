import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agencySettings, contractCotenants, tenants } from "../db/schema";
import { createContract, createManager, createProperty, createTenant } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { bauxDuLocataire, colocatairesActifs, envoyerCopieAuxColocataires, envoyerCopieWhatsappAuxColocataires, estColocataire, nomsDesLocataires } from "./colocation.service";
import * as emailService from "./email.service";
import { oublierAdressesDeReponse } from "./reponseAgence.service";
import * as whatsappService from "./whatsapp.service";

/**
 * Audit par sabotage de colocation.service.ts (qui, au-delà du titulaire, est partie au bail : lecture des colocataires, appartenance,
 * baux d'un locataire, noms pour les documents, copies par courriel et par WhatsApp).
 * 69 mutations du service ont été jouées contre cotenant.test.ts, cotenant.portail.test.ts, messagerieColocation.test.ts,
 * whatsappColocation.test.ts et bail.garantsColocataires.verrou.test.ts : 29 survivaient. Ce fichier en tue 28 ; la dernière n'a aucun
 * effet observable.
 *
 * Mutation qui n'a AUCUN effet observable (équivalente), donc volontairement non testée :
 *  - le `limit(1)` de `estColocataire` : un locataire ne peut être colocataire d'un bail qu'une fois (index unique sur le couple
 *    bail / locataire), la requête ne ramène donc jamais plus d'une ligne.
 *
 * Ces fonctions n'avaient aucun test direct : on les appelle ici telles quelles, l'envoi des courriels et des messages WhatsApp
 * étant simulé pour lire ce qui partirait.
 */

let email: ReturnType<typeof vi.spyOn>;
let whatsapp: ReturnType<typeof vi.spyOn>;
let erreurs: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  oublierAdressesDeReponse();
  email = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
  whatsapp = vi.spyOn(whatsappService, "envoyerMessageWhatsapp").mockResolvedValue({ simulated: false } as never);
  erreurs = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE" });
  const bien = await createProperty(manager.id, { title: "Appartement T3" });
  const titulaire = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow", civility: "MME", email: "awa@exemple.test", phone: "+221770000001" });
  const bail = await createContract(bien.id, titulaire.id);
  return { manager, bien, titulaire, bail };
}

/** Un colocataire de plus sur ce bail, dans l'ordre d'appel. */
async function coloc(managerId: string, contractId: string, surcharges: Partial<typeof tenants.$inferInsert> = {}) {
  const t = await createTenant(managerId, surcharges);
  await testDb.insert(contractCotenants).values({ contractId, tenantId: t.id });
  return t;
}

describe("colocatairesActifs", () => {
  it("ne rend que les colocataires du bail, leurs propres fiches, sans le titulaire ni les fiches anonymisées", async () => {
    const { manager, bien, titulaire, bail } = await agence();
    const binta = await coloc(manager.id, bail.id, { firstName: "Binta", lastName: "Kane" });
    const moussa = await coloc(manager.id, bail.id, { firstName: "Moussa", lastName: "Ba" });
    const efface = await coloc(manager.id, bail.id, { firstName: "Efface", lastName: "Anonyme" });
    await testDb.update(tenants).set({ anonymizedAt: new Date() }).where(eq(tenants.id, efface.id));
    // Un autre bail de la même agence, avec son propre colocataire : il ne doit pas apparaître.
    const autreTitulaire = await createTenant(manager.id, { firstName: "Autre", lastName: "Titulaire" });
    const autreBail = await createContract((await createProperty(manager.id, { title: "Studio B" })).id, autreTitulaire.id);
    const ailleurs = await coloc(manager.id, autreBail.id, { firstName: "Ailleurs", lastName: "Coloc" });

    const lignes = await colocatairesActifs(bail.id);

    expect(lignes.map((l: { id: string }) => l.id).sort()).toEqual([binta.id, moussa.id].sort());
    expect(lignes.find((l: { id: string }) => l.id === binta.id)).toMatchObject({ firstName: "Binta", lastName: "Kane", email: binta.email });
    expect(lignes.some((l: { id: string }) => l.id === titulaire.id || l.id === ailleurs.id || l.id === efface.id)).toBe(false);
    expect(bien.id).toBeTruthy();
    expect(await colocatairesActifs("inconnu")).toEqual([]);
  });
});

describe("estColocataire", () => {
  it("est vrai pour un colocataire de CE bail, faux pour un colocataire d'un autre bail, le titulaire ou un étranger", async () => {
    const { manager, titulaire, bail } = await agence();
    const binta = await coloc(manager.id, bail.id);
    const autreTitulaire = await createTenant(manager.id);
    const autreBail = await createContract((await createProperty(manager.id, { title: "Studio B" })).id, autreTitulaire.id);
    const ailleurs = await coloc(manager.id, autreBail.id);
    const etranger = await createTenant(manager.id);

    expect(await estColocataire(bail.id, binta.id)).toBe(true);
    expect(await estColocataire(autreBail.id, ailleurs.id)).toBe(true);
    // Colocataire d'un autre bail seulement.
    expect(await estColocataire(bail.id, ailleurs.id)).toBe(false);
    expect(await estColocataire(autreBail.id, binta.id)).toBe(false);
    // Le titulaire n'est pas un « colocataire » : sa qualité vient du bail.
    expect(await estColocataire(bail.id, titulaire.id)).toBe(false);
    expect(await estColocataire(bail.id, etranger.id)).toBe(false);
  });
});

describe("bauxDuLocataire", () => {
  it("donne la qualité du locataire sur chacun de ses baux, et rien des baux des autres", async () => {
    const { manager, titulaire, bail } = await agence();
    const colocDuBail = await coloc(manager.id, bail.id);
    const autreBail = await createContract((await createProperty(manager.id, { title: "Studio B" })).id, colocDuBail.id);
    const sansBail = await createTenant(manager.id);

    const dunTitulaire = await bauxDuLocataire(titulaire.id);
    const dunColocataire = await bauxDuLocataire(colocDuBail.id);

    expect([...dunTitulaire.entries()]).toEqual([[bail.id, "TITULAIRE"]]);
    expect(new Map(dunColocataire)).toEqual(new Map([[bail.id, "COLOCATAIRE"], [autreBail.id, "TITULAIRE"]]));
    expect((await bauxDuLocataire(sansBail.id)).size).toBe(0);
  });

  it("la qualité de titulaire l'emporte quand le même locataire est aussi inscrit comme colocataire", async () => {
    const { titulaire, bail } = await agence();
    await testDb.insert(contractCotenants).values({ contractId: bail.id, tenantId: titulaire.id });

    const baux = await bauxDuLocataire(titulaire.id);

    expect(baux.get(bail.id)).toBe("TITULAIRE");
    expect(baux.size).toBe(1);
  });
});

describe("nomsDesLocataires", () => {
  const awa = { civility: "MME", firstName: "Awa", lastName: "Sow" };
  const binta = { civility: "MME", firstName: "Binta", lastName: "Kane" };
  const moussa = { civility: "M", firstName: "Moussa", lastName: "Ba" };

  it("rend un texte vide sans personne, et le nom seul pour une personne", () => {
    expect(nomsDesLocataires([])).toBe("");
    expect(nomsDesLocataires([awa])).toBe("Madame Awa Sow");
    expect(nomsDesLocataires([{ civility: null, firstName: "Awa", lastName: "Sow" }])).toBe("Awa Sow");
  });

  it("relie deux noms par « et », et trois par des virgules puis « et »", () => {
    expect(nomsDesLocataires([awa, binta])).toBe("Madame Awa Sow et Madame Binta Kane");
    expect(nomsDesLocataires([awa, binta, moussa])).toBe("Madame Awa Sow, Madame Binta Kane et Monsieur Moussa Ba");
    expect(nomsDesLocataires([awa, binta, moussa, awa])).toBe("Madame Awa Sow, Madame Binta Kane, Monsieur Moussa Ba et Madame Awa Sow");
  });
});

describe("envoyerCopieAuxColocataires", () => {
  it("envoie à chaque colocataire SA copie, avec l'adresse de réponse de l'agence, et compte les envois réussis", async () => {
    const { manager, bail } = await agence();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence Teranga", email: "contact@agence.test" });
    // Le premier n'a pas de courriel : il est sauté sans arrêter la boucle.
    await coloc(manager.id, bail.id, { firstName: "Sans", lastName: "Courriel", email: "" });
    const binta = await coloc(manager.id, bail.id, { firstName: "Binta", lastName: "Kane", email: "binta@exemple.test" });
    const moussa = await coloc(manager.id, bail.id, { firstName: "Moussa", lastName: "Ba", email: "moussa@exemple.test" });
    const piece = [{ filename: "avis.pdf", content: Buffer.from("pdf") }];
    const construire = vi.fn((c: { firstName: string }) => ({ subject: `Avis pour ${c.firstName}`, html: `<p>${c.firstName}</p>`, attachments: piece }));

    const envoyees = await envoyerCopieAuxColocataires(bail.id, construire);

    expect(envoyees).toBe(2);
    // Aucune copie n'est construite pour celui qui n'a pas de courriel.
    expect(construire).toHaveBeenCalledTimes(2);
    expect(email).toHaveBeenCalledTimes(2);
    const appels = email.mock.calls.map((c: unknown[]) => c).sort((a: unknown[], b: unknown[]) => String(a[0]).localeCompare(String(b[0])));
    expect(appels[0]).toEqual([binta.email, "Avis pour Binta", "<p>Binta</p>", piece, { replyTo: "contact@agence.test" }]);
    expect(appels[1]).toEqual([moussa.email, "Avis pour Moussa", "<p>Moussa</p>", piece, { replyTo: "contact@agence.test" }]);
  });

  it("un échec n'arrête ni la boucle ni l'appelant, n'est pas compté, et est journalisé avec le colocataire et le bail", async () => {
    const { manager, bail } = await agence();
    const binta = await coloc(manager.id, bail.id, { firstName: "Binta", email: "binta@exemple.test" });
    const panne = await coloc(manager.id, bail.id, { firstName: "Panne", email: "panne@exemple.test" });
    const moussa = await coloc(manager.id, bail.id, { firstName: "Moussa", email: "moussa@exemple.test" });
    const impossible = await coloc(manager.id, bail.id, { firstName: "Impossible", email: "impossible@exemple.test" });
    email.mockImplementation(async (to: string) => {
      if (to === "panne@exemple.test") throw new Error("SMTP en panne");
      return { simulated: true } as never;
    });
    const construire = (c: { id: string; firstName: string }) => {
      if (c.id === impossible.id) throw new Error("gabarit cassé");
      return { subject: "S", html: "H" };
    };

    const envoyees = await envoyerCopieAuxColocataires(bail.id, construire as never);

    expect(envoyees).toBe(2);
    const destinataires = email.mock.calls.map((c: unknown[]) => c[0]).sort();
    expect(destinataires).toEqual([binta.email, panne.email, moussa.email].sort());
    expect(erreurs).toHaveBeenCalledTimes(2);
    const messages = erreurs.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(messages.some((m: string) => m.includes(panne.id) && m.includes(bail.id) && m.includes("Copie non envoyée"))).toBe(true);
    expect(messages.some((m: string) => m.includes(impossible.id) && m.includes(bail.id))).toBe(true);
  });

  it("sans adresse de réponse valide, n'en envoie pas ; sans colocataire, renvoie zéro", async () => {
    const { manager, bail } = await agence();
    expect(await envoyerCopieAuxColocataires(bail.id, () => ({ subject: "S", html: "H" }))).toBe(0);
    expect(email).not.toHaveBeenCalled();
    await coloc(manager.id, bail.id, { email: "binta@exemple.test" });

    expect(await envoyerCopieAuxColocataires(bail.id, () => ({ subject: "S", html: "H" }))).toBe(1);

    expect(email.mock.calls[0]).toEqual(["binta@exemple.test", "S", "H", undefined, { replyTo: undefined }]);
  });
});

describe("envoyerCopieWhatsappAuxColocataires", () => {
  const contexte = { managerId: "agence-1", type: "avis_echeance" } as const;
  const construire = (c: { firstName: string }) => ({ templateName: "avis_echeance_loyer", variables: { nom: c.firstName } });

  it("compte les envois, les simulations (ni l'un ni l'autre) et les échecs, saute celui sans numéro, et passe le contexte", async () => {
    const { manager, bail } = await agence();
    await coloc(manager.id, bail.id, { firstName: "SansNumero", phone: "" });
    await coloc(manager.id, bail.id, { firstName: "Reussi", phone: "+221770000010" });
    await coloc(manager.id, bail.id, { firstName: "Simule", phone: "+221770000011" });
    await coloc(manager.id, bail.id, { firstName: "Refuse", phone: "+221770000012" });
    await coloc(manager.id, bail.id, { firstName: "Autre", phone: "+221770000013" });
    whatsapp.mockImplementation(async (phone: string) => {
      if (phone === "+221770000011") return { simulated: true } as never;
      if (phone === "+221770000012") return { simulated: false, error: true, raison: "numero_invalide" } as never;
      return { simulated: false } as never;
    });

    const res = await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construire);

    expect(res).toEqual({ envoyees: 2, echecs: 1, dernierMotif: "numero_invalide" });
    // Quatre appels : celui sans numéro n'en a pas, et le contexte part tel quel.
    expect(whatsapp).toHaveBeenCalledTimes(4);
    const reussi = whatsapp.mock.calls.find((c: unknown[]) => c[0] === "+221770000010");
    expect(reussi).toEqual(["+221770000010", "avis_echeance_loyer", { nom: "Reussi" }, contexte]);
    expect(whatsapp.mock.calls.every((c: unknown[]) => c[3] === contexte)).toBe(true);
  });

  it("le motif d'un échec sans raison est « erreur_api » ; sans échec, il n'y a pas de motif", async () => {
    const { manager, bail } = await agence();
    await coloc(manager.id, bail.id, { firstName: "Unique", phone: "+221770000010" });
    whatsapp.mockResolvedValue({ simulated: false, error: true } as never);

    expect(await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construire)).toEqual({ envoyees: 0, echecs: 1, dernierMotif: "erreur_api" });

    whatsapp.mockResolvedValue({ simulated: false, error: true, raison: "erreur_reseau" } as never);
    expect(await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construire)).toEqual({ envoyees: 0, echecs: 1, dernierMotif: "erreur_reseau" });

    whatsapp.mockResolvedValue({ simulated: false } as never);
    expect(await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construire)).toStrictEqual({ envoyees: 1, echecs: 0, dernierMotif: undefined });
  });

  it("sans colocataire, tout est à zéro ; une exception n'arrête rien et n'est pas comptée", async () => {
    const { manager, bail } = await agence();
    expect(await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construire)).toStrictEqual({ envoyees: 0, echecs: 0, dernierMotif: undefined });

    const panne = await coloc(manager.id, bail.id, { firstName: "Panne", phone: "+221770000010" });
    await coloc(manager.id, bail.id, { firstName: "Reussi", phone: "+221770000011" });
    await coloc(manager.id, bail.id, { firstName: "Impossible", phone: "+221770000012" });
    whatsapp.mockImplementation(async (phone: string) => {
      if (phone === "+221770000010") throw new Error("réseau coupé");
      return { simulated: false } as never;
    });
    const construireCasse = (c: { firstName: string }) => {
      if (c.firstName === "Impossible") throw new Error("gabarit cassé");
      return construire(c);
    };

    const res = await envoyerCopieWhatsappAuxColocataires(bail.id, contexte, construireCasse as never);

    expect(res).toEqual({ envoyees: 1, echecs: 0, dernierMotif: undefined });
    expect(erreurs).toHaveBeenCalledTimes(2);
    expect(erreurs.mock.calls.some((c: unknown[]) => String(c[0]).includes(panne.id) && String(c[0]).includes(bail.id))).toBe(true);
  });
});
