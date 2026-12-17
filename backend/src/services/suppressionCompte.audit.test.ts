import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agencySettings, contracts, issueReports, leaseNotices, listings, messages, ownerMessages, owners, platformSubscriptions, properties, storedDocuments, suggestions, tenants, users } from "../db/schema";
import { createContract, createInvoice, createManager, createOwner, createOwnerPortalUser, createPlatformSubscription, createProperty, createTeamMember, createTenant, createTenantPortalUser } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import * as storageService from "./storage.service";
import { supprimerCompteGestionnaire } from "./suppressionCompte.service";

/**
 * Audit par sabotage de suppressionCompte.service.ts (suppression définitive d'un compte gestionnaire et de son agence). 75 mutations
 * du service ont été jouées contre admin.suppression.test.ts, comptesPortailOrphelins.test.ts, suppressionCompte.stockage.test.ts et
 * suppressionCompteSuggestions.test.ts : 36 survivaient. Ce fichier en tue 32 ; les 4 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - les trois lectures « comptes portail » élargies à une autre agence, ou sans compte (`comptesPortailDeLAgence`) : un compte encore
 *    rattaché à une fiche d'une autre agence est de toute façon écarté par `comptesPortailOrphelins`, et `if (ligne.userId)` ignore
 *    les fiches sans compte ;
 *  - la taille des lots ramenée à 1 : le découpage en lots ne change pas le résultat.
 */
const MOTIFS = { price: 100000, location: "Dakar", country: "SN", contactPhone: "+221770000000", description: "Belle annonce" };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const supprimer = async (managerId: string) => {
  const [compte] = await testDb.select().from(users).where(eq(users.id, managerId));
  return supprimerCompteGestionnaire(compte);
};
const nettoyageEspion = () => vi.spyOn(storageService, "deleteStorageObjectBestEffort").mockResolvedValue(undefined);
const existe = async (id: string) => (await testDb.select().from(users).where(eq(users.id, id))).length === 1;

/** Une agence qui possède un fichier dans chacune des sources que la suppression doit nettoyer, tous préfixés par `p`. */
async function agenceAvecFichiers(p: string) {
  const manager = await createManager();
  await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: `Agence ${p}`, logoUrl: `${p}/logo.png`, stampOrSignatureUrl: `${p}/tampon.png` });
  const property = await createProperty(manager.id, { imageUrl: `${p}/bien.jpg` });
  const tenant = await createTenant(manager.id, { idDocument: `${p}/identite.pdf` });
  const owner = await createOwner(manager.id);
  const contract = await createContract(property.id, tenant.id, { status: "ACTIVE", scannedContractUrl: `${p}/contrat.pdf` });
  await testDb.insert(listings).values({ managerId: manager.id, title: `Annonce ${p}`, imageUrl: `${p}/annonce.jpg`, additionalPhotos: JSON.stringify([`${p}/annonce-2.jpg`, `${p}/annonce-3.jpg`]), ...MOTIFS });
  await testDb.insert(issueReports).values({
    contractId: contract.id,
    tenantId: tenant.id,
    title: "Fuite",
    description: "Fuite",
    photoUrl: `${p}/incident.jpg`,
    additionalPhotos: JSON.stringify([`${p}/incident-2.jpg`]),
  });
  const conge = { contractId: contract.id, managerId: manager.id, givenBy: "TENANT", deliveryMode: "EMAIL", servedAt: new Date(Date.UTC(2026, 0, 10)), periodValue: 2, periodUnit: "MONTHS", exitDate: new Date(Date.UTC(2026, 2, 10)) };
  await testDb.insert(leaseNotices).values({ ...conge, documentUrl: `${p}/conge.pdf` });
  // Un congé retiré sans scan : rien à nettoyer pour lui.
  await testDb.insert(leaseNotices).values({ ...conge, status: "WITHDRAWN", documentUrl: null });
  await testDb.insert(storedDocuments).values({ managerId: manager.id, title: "Diagnostic", filePath: `${p}/doc.pdf`, fileName: "doc.pdf", mimeType: "application/pdf", sizeBytes: 1 });
  await testDb.insert(messages).values({ contractId: contract.id, senderId: manager.id, senderRole: "MANAGER", content: "Vocal", audioPath: `${p}/vocal.webm` });
  await testDb.insert(messages).values({ contractId: contract.id, senderId: manager.id, senderRole: "MANAGER", content: "Texte seul", audioPath: null });
  await testDb.insert(ownerMessages).values({ ownerId: owner.id, managerId: manager.id, senderId: manager.id, senderRole: "MANAGER", content: "Vocal", audioPath: `${p}/vocal-proprio.webm` });
  await testDb.insert(ownerMessages).values({ ownerId: owner.id, managerId: manager.id, senderId: manager.id, senderRole: "MANAGER", content: "Texte seul", audioPath: null });
  const chemins = ["logo.png", "tampon.png", "bien.jpg", "identite.pdf", "contrat.pdf", "annonce.jpg", "annonce-2.jpg", "annonce-3.jpg", "incident.jpg", "incident-2.jpg", "conge.pdf", "doc.pdf", "vocal.webm", "vocal-proprio.webm"].map((f) => `${p}/${f}`);
  return { manager, property, tenant, owner, contract, chemins };
}

describe("nettoyage du stockage : exactement les fichiers de l'agence supprimée", () => {
  it("supprime chacun des fichiers de l'agence, rien d'autre, et ne tente rien pour une ligne sans fichier", async () => {
    const nettoyage = nettoyageEspion();
    // L'autre agence est créée EN PREMIER : sans filtre sur l'agence, ses réglages (logo, tampon) seraient lus avant ceux de la cible.
    const voisine = await agenceAvecFichiers("voisine");
    const cible = await agenceAvecFichiers("cible");

    await supprimer(cible.manager.id);

    const appels = nettoyage.mock.calls.map((a) => a[0]);
    expect(appels.every((a) => typeof a === "string")).toBe(true);
    expect([...appels].sort()).toEqual([...cible.chemins].sort());
    for (const chemin of voisine.chemins) expect(appels, `fichier d'une autre agence : ${chemin}`).not.toContain(chemin);
    // L'autre agence est intacte.
    expect(await existe(voisine.manager.id)).toBe(true);
  });

  it("une panne du stockage sur un fichier n'empêche ni la suppression ni le nettoyage des autres", async () => {
    const nettoyage = nettoyageEspion();
    nettoyage.mockRejectedValueOnce(new Error("stockage indisponible"));
    const cible = await agenceAvecFichiers("panne");

    await expect(supprimer(cible.manager.id)).resolves.toMatchObject({ biens: 1 });

    expect(nettoyage).toHaveBeenCalledTimes(cible.chemins.length);
    expect(await existe(cible.manager.id)).toBe(false);
  });
});

describe("suppression : volumétrie rendue", () => {
  it("rend le nombre de biens, de locataires, d'annonces et de collaborateurs, chacun à sa place", async () => {
    nettoyageEspion();
    const manager = await createManager();
    for (let i = 0; i < 2; i++) await createProperty(manager.id);
    for (let i = 0; i < 3; i++) await createTenant(manager.id);
    for (let i = 0; i < 4; i++) await testDb.insert(listings).values({ managerId: manager.id, title: `A${i}`, ...MOTIFS });
    await createTeamMember(manager.id);

    expect(await supprimer(manager.id)).toEqual({ biens: 2, locataires: 3, annonces: 4, collaborateurs: 1 });
  });
});

describe("suppression : contrats et documents rangés", () => {
  it("efface les contrats qui relient l'agence à une autre, dans un sens comme dans l'autre", async () => {
    nettoyageEspion();
    const cible = await createManager();
    const voisine = await createManager();
    const bienCible = await createProperty(cible.id);
    const locataireCible = await createTenant(cible.id);
    const bienVoisin = await createProperty(voisine.id);
    const locataireVoisin = await createTenant(voisine.id);
    // Un bien de l'agence avec un locataire d'une autre, et un locataire de l'agence sur le bien d'une autre.
    const bienChezNous = await createContract(bienCible.id, locataireVoisin.id, { status: "ACTIVE" });
    const locataireChezNous = await createContract(bienVoisin.id, locataireCible.id, { status: "ACTIVE" });
    await createInvoice(bienChezNous.id, { periodMonth: 6, periodYear: 2026, amount: 500, dueDate: new Date(2026, 5, 5) });
    await createInvoice(locataireChezNous.id, { periodMonth: 6, periodYear: 2026, amount: 500, dueDate: new Date(2026, 5, 5) });

    await supprimer(cible.id);

    expect(await testDb.select().from(contracts).where(inArray(contracts.id, [bienChezNous.id, locataireChezNous.id]))).toHaveLength(0);
    // L'autre agence garde son bien et son locataire.
    expect(await testDb.select().from(properties).where(eq(properties.id, bienVoisin.id))).toHaveLength(1);
    expect(await testDb.select().from(tenants).where(eq(tenants.id, locataireVoisin.id))).toHaveLength(1);
  });

  it("efface les documents rangés de l'agence, pas ceux des autres", async () => {
    nettoyageEspion();
    const cible = await createManager();
    const voisine = await createManager();
    const doc = (managerId: string, titre: string) => ({ managerId, title: titre, filePath: `documents/${titre}.pdf`, fileName: `${titre}.pdf`, mimeType: "application/pdf", sizeBytes: 1 });
    await testDb.insert(storedDocuments).values([doc(cible.id, "a-supprimer"), doc(cible.id, "a-supprimer-aussi"), doc(voisine.id, "a-garder")]);

    await supprimer(cible.id);

    const restants = await testDb.select().from(storedDocuments);
    expect(restants.map((d: { title: string }) => d.title)).toEqual(["a-garder"]);
  });
});

describe("suppression : paiements d'abonnement (pièces comptables)", () => {
  it("garde les paiements encaissés, anonymisés ; supprime les demandes jamais encaissées ; ne touche pas à une autre agence", async () => {
    nettoyageEspion();
    const cible = await createManager();
    const voisine = await createManager();
    await createPlatformSubscription(cible.id, { status: "PAID", paymentRef: "REF-ENCAISSE", amount: 29 });
    await createPlatformSubscription(cible.id, { status: "PENDING", paymentRef: "REF-EN-ATTENTE" });
    await createPlatformSubscription(cible.id, { status: "REJECTED", paymentRef: "REF-REJETE" });
    await createPlatformSubscription(voisine.id, { status: "PENDING", paymentRef: "REF-VOISIN-ATTENTE" });
    await createPlatformSubscription(voisine.id, { status: "PAID", paymentRef: "REF-VOISIN-ENCAISSE" });

    await supprimer(cible.id);

    const lignes = await testDb.select().from(platformSubscriptions);
    const parRef = new Map(lignes.map((l: { paymentRef: string | null; userId: string | null; amount: number; status: string }) => [l.paymentRef, l]));
    expect([...parRef.keys()].sort()).toEqual(["REF-ENCAISSE", "REF-VOISIN-ATTENTE", "REF-VOISIN-ENCAISSE"]);
    // Le paiement encaissé est conservé mais coupé du compte supprimé.
    expect(parRef.get("REF-ENCAISSE")).toMatchObject({ userId: null, amount: 29, status: "PAID" });
    // L'autre agence garde ses lignes, rattachées à son compte.
    expect(parRef.get("REF-VOISIN-ATTENTE")).toMatchObject({ userId: voisine.id });
    expect(parRef.get("REF-VOISIN-ENCAISSE")).toMatchObject({ userId: voisine.id });
  });
});

describe("suppression : suggestions et comptes portail", () => {
  const suggestion = (authorId: string, libelle: string) => ({ authorId, authorLabel: libelle, message: `Idée de ${libelle}` });
  const libellesRestants = async () => (await testDb.select().from(suggestions)).map((s: { authorLabel: string }) => s.authorLabel).sort();

  it("supprime les suggestions des comptes qui disparaissent, et seulement celles-là", async () => {
    nettoyageEspion();
    const cible = await createManager();
    const voisine = await createManager();
    const collaborateur = await createTeamMember(cible.id);
    const locataire = await createTenant(cible.id);
    const compteLocataire = await createTenantPortalUser(locataire);
    // Un compte portail d'abord rattaché à l'agence supprimée (comme propriétaire), mais aussi à une fiche LOCATAIRE d'une autre
    // agence : il reste. (Une fiche locataire ne peut pas partager son compte avec une autre fiche locataire : `user_id` est unique.)
    const proprietaireCommun = await createOwner(cible.id);
    const compteCommun = await createOwnerPortalUser(proprietaireCommun);
    const ficheVoisine = await createTenant(voisine.id);
    await testDb.update(tenants).set({ userId: compteCommun.id }).where(eq(tenants.id, ficheVoisine.id));
    // Le cas inverse : un compte rattaché à une fiche LOCATAIRE de l'agence et à une fiche PROPRIÉTAIRE d'une autre agence : il reste.
    const locataireMixte = await createTenant(cible.id);
    const compteMixte = await createTenantPortalUser(locataireMixte);
    const proprietaireVoisin = await createOwner(voisine.id);
    await testDb.update(owners).set({ userId: compteMixte.id }).where(eq(owners.id, proprietaireVoisin.id));
    // Un compte d'un autre rôle (le gestionnaire voisin), pointé par une fiche de l'agence : il reste.
    const ficheBizarre = await createTenant(cible.id);
    await testDb.update(tenants).set({ userId: voisine.id }).where(eq(tenants.id, ficheBizarre.id));
    // Un compte portail qu'aucune agence ne rattache : étranger à cette suppression.
    const etranger = await createManager({ role: "TENANT" });

    await testDb.insert(suggestions).values([
      suggestion(cible.id, "gestionnaire-supprime"),
      suggestion(collaborateur.id, "collaborateur-supprime"),
      suggestion(compteLocataire.id, "locataire-orphelin-supprime"),
      suggestion(compteCommun.id, "compte-partage-garde"),
      suggestion(compteMixte.id, "compte-partage-proprietaire-garde"),
      suggestion(voisine.id, "gestionnaire-voisin-garde"),
      suggestion(etranger.id, "compte-etranger-garde"),
    ]);

    await supprimer(cible.id);

    expect(await libellesRestants()).toEqual(["compte-etranger-garde", "compte-partage-garde", "compte-partage-proprietaire-garde", "gestionnaire-voisin-garde"]);
    expect(await existe(compteCommun.id)).toBe(true);
    expect(await existe(compteMixte.id)).toBe(true);
    expect(await existe(voisine.id)).toBe(true);
    expect(await existe(etranger.id)).toBe(true);
    expect(await existe(compteLocataire.id)).toBe(false);
  });

  it("supprime les suggestions d'un grand portefeuille : plus de 1 000 comptes portail, par lots", async () => {
    nettoyageEspion();
    const manager = await createManager();
    const nouveaux = Array.from({ length: 1005 }, (_, i) => ({ email: `lot-sugg-${i}@test.local`, passwordHash: "x", role: "TENANT" as const }));
    const comptes: { id: string }[] = await testDb.insert(users).values(nouveaux).returning({ id: users.id });
    await testDb.insert(tenants).values(comptes.map((c, i) => ({ managerId: manager.id, firstName: "A", lastName: `B${i}`, email: `lot-sugg-${i}@test.local`, phone: "+221770000000", userId: c.id })));
    await testDb.insert(suggestions).values(comptes.map((c, i) => suggestion(c.id, `lot-${i}`)));

    await supprimer(manager.id);

    expect(await testDb.select().from(suggestions)).toHaveLength(0);
  }, 60_000);
});
