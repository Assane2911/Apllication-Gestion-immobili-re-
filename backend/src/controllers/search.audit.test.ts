import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../app";
import { authHeader, createContract, createInvoice, createManager, createProperty, createTenant, tokenFor } from "../test/authHelpers";

/**
 * Audit par sabotage de search.controller.ts (la recherche globale de la barre du haut : locataires, biens, baux et factures
 * d'une agence, cinq résultats au plus par catégorie).
 * 104 mutations du contrôleur ont été jouées contre search.controller.test.ts, rechercheJokers.test.ts et
 * tableauDeBordRecherche.durcissement.test.ts : 53 survivaient. Ce fichier les tue toutes.
 * (Une 105e, qui ajoutait une catégorie vide en tête de la liste, ne changeait rien par construction : écartée.)
 *
 * Ce que les tests existants ne voyaient pas : l'isolation entre agences pour les biens, les baux et les factures (seuls les
 * locataires étaient testés), les jointures des baux et des factures, la recherche par courriel, par téléphone, par adresse et par
 * nom, le plafond de cinq résultats, le départage des ex æquo (par identifiant), et le contenu exact de chaque ligne rendue
 * (identifiant, titre, sous-titre, lien).
 */

const get = (h: Record<string, string>, q?: string) => request(app).get("/api/search").query(q === undefined ? {} : { q }).set(h);
const idsDe = (res: { body: { results: { id: string; type: string }[] } }, type: string) =>
  res.body.results.filter((r) => r.type === type).map((r) => r.id);

async function agence() {
  const manager = await createManager();
  return { manager, h: authHeader(tokenFor(manager)) };
}

describe("GET /api/search — le texte cherché", () => {
  it("retire les espaces autour du texte et rend le texte nettoyé", async () => {
    const { manager, h } = await agence();
    await createTenant(manager.id, { firstName: "Abel", lastName: "Sow", email: "abel@exemple.test" });

    const res = await get(h, "  abel  ");

    expect(res.status).toBe(200);
    expect(res.body.query).toBe("abel");
    expect(idsDe(res, "tenant")).toHaveLength(1);
  });

  it("ne cherche rien avec un seul caractère, mais rend quand même le texte reçu", async () => {
    const { manager, h } = await agence();
    await createTenant(manager.id, { firstName: "Amadou", lastName: "Diallo", email: "amadou@exemple.test" });

    const res = await get(h, "a");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ query: "a", results: [] });
  });

  it("répond par une liste vide, et un texte vide, quand le paramètre est absent", async () => {
    const { h } = await agence();

    const res = await get(h);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ query: "", results: [] });
  });

  it("cherche dès deux caractères et rend le texte reçu avec les résultats", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Amadou", lastName: "Diallo", email: "amadou@exemple.test" });

    const res = await get(h, "am");

    expect(res.status).toBe(200);
    expect(res.body.query).toBe("am");
    expect(idsDe(res, "tenant")).toEqual([t.id]);
  });
});

describe("GET /api/search — les champs cherchés", () => {
  it("trouve un locataire par son courriel seul", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Abel", lastName: "Sow", email: "zorglub@exemple.test", phone: "0100000001" });
    await createTenant(manager.id, { firstName: "Bintou", lastName: "Fall", email: "autre@exemple.test", phone: "0100000002" });

    expect(idsDe(await get(h, "zorglub"), "tenant")).toEqual([t.id]);
  });

  it("trouve un locataire par son téléphone seul", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Abel", lastName: "Sow", email: "abel@exemple.test", phone: "07712345" });
    await createTenant(manager.id, { firstName: "Bintou", lastName: "Fall", email: "bintou@exemple.test", phone: "0100000002" });

    expect(idsDe(await get(h, "7712345"), "tenant")).toEqual([t.id]);
  });

  it("trouve un bien par son adresse seule", async () => {
    const { manager, h } = await agence();
    const p = await createProperty(manager.id, { title: "Villa Alpha", address: "12 avenue Cheikh Anta Diop" });
    await createProperty(manager.id, { title: "Villa Beta", address: "3 rue Carnot" });

    expect(idsDe(await get(h, "cheikh anta"), "property")).toEqual([p.id]);
  });

  it("trouve le bail et la facture par le NOM du locataire seul", async () => {
    const { manager, h } = await agence();
    const bien = await createProperty(manager.id, { title: "Résidence Soleil", address: "1 rue A" });
    const t = await createTenant(manager.id, { firstName: "Fatou", lastName: "Ndiaye", email: "fatou@exemple.test" });
    const bail = await createContract(bien.id, t.id);
    const facture = await createInvoice(bail.id);

    const res = await get(h, "ndiaye");

    expect(idsDe(res, "contract")).toEqual([bail.id]);
    expect(idsDe(res, "invoice")).toEqual([facture.id]);
  });

  it("trouve le bail et la facture par le PRÉNOM du locataire seul", async () => {
    const { manager, h } = await agence();
    const bien = await createProperty(manager.id, { title: "Résidence Soleil", address: "1 rue A" });
    const t = await createTenant(manager.id, { firstName: "Fatou", lastName: "Ndiaye", email: "fatou@exemple.test" });
    const bail = await createContract(bien.id, t.id);
    const facture = await createInvoice(bail.id);

    const res = await get(h, "fatou");

    expect(idsDe(res, "contract")).toEqual([bail.id]);
    expect(idsDe(res, "invoice")).toEqual([facture.id]);
  });
});

describe("GET /api/search — isolation entre agences", () => {
  it("ne montre ni les biens, ni les baux, ni les factures d'une autre agence", async () => {
    const { manager, h } = await agence();
    const autre = await createManager();
    const bienAutre = await createProperty(autre.id, { title: "Isolé Villa", address: "9 rue Isolée" });
    const tAutre = await createTenant(autre.id, { firstName: "Isolé", lastName: "Autre", email: "isole-autre@exemple.test" });
    const bailAutre = await createContract(bienAutre.id, tAutre.id);
    await createInvoice(bailAutre.id);
    const bienPropre = await createProperty(manager.id, { title: "Isolé Propre", address: "2 rue Propre" });

    const res = await get(h, "isolé");

    expect(res.body.results.map((r: { id: string }) => r.id)).toEqual([bienPropre.id]);
  });

  it("n'attribue pas à une agence le bail d'un locataire d'une autre agence qui porte le même nom que son bien", async () => {
    const { manager, h } = await agence();
    const autre = await createManager();
    const bienAutre = await createProperty(autre.id, { title: "Rue Neutre", address: "9 rue B" });
    const tAutre = await createTenant(autre.id, { firstName: "Mamadou", lastName: "Ba", email: "mamadou@exemple.test" });
    const bailAutre = await createContract(bienAutre.id, tAutre.id);
    await createInvoice(bailAutre.id);
    // Rien de ce gestionnaire ne correspond au texte.
    await createProperty(manager.id, { title: "Autre chose", address: "1 rue C" });

    expect((await get(h, "mamadou")).body.results).toEqual([]);
    expect((await get(h, "rue neutre")).body.results).toEqual([]);
  });
});

describe("GET /api/search — chaque ligne est rattachée au bon bien et au bon locataire", () => {
  it("ne rend qu'un bail et qu'une facture par bail, avec leur propre bien et leur propre locataire", async () => {
    const { manager, h } = await agence();
    const p1 = await createProperty(manager.id, { title: "Duplex Rose", address: "1 rue Un" });
    const p2 = await createProperty(manager.id, { title: "Studio Bleu", address: "2 rue Deux" });
    const alpha = await createTenant(manager.id, { firstName: "Alpha", lastName: "Un", email: "alpha@exemple.test" });
    const beta = await createTenant(manager.id, { firstName: "Beta", lastName: "Deux", email: "beta@exemple.test" });
    const c1 = await createContract(p1.id, alpha.id);
    const c2 = await createContract(p2.id, beta.id);
    const i1 = await createInvoice(c1.id, { periodMonth: 3 });
    const i2 = await createInvoice(c2.id, { periodMonth: 4 });

    const res = await get(h, "duplex");

    expect(res.body.results).toEqual([
      { id: p1.id, type: "property", title: "Duplex Rose", subtitle: "1 rue Un", link: "/properties" },
      { id: c1.id, type: "contract", title: "Duplex Rose — Alpha Un", subtitle: "Contrat • ACTIVE", link: "/contracts" },
      { id: i1.id, type: "invoice", title: "Facture 3/2026 — Duplex Rose", subtitle: "Alpha Un • PENDING", link: "/invoices" },
    ]);
    expect(i2.id).not.toBe(i1.id);
  });
});

describe("GET /api/search — plafond de cinq résultats par catégorie", () => {
  it("rend cinq locataires, cinq biens, cinq baux et cinq factures au plus, même avec six correspondances de chaque", async () => {
    const { manager, h } = await agence();
    for (let n = 1; n <= 6; n++) {
      const t = await createTenant(manager.id, { firstName: `Prénom${n}`, lastName: "Limite", email: `limite${n}@exemple.test` });
      const p = await createProperty(manager.id, { title: `Limite ${n}`, address: `${n} rue Limite` });
      const c = await createContract(p.id, t.id, { startDate: new Date(2026, 0, n) });
      await createInvoice(c.id, { periodMonth: n, dueDate: new Date(2026, n - 1, 5) });
    }

    const res = await get(h, "limite");

    expect(idsDe(res, "tenant")).toHaveLength(5);
    expect(idsDe(res, "property")).toHaveLength(5);
    expect(idsDe(res, "contract")).toHaveLength(5);
    expect(idsDe(res, "invoice")).toHaveLength(5);
    expect(res.body.results).toHaveLength(20);
  });
});

describe("GET /api/search — ordre des résultats et départage des ex æquo", () => {
  it("trie les locataires par nom, puis prénom, puis identifiant", async () => {
    const { manager, h } = await agence();
    // Insérés dans le désordre, et les identifiants CONTREDISENT l'ordre alphabétique des prénoms (Zora a le plus petit) : seul le
    // tri par prénom met Abel avant Zora. Deux homonymes (Camille) ne se départagent que par l'identifiant, le plus petit arrivant en second.
    const zora = await createTenant(manager.id, { id: "t-1", firstName: "Zora", lastName: "Albert", email: "zora@exemple.test" });
    const camilleB = await createTenant(manager.id, { id: "t-5", firstName: "Camille", lastName: "Albert", email: "cb@exemple.test" });
    const camilleA = await createTenant(manager.id, { id: "t-4", firstName: "Camille", lastName: "Albert", email: "ca@exemple.test" });
    const abel = await createTenant(manager.id, { id: "t-3", firstName: "Abel", lastName: "Albert", email: "abel@exemple.test" });
    const bertrand = await createTenant(manager.id, { id: "t-2", firstName: "Anne", lastName: "Zimmer", email: "anne@exemple.test" });
    expect([zora.id, camilleB.id, camilleA.id, abel.id, bertrand.id]).toHaveLength(5);

    const res = await get(h, "@exemple.test");

    expect(idsDe(res, "tenant")).toEqual(["t-3", "t-4", "t-5", "t-1", "t-2"]);
  });

  it("trie les biens par titre, puis par identifiant", async () => {
    const { manager, h } = await agence();
    await createProperty(manager.id, { id: "p-b", title: "Zénith", address: "1 rue A" });
    await createProperty(manager.id, { id: "p-a", title: "Zénith", address: "2 rue B" });
    await createProperty(manager.id, { id: "p-c", title: "Zénith Alpha", address: "3 rue C" });

    expect(idsDe(await get(h, "zénith"), "property")).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("trie les baux du plus récent au plus ancien, puis par identifiant décroissant", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Awa", lastName: "Sy", email: "awa@exemple.test" });
    const dates: [string, Date][] = [
      ["c-jan", new Date(2026, 0, 10)],
      ["c-fev-a", new Date(2026, 1, 10)],
      ["c-mai", new Date(2026, 4, 10)],
      ["c-fev-b", new Date(2026, 1, 10)],
      ["c-mars", new Date(2026, 2, 10)],
    ];
    for (const [id, debut] of dates) {
      const p = await createProperty(manager.id, { title: `Ordre ${id}`, address: "1 rue Ordre" });
      await createContract(p.id, t.id, { id, startDate: debut });
    }

    expect(idsDe(await get(h, "ordre c-"), "contract")).toEqual(["c-mai", "c-mars", "c-fev-b", "c-fev-a", "c-jan"]);
  });

  it("trie les factures de la plus récente échéance à la plus ancienne, puis par identifiant décroissant", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Awa", lastName: "Sy", email: "awa@exemple.test" });
    const p = await createProperty(manager.id, { title: "Facturier", address: "1 rue F" });
    const bail = await createContract(p.id, t.id);
    const echeances: [string, number, Date][] = [
      ["i-jan", 1, new Date(2026, 0, 5)],
      ["i-mars-a", 2, new Date(2026, 2, 5)],
      ["i-juin", 3, new Date(2026, 5, 5)],
      ["i-mars-b", 4, new Date(2026, 2, 5)],
      ["i-avril", 5, new Date(2026, 3, 5)],
    ];
    for (const [id, mois, echeance] of echeances) {
      await createInvoice(bail.id, { id, periodMonth: mois, dueDate: echeance });
    }

    expect(idsDe(await get(h, "facturier"), "invoice")).toEqual(["i-juin", "i-avril", "i-mars-b", "i-mars-a", "i-jan"]);
  });
});

describe("GET /api/search — contenu exact des quatre catégories, dans l'ordre", () => {
  it("rend, dans l'ordre locataire, bien, bail, facture, les identifiants, titres, sous-titres et liens", async () => {
    const { manager, h } = await agence();
    const t = await createTenant(manager.id, { firstName: "Zébulon", lastName: "Marchand", email: "zebulon@exemple.test" });
    const p = await createProperty(manager.id, { title: "Loft Zébulon", address: "8 quai des Fleurs" });
    const bail = await createContract(p.id, t.id, { status: "ENDED" });
    const facture = await createInvoice(bail.id, { periodMonth: 11, periodYear: 2025, status: "LATE", dueDate: new Date(2025, 10, 5) });

    const res = await get(h, "zébulon");

    expect(res.body).toEqual({
      query: "zébulon",
      results: [
        { id: t.id, type: "tenant", title: "Zébulon Marchand", subtitle: "zebulon@exemple.test", link: "/tenants" },
        { id: p.id, type: "property", title: "Loft Zébulon", subtitle: "8 quai des Fleurs", link: "/properties" },
        { id: bail.id, type: "contract", title: "Loft Zébulon — Zébulon Marchand", subtitle: "Contrat • ENDED", link: "/contracts" },
        { id: facture.id, type: "invoice", title: "Facture 11/2025 — Loft Zébulon", subtitle: "Zébulon Marchand • LATE", link: "/invoices" },
      ],
    });
  });
});
