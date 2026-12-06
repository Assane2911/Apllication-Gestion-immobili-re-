import { describe, expect, it } from "vitest";
import { csvEscape, csvMontant, CSV_BOM, fecEscapeText, fecMontant, versLatin1Fec } from "./csv";

/**
 * Audit par sabotage de csv.ts : 66 variantes introduites une à une. 32 étaient attrapées par csv.test.ts et les tests des exports
 * (fiscal, dépenses, export administrateur) ; ce fichier tue 29 des 34 survivantes :
 *
 *  - la neutralisation des formules (CWE-1236) couvre les six caractères déclencheurs, « - », tabulation et retour chariot compris ;
 *  - l'échappement CSV double TOUS les guillemets du texte ;
 *  - le texte FEC remplace chaque tabulation, retour chariot et saut de ligne par un espace, avant la neutralisation (un texte qui
 *    commence par une tabulation ne devient pas une formule neutralisée) ;
 *  - un montant FEC est toujours positif et vaut « 0.00 » quand il n'est pas un nombre ; un montant CSV vaut « 0,00 » dans ce cas ;
 *  - chaque signe typographique de la table (apostrophes, guillemets bas, tirets, puce, espaces fines) a son équivalent ;
 *  - ÿ (le dernier caractère du Latin-1) reste un octet 0xFF, les lettres hors Latin-1 perdent leur accent (ń, ş, ǹ), et une lettre
 *    dont la base n'est pas non plus dans le Latin-1 (ά, dont la base est α) devient « ? » au lieu d'un octet tronqué.
 *
 * Cinq variantes restent vivantes et sont ÉQUIVALENTES :
 *  - `if (equivalent)` au lieu de `!== undefined` : tous les équivalents de la table sont des textes non vides ;
 *  - la plage des accents combinants arrêtée à U+036E : seul un caractère U+036F isolé le distinguerait, et il donne « ? » dans les
 *    deux cas (sa base est vide, ou égale au caractère) ;
 *  - `base !== caractere` retiré : un caractère de base identique et déjà dans le Latin-1 aurait été renvoyé plus haut ;
 *  - `base.length > 0` retiré : une base vide a un point de code `undefined`, dont la comparaison `<= 0xff` est fausse : « ? » aussi ;
 *  - `< 0xff` au lieu de `<= 0xff` sur la base : aucune lettre précomposée n'a ÿ pour base.
 */
describe("csvEscape — neutralisation des formules (CWE-1236)", () => {
  it.each([
    ["=CMD|'/C calc'!A1", "\"'=CMD|'/C calc'!A1\""],
    ["+1+1", "\"'+1+1\""],
    ["-2+3", "\"'-2+3\""],
    ["@SUM(1+1)", "\"'@SUM(1+1)\""],
    ["\tformule", "\"'\tformule\""],
    ["\rformule", "\"'\rformule\""],
  ])("%j reçoit une apostrophe en tête", (brut, attendu) => {
    expect(csvEscape(brut)).toBe(attendu);
  });

  it("ne touche pas un texte qui ne commence pas par un déclencheur", () => {
    expect(csvEscape("Loyer = 500")).toBe('"Loyer = 500"');
    expect(csvEscape(42)).toBe('"42"');
  });

  it("double tous les guillemets du texte, pas seulement le premier", () => {
    expect(csvEscape('Il dit "bonjour" puis "merci"')).toBe('"Il dit ""bonjour"" puis ""merci"""');
  });

  it("le BOM UTF-8 est bien un caractère U+FEFF", () => {
    expect(CSV_BOM).toBe("﻿");
  });
});

describe("fecEscapeText", () => {
  it("remplace chaque tabulation, retour chariot et saut de ligne par un espace", () => {
    expect(fecEscapeText("a\tb\r\nc\nd\re")).toBe("a b  c d e");
  });

  it("remplace avant de neutraliser : un texte qui commence par une tabulation n'est pas une formule", () => {
    expect(fecEscapeText("\tcmd")).toBe(" cmd");
    expect(fecEscapeText("\r=1+1")).toBe(" =1+1");
  });

  it("neutralise toujours un texte qui commence par un déclencheur", () => {
    expect(fecEscapeText("=1+1")).toBe("'=1+1");
  });
});

describe("montants", () => {
  it("un montant FEC est toujours positif", () => {
    expect(fecMontant(-12.5)).toBe("12.50");
    expect(fecMontant(3)).toBe("3.00");
  });

  it("un montant qui n'est pas un nombre vaut zéro, en FEC comme en CSV", () => {
    expect(fecMontant(Number.NaN)).toBe("0.00");
    expect(fecMontant(undefined as unknown as number)).toBe("0.00");
    expect(csvMontant(Number.NaN)).toBe("0,00");
    expect(csvMontant(undefined as unknown as number)).toBe("0,00");
  });

  it("un montant CSV garde deux décimales et une virgule", () => {
    expect(csvMontant(1234.5)).toBe("1234,50");
  });
});

describe("versLatin1Fec", () => {
  const latin1 = (texte: string) => versLatin1Fec(texte).toString("latin1");

  it.each([
    ["‘", "'"],
    ["’", "'"],
    ["‚", "'"],
    ["′", "'"],
    ["“", '"'],
    ["”", '"'],
    ["„", '"'],
    ["–", "-"],
    ["—", "-"],
    ["―", "-"],
    ["−", "-"],
    ["•", "-"],
    ["…", "..."],
    ["Œ", "OE"],
    ["œ", "oe"],
    ["€", "EUR"],
    [" ", " "],
    [" ", " "],
  ])("U+%s a son équivalent", (signe, attendu) => {
    expect(latin1(`a${signe}b`)).toBe(`a${attendu}b`);
  });

  it("ÿ, le dernier caractère du Latin-1, reste un seul octet 0xFF", () => {
    expect(Array.from(versLatin1Fec("ÿ"))).toEqual([0xff]);
    expect(Array.from(versLatin1Fec("þ"))).toEqual([0xfe]);
  });

  it("une lettre accentuée hors Latin-1 perd son accent au lieu de devenir « ? »", () => {
    expect(latin1("Łódź ń ş Ž")).toBe("?ódz n s Z");
    expect(latin1("ǹ")).toBe("n");
  });

  it("une lettre dont la base n'est pas dans le Latin-1 devient « ? », pas un octet tronqué", () => {
    expect(latin1("ά")).toBe("?");
  });
});
