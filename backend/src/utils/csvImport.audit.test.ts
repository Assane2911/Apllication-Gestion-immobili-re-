import { describe, expect, it } from "vitest";
import { CsvInvalide, lireCsv, lireDate, lireNombre, MAX_LIGNES_IMPORT, normaliserEntete } from "./csvImport";

/**
 * Audit par sabotage de csvImport.ts : 111 variantes introduites une à une. 67 étaient attrapées par csvImport.test.ts et les tests
 * de l'import ; ce fichier tue 35 des 44 survivantes :
 *
 *  - les limites à l'unité près : 1 000 000 de caractères passent, 1 000 001 sont refusés ; 500 lignes passent, 501 sont refusées
 *    (avec le vrai décompte et le conseil de découpage dans le message) ;
 *  - les en-têtes gardent leurs chiffres (« m2 », « surface m2 ») ;
 *  - le séparateur se lit sur la PREMIÈRE ligne seulement, guillemets exclus, y compris quand le fichier n'a que des retours
 *    chariot (anciens tableurs) ; les égalités se tranchent « ; » avant « , » avant tabulation ;
 *  - un retour chariot seul termine une ligne ; les lignes d'espaces sont ignorées ; les cellules sont rognées ; une colonne sans
 *    nom n'est pas lue ; quand un en-tête est en double, la première colonne l'emporte ; un BOM au milieu d'un champ est conservé ;
 *  - les nombres : « + » devant, texte devant le nombre refusé
 *    (« 0x10 », « 1e3 » ne sont pas des nombres), un entier trop grand avec décimales refusé, groupes mêlant « . » et « , »
 *    (« 1.250,500 » vaut 1250,5, « 1.250,500,50 » est refusé), quatre chiffres après un séparateur sont des décimales ;
 *  - les dates : un chiffre pour le mois et le jour au format ISO, rien avant ni après la date, une année de deux chiffres refusée
 *    (Date.UTC lit « 0050 » comme 1950).
 *
 * Neuf variantes restent vivantes et sont ÉQUIVALENTES :
 *  - le BOM de tête non retiré : normaliserEntete efface tout ce qui n'est pas lettre ou chiffre, et `trim()` retire le BOM des
 *    valeurs ; il ne peut donc rien changer ni à l'en-tête ni aux données ;
 *  - `\u00a0` et `\u202f` retirés de la classe des espaces : `\s` les contient déjà en JavaScript (les tests ci-dessous gardent le
 *    comportement, mais aucune variante ne peut le casser) ;
 *  - `([.,]\d{3})*` au lieu de `+` dans la forme d'un nombre : zéro groupe est déjà accepté par la première branche `\d+` ;
 *  - `separateurs.length === 1` retiré, et `>= 1` : on n'arrive à cette branche que sans groupe dans `avant`, donc avec exactement
 *    un séparateur ;
 *  - `if (!annee) return null` retiré : sans année, Date.UTC donne une date invalide, dont l'année (NaN) n'égale jamais `Number(annee)` ;
 *  - la cohérence du mois et celle du jour : chacune est couverte par l'autre. Un jour absent du mois déborde sur le mois suivant
 *    (le mois change, le jour aussi), et un mois hors de 1-12 change d'année.
 */
function erreurDe(f: () => unknown): CsvInvalide {
  try {
    f();
  } catch (err) {
    return err as CsvInvalide;
  }
  throw new Error("aucune erreur levée");
}

describe("limites à l'unité près", () => {
  it("1 000 000 de caractères passent, 1 000 001 sont refusés", () => {
    const pile = "a\n" + "x".repeat(1_000_000 - 2);
    expect(pile).toHaveLength(1_000_000);
    expect(lireCsv(pile).lignes).toHaveLength(1);

    const trop = "a\n" + "x".repeat(1_000_001 - 2);
    expect(erreurDe(() => lireCsv(trop)).code).toBe("CSV_TOO_LARGE");
  });

  it("500 lignes passent ; 501 sont refusées, avec le vrai décompte et le conseil de découpage", () => {
    const lignes = (n: number) => "a\n" + Array.from({ length: n }, (_, i) => `v${i}`).join("\n");

    expect(lireCsv(lignes(MAX_LIGNES_IMPORT)).lignes).toHaveLength(MAX_LIGNES_IMPORT);
    const refus = erreurDe(() => lireCsv(lignes(MAX_LIGNES_IMPORT + 1)));
    expect(refus.message).toBe(
      "Le fichier contient 501 lignes : l'import est limité à 500 lignes à la fois. Découpez-le en plusieurs fichiers."
    );
  });
});

describe("normaliserEntete", () => {
  it("garde les chiffres", () => {
    expect(normaliserEntete("Surface m2")).toBe("surfacem2");
    expect(normaliserEntete("Loyer 2025")).toBe("loyer2025");
  });
});

describe("détection du séparateur", () => {
  it("se lit sur la première ligne seulement", () => {
    expect(lireCsv("a;b\n1,2,3,4,5,6").delimiteur).toBe(";");
  });

  it("une première ligne terminée par un simple retour chariot reste la première ligne", () => {
    const lu = lireCsv("a;b\r1,2,3,4,5,6\r7,8,9");
    expect(lu.delimiteur).toBe(";");
    expect(lu.lignes).toHaveLength(2);
  });

  it("ignore les séparateurs entre guillemets", () => {
    expect(lireCsv('"a,b,c,d";e\n1;2').delimiteur).toBe(";");
    expect(lireCsv('"a;b;c;d",e\n1,2').delimiteur).toBe(",");
  });

  it("tranche les égalités : « ; » avant « , » et avant la tabulation, « , » avant la tabulation", () => {
    expect(lireCsv("a;b,c\n1;2,3").delimiteur).toBe(";");
    expect(lireCsv("a;b\tc\n1;2\t3").delimiteur).toBe(";");
    expect(lireCsv("a,b\tc\n1,2\t3").delimiteur).toBe(",");
  });
});

describe("lecture des lignes et des cellules", () => {
  it("un retour chariot seul termine une ligne (anciens tableurs)", () => {
    const lu = lireCsv("a;b\r1;2\r3;4");
    expect(lu.lignes.map((l) => l.valeurs)).toEqual([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]);
  });

  it("une ligne d'espaces et de séparateurs est ignorée comme une ligne vide", () => {
    const lu = lireCsv("a;b\n  ;  \n1;2");
    expect(lu.lignes).toEqual([{ ligne: 3, valeurs: { a: "1", b: "2" } }]);
  });

  it("rogne les cellules", () => {
    expect(lireCsv("a;b\n  1 ;2  ").lignes[0].valeurs).toEqual({ a: "1", b: "2" });
  });

  it("une colonne sans nom n'est pas lue", () => {
    expect(lireCsv("a;;c\n1;2;3").lignes[0].valeurs).toEqual({ a: "1", c: "3" });
  });

  it("un en-tête en double : la première colonne l'emporte", () => {
    expect(lireCsv("a;a\n1;2").lignes[0].valeurs).toEqual({ a: "1" });
  });

  it("un BOM au milieu d'un champ est conservé", () => {
    expect(lireCsv('a\n"x﻿y"').lignes[0].valeurs.a).toBe("x﻿y");
  });
});

describe("lireNombre", () => {
  it("l'espace insécable et l'espace fine séparent les milliers (comportement gardé, `\\s` les couvre)", () => {
    expect(lireNombre("1 250")).toBe(1250);
    expect(lireNombre("1 250,5")).toBe(1250.5);
  });

  it("accepte un « + » devant le nombre", () => {
    expect(lireNombre("+5")).toBe(5);
    expect(lireNombre("+1 250,50")).toBe(1250.5);
  });

  it("refuse ce que Number() accepterait derrière un préfixe de chiffres", () => {
    for (const brut of ["0x10", "1e3", "0b11", "abc12", "x1,5"]) {
      expect(lireNombre(brut), brut).toBeNull();
    }
  });

  it("un entier très long, même avec des décimales, n'est pas un nombre", () => {
    expect(lireNombre("9".repeat(400) + ",5")).toBeNull();
    expect(lireNombre("9".repeat(400) + ".5")).toBeNull();
  });

  it("des groupes de milliers qui mêlent « . » et « , »", () => {
    expect(lireNombre("1.250,500")).toBe(1250.5);
    expect(lireNombre("1.250,500,50")).toBeNull();
  });

  it("quatre chiffres après un séparateur sont des décimales, pas des milliers", () => {
    expect(lireNombre("12,5000")).toBe(12.5);
    expect(lireNombre("1.250.5000")).toBeNull();
  });
});

describe("lireDate", () => {
  it("au format ISO, un chiffre suffit pour le mois et le jour", () => {
    expect(lireDate("2025-3-1")?.toISOString()).toBe("2025-03-01T00:00:00.000Z");
  });

  it("n'accepte rien avant ni après la date", () => {
    for (const brut of ["le 2025-03-01", "2025-03-01T00:00", "x01/03/2025", "01/03/2025x", "01/03/20255", "12/01/03/2025"]) {
      expect(lireDate(brut), brut).toBeNull();
    }
  });

  it("refuse une année de deux chiffres, que Date.UTC lirait comme 19xx", () => {
    expect(lireDate("01/01/0050")).toBeNull();
    expect(lireDate("0050-01-01")).toBeNull();
  });
});
