import { describe, expect, it } from "vitest";
import { comparerEtatsDesLieux, lireReleve, type ConstatEdl, type EtatPiece, type PieceEdl } from "./comparaisonEdl.service";

/**
 * Audit par sabotage de comparaisonEdl.service.ts (la comparaison d'un état des lieux de sortie avec celui d'entrée : pièces,
 * compteurs, clés, synthèse).
 * 81 mutations du service ont été jouées contre comparaisonEdl.service.test.ts et les trois fichiers de tests du contrôleur des états
 * des lieux (inspection.controller.test.ts, inspection.cas.test.ts, inspection.audit.test.ts) : 28 survivaient. Ce fichier en tue 27 ;
 * la dernière n'a aucun effet observable.
 *
 * Mutation qui n'a AUCUN effet observable (équivalente), donc volontairement non testée :
 *  - le rang de départ des pièces ou des clés homonymes (`?? 0` changé en `?? 1`) : l'entrée et la sortie sont numérotées de la même
 *    façon, la première avec la première, la deuxième avec la deuxième, quel que soit le premier numéro.
 *
 * Ce que les tests existants ne voyaient pas : l'ordre complet des pièces (dégradées, supprimées, ajoutées, améliorées, inchangées),
 * les notes absentes, la valeur de chaque état, les trois compteurs (gaz compris), le relevé d'un seul côté, l'arrondi, le libellé
 * des clés rendues sous un autre orthographe, l'ordre des clés par manque décroissant et les chiffres exacts de la synthèse.
 */

const vide: ConstatEdl = { rooms: [], meters: {}, keys: [] };
const piece = (name: string, condition: EtatPiece, notes?: string): PieceEdl => ({ name, condition, ...(notes === undefined ? {} : { notes }) });

describe("lireReleve — un relevé démesuré n'est pas un nombre exploitable", () => {
  it("renvoie null quand les chiffres dépassent ce qu'un nombre peut porter", () => {
    expect(lireReleve("9".repeat(400))).toBeNull();
    expect(lireReleve("12 345")).toBe(12345);
  });
});

describe("pièces — notes absentes", () => {
  it("rend une note vide, jamais « absente », à l'entrée comme à la sortie, pour une pièce commune, ajoutée ou supprimée", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, rooms: [piece("Salon", "BON"), piece("Cave", "BON")] },
      { ...vide, rooms: [piece("Salon", "MOYEN"), piece("Garage", "BON")] },
    );

    const parNom = Object.fromEntries(r.rooms.map((p) => [p.name, p]));
    expect(parNom.Salon.entry).toEqual({ condition: "BON", notes: "" });
    expect(parNom.Salon.exit).toEqual({ condition: "MOYEN", notes: "" });
    expect(parNom.Cave.entry).toEqual({ condition: "BON", notes: "" });
    expect(parNom.Cave.exit).toBeNull();
    expect(parNom.Garage.entry).toBeNull();
    expect(parNom.Garage.exit).toEqual({ condition: "BON", notes: "" });
  });
});

describe("pièces — chaque passage d'un état à l'autre", () => {
  it("bon, moyen et mauvais se classent dans cet ordre : dégrader ou améliorer d'un cran, ou ne rien changer", () => {
    const entrees: Array<[EtatPiece, EtatPiece]> = [
      ["BON", "MOYEN"],
      ["MOYEN", "MAUVAIS"],
      ["BON", "MAUVAIS"],
      ["MOYEN", "BON"],
      ["MAUVAIS", "MOYEN"],
      ["MAUVAIS", "BON"],
      ["BON", "BON"],
      ["MOYEN", "MOYEN"],
      ["MAUVAIS", "MAUVAIS"],
    ];
    const rooms = entrees.map(([avant, apres], i) => ({ entree: piece(`P${i}`, avant), sortie: piece(`P${i}`, apres) }));

    const r = comparerEtatsDesLieux({ ...vide, rooms: rooms.map((p) => p.entree) }, { ...vide, rooms: rooms.map((p) => p.sortie) });

    const parNom = Object.fromEntries(r.rooms.map((p) => [p.name, p.variation]));
    expect(parNom).toEqual({
      P0: "DEGRADE",
      P1: "DEGRADE",
      P2: "DEGRADE",
      P3: "AMELIORE",
      P4: "AMELIORE",
      P5: "AMELIORE",
      P6: "INCHANGE",
      P7: "INCHANGE",
      P8: "INCHANGE",
    });
  });
});

describe("pièces — l'ordre rendu", () => {
  it("met d'abord ce qui s'est dégradé, puis les pièces supprimées, ajoutées, améliorées, et enfin les inchangées", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, rooms: [piece("A inchangée", "BON"), piece("B dégradée", "BON"), piece("C améliorée", "MOYEN"), piece("D supprimée", "BON")] },
      { ...vide, rooms: [piece("A inchangée", "BON"), piece("B dégradée", "MOYEN"), piece("C améliorée", "BON"), piece("E ajoutée", "BON")] },
    );

    expect(r.rooms.map((p) => `${p.name} : ${p.variation}`)).toEqual([
      "B dégradée : DEGRADE",
      "D supprimée : SUPPRIMEE",
      "E ajoutée : AJOUTEE",
      "C améliorée : AMELIORE",
      "A inchangée : INCHANGE",
    ]);
  });
});

describe("compteurs", () => {
  it("rend les trois types dans l'ordre, nettoie les espaces, saute un compteur vide des deux côtés sans arrêter la suite", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, meters: { electricity: "", water: "  100 ", gas: " 10,5 " } },
      { ...vide, meters: { electricity: "  ", water: " 250 ", gas: "11" } },
    );

    expect(r.meters).toEqual([
      { type: "water", entry: "100", exit: "250", consumption: 150 },
      { type: "gas", entry: "10,5", exit: "11", consumption: 0.5 },
    ]);
  });

  it("garde un compteur relevé d'un seul côté, sans consommation", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, meters: { electricity: "", water: "300", gas: "" } },
      { ...vide, meters: { electricity: "150", water: "", gas: "" } },
    );

    expect(r.meters).toEqual([
      { type: "electricity", entry: "", exit: "150", consumption: null },
      { type: "water", entry: "300", exit: "", consumption: null },
    ]);
  });

  it("arrondit la consommation au millième", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, meters: { electricity: "0,1", water: "10", gas: "7" } },
      { ...vide, meters: { electricity: "0,3", water: "10,125", gas: "7,0004" } },
    );

    // 0,3 − 0,1 donne 0,19999999999999998 : le millième le ramène à 0,2.
    expect(r.meters.map((m) => [m.type, m.consumption])).toEqual([
      ["electricity", 0.2],
      ["water", 0.125],
      ["gas", 0],
    ]);
  });
});

describe("clés", () => {
  it("garde le libellé de l'entrée, compte le manque, ajoute les clés nouvelles et classe par manque décroissant", () => {
    const r = comparerEtatsDesLieux(
      { ...vide, keys: [{ label: "Clé Porte", quantity: 2 }, { label: "Boîte", quantity: 3 }, { label: "Cave", quantity: 1 }] },
      { ...vide, keys: [{ label: "cle porte", quantity: 1 }, { label: "Portail", quantity: 4 }] },
    );

    expect(r.keys).toEqual([
      { label: "Boîte", entry: 3, exit: 0, missing: 3 },
      { label: "Clé Porte", entry: 2, exit: 1, missing: 1 },
      { label: "Cave", entry: 1, exit: 0, missing: 1 },
      { label: "Portail", entry: 0, exit: 4, missing: 0 },
    ]);
  });
});

describe("synthèse", () => {
  it("compte chaque variation à part, et additionne les clés manquantes (pas les lignes)", () => {
    const entree: PieceEdl[] = [];
    const sortie: PieceEdl[] = [];
    // 1 dégradée, 2 améliorées, 3 inchangées, 4 ajoutées, 5 supprimées : des effectifs tous différents.
    entree.push(piece("d1", "BON"));
    sortie.push(piece("d1", "MAUVAIS"));
    for (const n of [1, 2]) {
      entree.push(piece(`a${n}`, "MAUVAIS"));
      sortie.push(piece(`a${n}`, "BON"));
    }
    for (const n of [1, 2, 3]) {
      entree.push(piece(`i${n}`, "MOYEN"));
      sortie.push(piece(`i${n}`, "MOYEN"));
    }
    for (const n of [1, 2, 3, 4]) sortie.push(piece(`n${n}`, "BON"));
    for (const n of [1, 2, 3, 4, 5]) entree.push(piece(`s${n}`, "BON"));

    const r = comparerEtatsDesLieux(
      { ...vide, rooms: entree, keys: [{ label: "K1", quantity: 3 }, { label: "K2", quantity: 2 }] },
      { ...vide, rooms: sortie },
    );

    expect(r.summary).toEqual({ degraded: 1, improved: 2, unchanged: 3, added: 4, removed: 5, missingKeys: 5 });
  });
});
