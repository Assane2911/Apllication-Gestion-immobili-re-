import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { activityLogs, contractGuarantors, listingLeads, listings } from "../db/schema";
import { authHeader, createContract, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";

/**
 * Audit par sabotage de personne.controller.ts (les droits d'une personne sans compte, garant ou prospect : export de ses
 * données et anonymisation).
 * 108 mutations du contrôleur ont été jouées contre personne.test.ts et rolesEquipe.couverture.test.ts : 41 survivaient. Ce
 * fichier les tue toutes.
 *
 * Ce que le fichier existant ne voyait pas : les bornes et le nettoyage des critères (courriel, téléphone), la recherche par UN
 * SEUL critère (sans ramener tout le carnet de l'agence), la combinaison des deux critères, la jointure de l'annonce, la forme
 * exacte du bail rendu, le fichier exporté (entêtes, mise en forme, date, critère normalisé), le journal d'activité et ce que
 * l'anonymisation efface et laisse en place.
 */

const DATE_FIGEE = new Date("2026-06-15T10:30:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DATE_FIGEE);
});
afterEach(() => vi.useRealTimers());

async function agence() {
  const manager = await createManager();
  return { manager, jeton: tokenFor(manager) };
}

async function bailAvecGarant(managerId: string, garant: Partial<typeof contractGuarantors.$inferInsert> = {}) {
  const bien = await createProperty(managerId, { title: "Villa Almadies", address: "12 rue des Almadies, Dakar" });
  const locataire = await createTenant(managerId, { firstName: "Moussa", lastName: "Ba" });
  const contrat = await createContract(bien.id, locataire.id);
  const [g] = await testDb
    .insert(contractGuarantors)
    .values({
      contractId: contrat.id,
      civility: "M",
      firstName: "Awa",
      lastName: "Diop",
      phone: "+221770001122",
      email: "awa.diop@example.com",
      address: "Thiès",
      maxAmount: 600000,
      notes: "Mère du locataire",
      ...garant,
    })
    .returning();
  return { bien, locataire, contrat, garant: g };
}

async function prospect(managerId: string, overrides: Partial<typeof listingLeads.$inferInsert> = {}, titre = "Villa à louer") {
  const [annonce] = await testDb.insert(listings).values({ managerId, title: titre, description: "Belle villa", price: 1, location: "Dakar" }).returning();
  const [lead] = await testDb
    .insert(listingLeads)
    .values({
      listingId: annonce.id,
      managerId,
      prospectName: "Ibrahima Sow",
      prospectEmail: "ibra@example.com",
      prospectPhone: "+221771112233",
      message: "Visite samedi ?",
      notes: "À rappeler",
      ...overrides,
    })
    .returning();
  return { annonce, lead };
}

const exporter = (jeton: string, query: string) => request(app).get(`/api/personnes/export?${query}`).set(authHeader(jeton));
const anonymiser = (jeton: string, corps: Record<string, unknown>) => request(app).post("/api/personnes/anonymiser").set(authHeader(jeton)).send(corps);
const q = (cle: string, valeur: string) => `${cle}=${encodeURIComponent(valeur)}`;

const journal = (managerId: string, action: string) =>
  testDb
    .select()
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, managerId), eq(activityLogs.action, action)))
    .orderBy(asc(activityLogs.createdAt));

/** Un courriel de la longueur demandée (local 64, trois étiquettes, « .com »), valide pour zod. */
function courrielDe(longueur: number) {
  const reste = longueur - (64 + 1 + 60 + 1 + 60 + 1 + 4);
  return `${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(reste)}.com`;
}
/** Un numéro valide de la longueur demandée : des espaces intérieurs que `versE164` retire. */
const telephoneDe = (longueur: number) => `+221${" ".repeat(longueur - 13)}771234567`;

describe("critères de recherche — validation", () => {
  it("exige au moins un critère, avec son code et sa consigne, même quand les deux sont vides", async () => {
    const { jeton } = await agence();

    for (const res of [await exporter(jeton, ""), await exporter(jeton, "email=&phone="), await anonymiser(jeton, {})]) {
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PERSON_CRITERIA_REQUIRED");
      expect(res.body.error).toBe("Indiquez l'adresse email ou le téléphone de la personne.");
    }
  });

  it("un critère vide est ignoré quand l'autre est renseigné", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id);

    const parTelephone = await exporter(jeton, `email=&${q("phone", "+221770001122")}`);
    const parCourriel = await exporter(jeton, `${q("email", "awa.diop@example.com")}&phone=`);

    expect(parTelephone.status).toBe(200);
    expect(parCourriel.status).toBe(200);
  });

  it("refuse un courriel invalide, et un téléphone sans indicatif avec son code traduisible", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id);

    expect((await exporter(jeton, q("email", "pas-un-email"))).status).toBe(400);
    const tel = await exporter(jeton, q("phone", "0612345678"));
    expect(tel.status).toBe(400);
    expect(tel.body.code).toBe("PHONE_INVALID");
    expect(tel.body.error).toContain("indicatif du pays");
    expect((await anonymiser(jeton, { phone: "0612345678" })).body.code).toBe("PHONE_INVALID");
  });

  it("le courriel : 254 caractères au plus, espaces autour retirés", async () => {
    const { manager, jeton } = await agence();
    const long = courrielDe(254);
    expect(long).toHaveLength(254);
    await bailAvecGarant(manager.id, { email: long });

    expect((await exporter(jeton, q("email", long))).status).toBe(200);
    expect((await exporter(jeton, q("email", courrielDe(255)))).status).toBe(400);
    expect((await exporter(jeton, q("email", courrielDe(300)))).status).toBe(400);
    expect((await exporter(jeton, q("email", `   ${long}   `))).status).toBe(200);
  });

  it("le téléphone : 40 caractères au plus, espaces autour retirés avant de compter", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id, { phone: "+221771234567" });

    expect((await exporter(jeton, q("phone", telephoneDe(40)))).status).toBe(200);
    const trop = await exporter(jeton, q("phone", telephoneDe(41)));
    expect(trop.status).toBe(400);
    expect((await exporter(jeton, q("phone", telephoneDe(80)))).status).toBe(400);
    // 30 espaces de chaque côté : 73 caractères bruts, 13 une fois retirés.
    expect((await exporter(jeton, q("phone", `${" ".repeat(30)}+221771234567${" ".repeat(30)}`))).status).toBe(200);
  });
});

describe("recherche — chaque critère cherche ce qu'il dit", () => {
  it("le courriel ne tient pas compte de la casse, côté garant comme côté prospect", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id, { email: "Awa.Diop@Example.COM" });
    await prospect(manager.id, { prospectEmail: "Ibra@Example.COM" });

    const garant = JSON.parse((await exporter(jeton, q("email", "AWA.DIOP@example.com"))).text);
    const lead = JSON.parse((await exporter(jeton, q("email", "ibra@EXAMPLE.com"))).text);

    expect(garant.garants).toHaveLength(1);
    expect(lead.prospects).toHaveLength(1);
  });

  it("un courriel ne ramène que la personne qui le porte, pas tout le carnet de l'agence", async () => {
    const { manager, jeton } = await agence();
    const a = await bailAvecGarant(manager.id, { firstName: "Awa", email: "awa@example.com", phone: "+221770000001" });
    await bailAvecGarant(manager.id, { firstName: "Bintou", email: "bintou@example.com", phone: "+221770000002" });
    const p1 = await prospect(manager.id, { prospectName: "Premier", prospectEmail: "p1@example.com", prospectPhone: "+221771110001" });
    await prospect(manager.id, { prospectName: "Second", prospectEmail: "p2@example.com", prospectPhone: "+221771110002" });

    const garant = JSON.parse((await exporter(jeton, q("email", "awa@example.com"))).text);
    expect(garant.garants.map((g: { id: string }) => g.id)).toEqual([a.garant.id]);
    expect(garant.prospects).toEqual([]);

    const lead = JSON.parse((await exporter(jeton, q("email", "p1@example.com"))).text);
    expect(lead.prospects.map((p: { id: string }) => p.id)).toEqual([p1.lead.id]);
    expect(lead.garants).toEqual([]);
  });

  it("un téléphone ne ramène que la personne qui le porte, pas tout le carnet de l'agence", async () => {
    const { manager, jeton } = await agence();
    const a = await bailAvecGarant(manager.id, { firstName: "Awa", email: "awa@example.com", phone: "+221770000001" });
    await bailAvecGarant(manager.id, { firstName: "Bintou", email: "bintou@example.com", phone: "+221770000002" });
    const p1 = await prospect(manager.id, { prospectName: "Premier", prospectEmail: "p1@example.com", prospectPhone: "+221771110001" });
    await prospect(manager.id, { prospectName: "Second", prospectEmail: "p2@example.com", prospectPhone: "221771110002" });

    const garant = JSON.parse((await exporter(jeton, q("phone", "+221 77 000 00 01"))).text);
    expect(garant.garants.map((g: { id: string }) => g.id)).toEqual([a.garant.id]);
    expect(garant.prospects).toEqual([]);

    const lead = JSON.parse((await exporter(jeton, q("phone", "+221 77 111 00 01"))).text);
    expect(lead.prospects.map((p: { id: string }) => p.id)).toEqual([p1.lead.id]);
    expect(lead.garants).toEqual([]);

    // Le prospect dont le téléphone est saisi SANS le « + » se retrouve aussi, par sa forme normalisée.
    const sansPlus = JSON.parse((await exporter(jeton, q("phone", "+221 77 111 00 02"))).text);
    expect(sansPlus.prospects).toHaveLength(1);
    expect(sansPlus.prospects[0].prospectName).toBe("Second");
  });

  it("deux critères : on retrouve la personne par l'un OU par l'autre", async () => {
    const { manager, jeton } = await agence();
    const a = await bailAvecGarant(manager.id, { firstName: "Awa", email: "awa@example.com", phone: "+221770000001" });
    const b = await bailAvecGarant(manager.id, { firstName: "Bintou", email: "bintou@example.com", phone: "+221770000002" });
    const p1 = await prospect(manager.id, { prospectName: "Premier", prospectEmail: "p1@example.com", prospectPhone: "+221771110001" });
    const p2 = await prospect(manager.id, { prospectName: "Second", prospectEmail: "p2@example.com", prospectPhone: "+221771110002" });

    // Le courriel d'Awa et le téléphone de Bintou ; le courriel du premier prospect et le téléphone du second.
    const res = JSON.parse((await exporter(jeton, `${q("email", "awa@example.com")}&${q("phone", "+221770000002")}`)).text);
    expect(res.garants.map((g: { id: string }) => g.id).sort()).toEqual([a.garant.id, b.garant.id].sort());
    const leads = JSON.parse((await exporter(jeton, `${q("email", "p1@example.com")}&${q("phone", "+221771110002")}`)).text);
    expect(leads.prospects.map((p: { id: string }) => p.id).sort()).toEqual([p1.lead.id, p2.lead.id].sort());
  });

  it("l'annonce du prospect est la sienne, même quand l'agence en a plusieurs", async () => {
    const { manager, jeton } = await agence();
    await prospect(manager.id, { prospectEmail: "p1@example.com", prospectPhone: "+221771110001" }, "Villa Un");
    await prospect(manager.id, { prospectName: "Autre", prospectEmail: "p2@example.com", prospectPhone: "+221771110002" }, "Villa Deux");
    const autre = await createManager();
    await prospect(autre.id, { prospectEmail: "p3@example.com", prospectPhone: "+221771110003" }, "Villa d'ailleurs");

    const res = JSON.parse((await exporter(jeton, q("email", "p1@example.com"))).text);

    expect(res.prospects).toHaveLength(1);
    expect(res.prospects[0].annonce).toEqual({ title: "Villa Un" });
  });

  it("le bail rendu ne porte que son identifiant, ses dates et son bien, jamais le locataire", async () => {
    const { manager, jeton } = await agence();
    const { contrat, bien } = await bailAvecGarant(manager.id);

    const res = JSON.parse((await exporter(jeton, q("email", "awa.diop@example.com"))).text);

    expect(res.garants[0].bail).toEqual({ id: contrat.id, startDate: contrat.startDate.toISOString(), endDate: contrat.endDate.toISOString() });
    expect(res.garants[0].bien).toEqual({ title: bien.title, address: bien.address });
    expect(res.garants[0]).toMatchObject({ firstName: "Awa", contractId: contrat.id });
  });

  it("ne rend rien d'une autre agence, pour le garant comme pour le prospect", async () => {
    const { manager, jeton } = await agence();
    const autre = await createManager();
    await bailAvecGarant(autre.id);
    await prospect(autre.id);
    await bailAvecGarant(manager.id, { email: "moi@example.com", phone: "+221770009999" });

    expect((await exporter(jeton, q("email", "awa.diop@example.com"))).status).toBe(404);
    expect((await exporter(jeton, q("email", "ibra@example.com"))).status).toBe(404);
    expect((await exporter(jeton, q("phone", "+221771112233"))).status).toBe(404);
    expect((await anonymiser(jeton, { email: "awa.diop@example.com" })).status).toBe(404);
  });
});

describe("personne inconnue", () => {
  it("répond 404 avec son code et son message, à l'export comme à l'anonymisation", async () => {
    const { jeton } = await agence();

    for (const res of [await exporter(jeton, q("email", "inconnu@example.com")), await anonymiser(jeton, { email: "inconnu@example.com" })]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Aucune donnée détenue pour cette personne.", code: "PERSON_DATA_NOT_FOUND" });
    }
  });
});

describe("le fichier exporté", () => {
  it("est un JSON mis en forme, daté, avec le critère normalisé, les garants puis les prospects", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id);
    await prospect(manager.id, { prospectEmail: "awa.diop@example.com" });

    const res = await exporter(jeton, `${q("email", "  Awa.Diop@Example.com ")}&${q("phone", "+221 77 000 11 22")}`);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="donnees-personne.json"');
    expect(res.text.startsWith('{\n  "exporteLe": "2026-06-15T10:30:00.000Z",\n  "critere": {')).toBe(true);
    const corps = JSON.parse(res.text);
    expect(corps.critere).toEqual({ email: "awa.diop@example.com", phone: "+221770001122" });
    expect(corps.garants).toHaveLength(1);
    expect(corps.prospects).toHaveLength(1);
    expect(Object.keys(corps)).toEqual(["exporteLe", "critere", "garants", "prospects"]);
  });

  it("journalise l'export sans recopier l'identité de la personne", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id);
    await prospect(manager.id, { prospectEmail: "awa.diop@example.com" });
    await prospect(manager.id, { prospectEmail: "awa.diop@example.com", prospectName: "Autre" });

    await exporter(jeton, q("email", "awa.diop@example.com"));

    const [entree, ...reste] = await journal(manager.id, "personne.export");
    expect(reste).toHaveLength(0);
    expect(entree).toMatchObject({
      entityType: "personne",
      entityId: null,
      entityLabel: "Garant / prospect",
      details: "Export des données d'une personne sans compte : 1 garant(s), 2 demande(s) de prospect.",
    });
    expect(JSON.stringify(entree)).not.toContain("Diop");
  });
});

describe("anonymisation", () => {
  it("efface ce qui identifie le garant et le prospect visés, garde le plafond et le rattachement, et laisse les autres intacts", async () => {
    const { manager, jeton } = await agence();
    const visee = await bailAvecGarant(manager.id, { civility: "M", maxAmount: 600000 });
    const autreGarant = await bailAvecGarant(manager.id, { firstName: "Bintou", email: "bintou@example.com", phone: "+221770000002" });
    const leadVise = await prospect(manager.id, { prospectEmail: "awa.diop@example.com" });
    const autreLead = await prospect(manager.id, { prospectName: "Second", prospectEmail: "p2@example.com", prospectPhone: "+221771110002" });

    const res = await anonymiser(jeton, { email: "AWA.DIOP@example.com" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ garants: 1, prospects: 1 });
    const [garant] = await testDb.select().from(contractGuarantors).where(eq(contractGuarantors.id, visee.garant.id));
    expect(garant).toMatchObject({
      civility: null,
      firstName: "Garant",
      lastName: "anonymisé",
      phone: "",
      email: null,
      address: null,
      notes: null,
      maxAmount: 600000,
      contractId: visee.contrat.id,
    });
    const [lead] = await testDb.select().from(listingLeads).where(eq(listingLeads.id, leadVise.lead.id));
    expect(lead).toMatchObject({
      prospectName: "Prospect anonymisé",
      prospectEmail: `anonyme-${leadVise.lead.id}@supprime.invalid`,
      prospectPhone: "",
      message: null,
      notes: null,
      listingId: leadVise.annonce.id,
    });
    // Les autres personnes de l'agence ne bougent pas.
    const [intactG] = await testDb.select().from(contractGuarantors).where(eq(contractGuarantors.id, autreGarant.garant.id));
    expect(intactG).toMatchObject({ firstName: "Bintou", lastName: "Diop", email: "bintou@example.com", phone: "+221770000002", notes: "Mère du locataire" });
    const [intactL] = await testDb.select().from(listingLeads).where(eq(listingLeads.id, autreLead.lead.id));
    expect(intactL).toMatchObject({ prospectName: "Second", prospectEmail: "p2@example.com", prospectPhone: "+221771110002", message: "Visite samedi ?", notes: "À rappeler" });
  });

  it("journalise l'anonymisation avec les effectifs, sans l'identité", async () => {
    const { manager, jeton } = await agence();
    await bailAvecGarant(manager.id);
    await bailAvecGarant(manager.id);
    await prospect(manager.id, { prospectEmail: "awa.diop@example.com" });

    const res = await anonymiser(jeton, { email: "awa.diop@example.com" });

    expect(res.body).toEqual({ garants: 2, prospects: 1 });
    const [entree, ...reste] = await journal(manager.id, "personne.anonymize");
    expect(reste).toHaveLength(0);
    expect(entree).toMatchObject({
      entityType: "personne",
      entityId: null,
      entityLabel: "Garant / prospect",
      details: "Données d'une personne sans compte anonymisées : 2 garant(s), 1 demande(s) de prospect.",
    });
  });
});
