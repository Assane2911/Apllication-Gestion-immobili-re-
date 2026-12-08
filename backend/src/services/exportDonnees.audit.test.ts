import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { activityLogs, agencySettings, contractCotenants, contracts, formalNotices, messages, rentRevisions } from "../db/schema";
import {
  createContract,
  createInvoice,
  createManager,
  createOwner,
  createOwnerPortalUser,
  createProperty,
  createTenant,
  createTenantPortalUser,
} from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { construireExportLocataire, construireExportProprietaire, nomFichierExport } from "./exportDonnees.service";

/**
 * Audit par sabotage de exportDonnees.service.ts (droit d'accès et portabilité, RGPD) : 134 variantes du code ont été
 * introduites une à une. Les tests existants (exportDonnees*.test.ts, par les routes) en attrapaient 110. Les 24 autres,
 * toutes tuées par ce fichier (aucune équivalente), portaient sur : la fiche et l'agence lues pour LA bonne personne (et non
 * la première de la table), les jointures baux-biens (aucun produit croisé), les baux où la personne est colocataire (et
 * seulement les siens), leurs factures, leurs révisions de loyer, leurs mises en demeure (référence et factures réclamées), leur
 * journal d'activité, le fil de discussion du titulaire exclu pour un colocataire, le texte d'introduction des deux exports,
 * les indicateurs « pièce d'identité détenue » et « compte de portail » (vrais ET faux), et le nom de fichier d'un export dont
 * le prénom porte une marque diacritique hors de la plage latine courante.
 *
 * Le fichier construit un dossier où tout peut se mélanger : deux agences, trois baux sur trois biens, des colocataires
 * croisés. Une requête qui perd son filtre, ou une jointure qui perd sa condition, y rapporte aussitôt des données d'un autre.
 */
async function monde() {
  // Une première agence, créée avant : toute lecture « du premier compte venu » tombe dessus.
  const voisine = await createManager();
  await testDb.insert(agencySettings).values({ userId: voisine.id, agencyName: "Agence voisine", phone: "+221000000000", address: "Rue voisine" });
  const bienVoisin = await createProperty(voisine.id, { title: "Bien voisin" });
  const titulaireVoisin = await createTenant(voisine.id, { firstName: "Voisin", lastName: "Titulaire" });
  await createContract(bienVoisin.id, titulaireVoisin.id);

  const manager = await createManager();
  await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "Agence Teranga", phone: "+221770000000", address: "Rue Teranga" });
  const p1 = await createProperty(manager.id, { title: "Villa Ngor" });
  const p2 = await createProperty(manager.id, { title: "Studio Plateau" });
  const p3 = await createProperty(manager.id, { title: "Local Almadies" });
  const t1 = await createTenant(manager.id, { firstName: "Awa", lastName: "Sow", email: "awa@example.com" });
  const t2 = await createTenant(manager.id, { firstName: "Binta", lastName: "Kane", email: "binta@example.com" });
  const t3 = await createTenant(manager.id, { firstName: "Cheikh", lastName: "Fall", email: "cheikh@example.com" });
  const t4 = await createTenant(manager.id, { firstName: "Daba", lastName: "Ndiaye", email: "daba@example.com" });
  // C1 : titulaire t1, t2 colocataire. C2 : titulaire t2. C3 : titulaire t4, t3 colocataire (étranger à t2).
  const c1 = await createContract(p1.id, t1.id);
  const c2 = await createContract(p2.id, t2.id);
  const c3 = await createContract(p3.id, t4.id);
  await testDb.insert(contractCotenants).values([
    { contractId: c1.id, tenantId: t2.id },
    { contractId: c3.id, tenantId: t3.id },
  ]);
  return { voisine, manager, p1, p2, p3, t1, t2, t3, t4, c1, c2, c3 };
}

describe("fiche, agence et gestionnaire de LA bonne personne", () => {
  it("un identifiant inconnu rend null, même quand d'autres fiches existent", async () => {
    await monde();

    expect(await construireExportLocataire("inconnu")).toBeNull();
    expect(await construireExportProprietaire("inconnu")).toBeNull();
  });

  it("l'export d'un locataire porte sa fiche et nomme SON agence et SON gestionnaire, pas ceux d'une autre", async () => {
    const { manager, t2 } = await monde();

    const export_ = await construireExportLocataire(t2.id);

    expect(export_?.locataire).toMatchObject({ id: t2.id, firstName: "Binta", lastName: "Kane", email: "binta@example.com" });
    expect(export_?.responsableDuTraitement).toEqual({
      agencyName: "Agence Teranga",
      email: manager.email,
      telephone: "+221770000000",
      adresse: "Rue Teranga",
    });
  });

  it("l'export d'un propriétaire porte sa fiche et nomme SON agence et SON gestionnaire", async () => {
    const { manager } = await monde();
    const proprietaire = await createOwner(manager.id, { firstName: "Moussa", lastName: "Diop" });

    const export_ = await construireExportProprietaire(proprietaire.id);

    expect(export_?.proprietaire).toMatchObject({ id: proprietaire.id, firstName: "Moussa", lastName: "Diop" });
    expect(export_?.responsableDuTraitement).toEqual({
      agencyName: "Agence Teranga",
      email: manager.email,
      telephone: "+221770000000",
      adresse: "Rue Teranga",
    });
  });
});

describe("baux : titulaire et colocataire, sans produit croisé ni bail étranger", () => {
  it("rend exactement les baux de la personne, chacun avec SON bien et sa qualité", async () => {
    const { c1, c2, p1, p2, t2 } = await monde();

    const export_ = await construireExportLocataire(t2.id);

    const contrats = (export_?.contrats ?? []).map((c: { id: string; qualite: string; bien: { id: string; title: string } }) => ({ id: c.id, qualite: c.qualite, bien: c.bien.title }));
    expect(contrats).toHaveLength(2);
    expect(contrats).toEqual(
      expect.arrayContaining([
        { id: c2.id, qualite: "TITULAIRE", bien: "Studio Plateau" },
        { id: c1.id, qualite: "COLOCATAIRE", bien: "Villa Ngor" },
      ])
    );
    expect(p1.id).not.toBe(p2.id);
  });

  it("la signature électronique du titulaire n'est jamais donnée à un colocataire", async () => {
    const { c1, t2 } = await monde();
    await testDb.update(contracts).set({ tenantSignatureUrl: "data:image/png;base64,SIGNATURE" }).where(eq(contracts.id, c1.id));

    const export_ = await construireExportLocataire(t2.id);

    const bail = (export_?.contrats ?? []).find((c: { id: string }) => c.id === c1.id);
    expect(bail?.tenantSignatureUrl).toBeNull();
  });
});

describe("ce qui se rattache aux baux de la personne", () => {
  async function dossier() {
    const m = await monde();
    const factureCotenant = await createInvoice(m.c1.id, { amount: 111 });
    const factureTitulaire = await createInvoice(m.c2.id, { amount: 222 });
    const factureEtrangere = await createInvoice(m.c3.id, { amount: 333 });
    return { ...m, factureCotenant, factureTitulaire, factureEtrangere };
  }

  it("les factures d'un bail où elle est colocataire figurent dans son export, pas celles d'un bail étranger", async () => {
    const { t2, factureCotenant, factureTitulaire, factureEtrangere } = await dossier();

    const export_ = await construireExportLocataire(t2.id);

    const ids = (export_?.factures ?? []).map((f: { id: string }) => f.id).sort();
    expect(ids).toEqual([factureCotenant.id, factureTitulaire.id].sort());
    expect(ids).not.toContain(factureEtrangere.id);
  });

  it("les révisions de loyer d'un bail partagé figurent dans l'export, pas celles d'un bail étranger", async () => {
    const { c1, c3, t2 } = await dossier();
    const base = { previousRent: 100, newRent: 110, effectiveDate: new Date(Date.UTC(2026, 0, 1)), method: "AMOUNT" };
    await testDb.insert(rentRevisions).values([
      { ...base, contractId: c1.id },
      { ...base, contractId: c3.id },
    ]);

    const export_ = await construireExportLocataire(t2.id);

    expect((export_?.revisionsDeLoyer ?? []).map((r: { contractId: string }) => r.contractId)).toEqual([c1.id]);
  });

  it("les mises en demeure d'un bail partagé figurent dans l'export, avec leur référence et les factures réclamées, sans l'instantané brut", async () => {
    const { c1, c3, manager, t2 } = await dossier();
    const reclamees = [{ invoiceId: "inv_1", periodMonth: 3, periodYear: 2026, amount: 111, resteDu: 111 }];
    const base = { managerId: manager.id, totalDue: 111, deadlineDays: 8 };
    await testDb.insert(formalNotices).values([
      { ...base, contractId: c1.id, invoicesSnapshot: JSON.stringify(reclamees) },
      { ...base, contractId: c3.id, invoicesSnapshot: "[]" },
    ]);

    const export_ = await construireExportLocataire(t2.id);

    expect(export_?.misesEnDemeure).toHaveLength(1);
    const [mise] = export_?.misesEnDemeure ?? [];
    expect(mise.contractId).toBe(c1.id);
    expect(mise.reference).toMatch(/^MED-\d{4}-[A-Z0-9]{6}$/);
    expect(mise.facturesReclamees).toEqual(reclamees);
    expect(mise).not.toHaveProperty("invoicesSnapshot");
  });

  it("le journal d'activité reprend sa fiche et ses baux (même partagés), jamais ceux d'une autre personne", async () => {
    const { c1, c3, t1, t2, manager } = await dossier();
    const ligne = (entityType: string, entityId: string, details: string) => ({
      managerId: manager.id,
      actorLabel: "test",
      action: "x.y",
      entityType,
      entityId,
      entityLabel: "libellé",
      details,
    });
    await testDb.insert(activityLogs).values([
      ligne("tenant", t2.id, "fiche de la personne"),
      ligne("tenant", t1.id, "fiche d'une autre"),
      ligne("contract", c1.id, "bail partagé"),
      ligne("contract", c3.id, "bail étranger"),
    ]);

    const export_ = await construireExportLocataire(t2.id);

    const details = (export_?.journalActivite ?? []).map((j: { details: string | null }) => j.details).sort();
    expect(details).toEqual(["bail partagé", "fiche de la personne"]);
  });

  it("le fil de discussion du titulaire d'un bail partagé n'est pas donné au colocataire, mais le sien l'est, et celui de son propre bail aussi", async () => {
    const { c1, c2, t1, t2, manager } = await dossier();
    const message = (contractId: string, tenantId: string | null, content: string) => ({ contractId, tenantId, senderId: manager.id, senderRole: "MANAGER" as const, content });
    await testDb.insert(messages).values([
      message(c1.id, null, "fil du titulaire du bail partagé (sans locataire)"),
      message(c1.id, t1.id, "fil du titulaire du bail partagé (avec locataire)"),
      message(c1.id, t2.id, "son propre fil sur le bail partagé"),
      message(c2.id, null, "fil de son propre bail (sans locataire)"),
      message(c2.id, t2.id, "fil de son propre bail"),
    ]);

    const export_ = await construireExportLocataire(t2.id);

    const contenus = (export_?.messages ?? []).map((m: { content: string }) => m.content).sort();
    expect(contenus).toEqual(["fil de son propre bail", "fil de son propre bail (sans locataire)", "son propre fil sur le bail partagé"].sort());
  });
});

describe("texte d'introduction", () => {
  it("l'export d'un locataire dit ce qu'il contient, au titre des articles 15 et 20 du RGPD", async () => {
    const { t2 } = await monde();

    const export_ = await construireExportLocataire(t2.id);

    expect(export_?.aProposDeCetExport).toBe(
      "Ce document rassemble l'ensemble des données détenues à votre sujet par le service de gestion locative, " +
        "au titre du droit d'accès et du droit à la portabilité (articles 15 et 20 du RGPD). " +
        "Il est au format JSON afin de pouvoir être relu par un autre logiciel."
    );
  });

  it("l'export d'un propriétaire précise en plus que ses comptes-rendus se calculent à la demande et que les locataires n'y figurent pas", async () => {
    const { manager } = await monde();
    const proprietaire = await createOwner(manager.id);

    const export_ = await construireExportProprietaire(proprietaire.id);

    expect(export_?.aProposDeCetExport).toBe(
      "Ce document rassemble l'ensemble des données détenues à votre sujet par le service de gestion locative, " +
        "au titre du droit d'accès et du droit à la portabilité (articles 15 et 20 du RGPD). " +
        "Il est au format JSON afin de pouvoir être relu par un autre logiciel. " +
        "Vos comptes-rendus de gestion ne sont pas conservés sous forme de fichier : ils se calculent à la demande à partir des loyers " +
        "encaissés et se consultent en ligne dans votre espace propriétaire. Les données des locataires de vos biens ne figurent pas ici : " +
        "elles concernent d'autres personnes."
    );
  });
});

describe("indicateurs : pièce d'identité et compte de portail", () => {
  it("un locataire sans pièce ni compte de portail l'affiche (faux), un locataire avec l'affiche aussi (vrai)", async () => {
    const { manager, t2 } = await monde();
    const sans = await construireExportLocataire(t2.id);
    expect(sans?.locataire).toMatchObject({ pieceIdentiteDetenue: false, compteDePortail: false });

    const complet = await createTenant(manager.id, { firstName: "Eva", lastName: "Gomis", idDocument: "documents/piece.pdf" });
    await createTenantPortalUser(complet);
    const avec = await construireExportLocataire(complet.id);
    expect(avec?.locataire).toMatchObject({ pieceIdentiteDetenue: true, compteDePortail: true });
    expect(JSON.stringify(avec)).not.toContain("documents/piece.pdf");
  });

  it("un propriétaire sans compte de portail l'affiche (faux), un propriétaire avec l'affiche aussi (vrai)", async () => {
    const { manager } = await monde();
    const sans = await createOwner(manager.id);
    expect((await construireExportProprietaire(sans.id))?.proprietaire.compteDePortail).toBe(false);

    const avec = await createOwner(manager.id);
    await createOwnerPortalUser(avec);
    expect((await construireExportProprietaire(avec.id))?.proprietaire.compteDePortail).toBe(true);
  });
});

describe("nom du fichier proposé au téléchargement", () => {
  it("retire les accents (cédille, trémas, marques diacritiques rares) et remplace le reste par des tirets", () => {
    const nom = nomFichierExport({ firstName: "Aïssatou", lastName: "N'Diaye Çelik" });

    expect(nom).toMatch(/^donnees-aissatou-n-diaye-celik-\d{4}-\d{2}-\d{2}\.json$/);
  });

  it("une marque combinante au-delà de la plage latine courante (iota souscrit) est elle aussi retirée avant le remplacement", () => {
    // « ᾳ » se décompose en « α » + U+0345. « α » devient un tiret ; la marque, retirée avant, n'en ajoute pas un second.
    expect(nomFichierExport({ firstName: "ᾳ", lastName: "x" })).toMatch(/^donnees---x-/);
    expect(nomFichierExport({ firstName: "ᾳ", lastName: "x" })).not.toMatch(/^donnees----x-/);
  });
});
