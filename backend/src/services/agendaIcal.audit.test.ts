import { afterEach, describe, expect, it } from "vitest";
import { formaterMontant } from "../utils/montant";
import type { EvenementAgenda } from "./agenda.service";
import { echapperTexte, genererIcs, replier } from "./agendaIcal.service";

/**
 * Audit par sabotage de agendaIcal.service.ts : 99 variantes du code ont été introduites une à une.
 * Les tests existants (agendaIcal.service.test.ts) en attrapaient 56. Les 43 autres se répartissent ainsi :
 *
 *  - 40 tuées par ce fichier : caractères de contrôle remplacés un à un (tabulation, DEL, U+2028, U+2029), rognage,
 *    longueur exacte des lignes repliées (75 octets, puis 74 + l'espace), repli d'une ligne de 76 octets, jour et
 *    année en UTC quel que soit le fuseau du serveur, langue et horodatage par défaut, lignes d'en-tête (produit,
 *    calendrier, description échappée, nom, rafraîchissement, durée de vie), titre sans bien ni locataire,
 *    description de chaque type (retard, loyer, révision, assurance, document, sortie) avec sa condition exacte,
 *    montant à zéro affiché, devise et langue du montant, séparateur, description échappée, identifiant échappé,
 *    catégorie dans la langue du calendrier.
 *  - 3 équivalentes, non testables :
 *      · `octets(ligne) < 75` au lieu de `<= 75` : une ligne de 75 octets traverse la boucle sans être coupée, le résultat
 *        est identique ;
 *      · `X-WR-CALNAME` sans `echapperTexte` : aucun des quatre noms de calendrier ne contient de virgule, de point-virgule
 *        ni de barre oblique inverse ;
 *      · `CATEGORIES` sans `echapperTexte` : même raison pour les intitulés de type.
 */
const MAINTENANT = new Date(Date.UTC(2026, 10, 11, 18, 30, 5));
const BS = String.fromCharCode(92);

const evenement = (surcharge: Partial<EvenementAgenda> = {}): EvenementAgenda => ({
  id: "RENT_DUE:abc",
  type: "RENT_DUE",
  date: new Date(Date.UTC(2026, 10, 20)),
  enRetard: false,
  propertyId: "p1",
  propertyTitle: "Villa Baobab",
  contractId: "c1",
  tenantName: "Awa Sow",
  amount: 300,
  currency: "EUR",
  label: null,
  ...surcharge,
});

const lignesDe = (ics: string) => ics.split("\r\n");
/** Les lignes repliées (CRLF + espace) remises bout à bout, comme un calendrier les relit. */
const depliee = (ics: string) => ics.replace(/\r\n /g, "");
const ligne = (ics: string, prefixe: string) => lignesDe(depliee(ics)).find((l) => l.startsWith(prefixe));
const unique = (surcharge: Partial<EvenementAgenda>, options: Parameters<typeof genererIcs>[1] = { maintenant: MAINTENANT }) =>
  genererIcs([evenement(surcharge)], options);

describe("echapperTexte : chaque caractère de contrôle devient une espace, puis le texte est rogné", () => {
  it.each([
    ["tabulation", "a\tb"],
    ["suppression (DEL)", "a\u007fb"],
    ["séparateur de ligne U+2028", "a b"],
    ["séparateur de paragraphe U+2029", "a b"],
    ["saut de ligne", "a\nb"],
    ["retour chariot", "a\rb"],
  ])("%s", (_nom, texte) => {
    expect(echapperTexte(texte)).toBe("a b");
  });

  it("rogne les espaces de début et de fin, y compris ceux nés d'un caractère de contrôle", () => {
    expect(echapperTexte("  nom  ")).toBe("nom");
    expect(echapperTexte("nom\n")).toBe("nom");
    expect(echapperTexte("\tnom")).toBe("nom");
  });
});

describe("replier : longueur exacte des morceaux", () => {
  it("coupe une ligne de 76 octets (75 est le maximum)", () => {
    const replie = replier("X".repeat(76));
    expect(replie).toBe(`${"X".repeat(75)}\r\n X`);
  });

  it("remplit chaque morceau au maximum : 75 octets, puis 74 octets précédés de l'espace", () => {
    const morceaux = replier("X".repeat(200)).split("\r\n");

    // 75 + 74 + 51 = 200 caractères ; chaque suite est précédée d'une espace.
    expect(morceaux.map((m) => Buffer.byteLength(m, "utf8"))).toEqual([75, 75, 1 + 51]);
    expect(morceaux[0]).toBe("X".repeat(75));
    expect(morceaux[1]).toBe(` ${"X".repeat(74)}`);
    expect(morceaux[2]).toBe(` ${"X".repeat(51)}`);
  });

  it("une ligne de 75 octets reste intacte", () => {
    expect(replier("X".repeat(75))).toBe("X".repeat(75));
  });
});

describe("jours en UTC, quel que soit le fuseau du serveur", () => {
  const fuseauInitial = process.env.TZ;
  afterEach(() => {
    if (fuseauInitial === undefined) delete process.env.TZ;
    else process.env.TZ = fuseauInitial;
  });

  it("le 1er janvier à minuit UTC reste le 1er janvier, même sur un serveur à l'ouest de Greenwich", () => {
    process.env.TZ = "America/Los_Angeles";
    // Contrôle de l'environnement : ce fuseau décale bien le jour et l'année locaux.
    expect(new Date(Date.UTC(2027, 0, 1)).getFullYear()).toBe(2026);

    const ics = unique({ date: new Date(Date.UTC(2027, 0, 1)) }, { maintenant: new Date(Date.UTC(2027, 0, 1, 3, 4, 5)) });

    expect(ics).toContain("DTSTART;VALUE=DATE:20270101");
    expect(ics).toContain("DTEND;VALUE=DATE:20270102");
    expect(ics).toContain("DTSTAMP:20270101T030405Z");
  });
});

describe("valeurs par défaut", () => {
  it("sans options : calendrier en français, horodaté à l'instant présent", () => {
    const avant = Date.now();
    const ics = genererIcs([evenement()]);
    const stamp = ligne(ics, "DTSTAMP:")!.slice("DTSTAMP:".length);
    const instant = Date.UTC(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      Number(stamp.slice(9, 11)),
      Number(stamp.slice(11, 13)),
      Number(stamp.slice(13, 15))
    );

    expect(ics).toContain("SUMMARY:Loyer dû — Villa Baobab — Awa Sow");
    expect(ligne(ics, "X-WR-CALNAME:")).toBe("X-WR-CALNAME:ImmoPlatform Pro — Échéances");
    expect(Math.abs(instant - avant)).toBeLessThan(60_000);
  });
});

describe("en-têtes du calendrier", () => {
  it("écrit chaque ligne d'en-tête exactement", () => {
    const ics = genererIcs([], { langue: "fr", maintenant: MAINTENANT });

    expect(lignesDe(depliee(ics)).slice(0, 10)).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//ImmoPlatform Pro//Agenda//FR",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "X-WR-CALNAME:ImmoPlatform Pro — Échéances",
      `X-WR-CALDESC:Loyers${BS}, fins de bail${BS}, sorties${BS}, révisions${BS}, assurances et documents à renouveler.`,
      "REFRESH-INTERVAL;VALUE=DURATION:PT12H",
      "X-PUBLISHED-TTL:PT12H",
      "END:VCALENDAR",
    ]);
  });
});

describe("résumé", () => {
  it("sans bien : le locataire seul, sans séparateur en trop", () => {
    expect(ligne(unique({ propertyTitle: null }), "SUMMARY:")).toBe("SUMMARY:Loyer dû — Awa Sow");
  });

  it("sans locataire : le bien seul", () => {
    expect(ligne(unique({ tenantName: null }), "SUMMARY:")).toBe("SUMMARY:Loyer dû — Villa Baobab");
  });

  it("sans bien ni locataire : l'intitulé du type seul, sans tiret final", () => {
    expect(ligne(unique({ propertyTitle: null, tenantName: null }), "SUMMARY:")).toBe("SUMMARY:Loyer dû");
  });
});

describe("description : ce qui s'y écrit, et seulement dans les cas prévus", () => {
  const description = (ics: string) => ligne(ics, "DESCRIPTION:");
  const fr = { langue: "fr" as const, maintenant: MAINTENANT };

  it("une échéance en retard le dit dans la description, avant le montant, séparés par « · »", () => {
    const attendu = `DESCRIPTION:En retard · Reste dû : ${formaterMontant(300, "EUR", "fr")}`;
    expect(description(unique({ enRetard: true }, fr))).toBe(attendu);
  });

  it("le reste dû est écrit avec la devise de l'échéance et la langue du calendrier", () => {
    expect(description(unique({ amount: 35000, currency: "XOF" }, { langue: "en", maintenant: MAINTENANT }))).toBe(
      `DESCRIPTION:Amount outstanding: ${formaterMontant(35000, "XOF", "en").replace(/,/g, `${BS},`)}`
    );
    expect(description(unique({ amount: 300, currency: "EUR" }, fr))).toBe(`DESCRIPTION:Reste dû : ${formaterMontant(300, "EUR", "fr")}`);
  });

  it("un montant à virgule voit sa virgule échappée dans la description", () => {
    const montant = formaterMontant(1234.5, "EUR", "fr");
    expect(montant).toContain(",");
    expect(description(unique({ amount: 1234.5 }, fr))).toBe(`DESCRIPTION:Reste dû : ${montant.replace(",", `${BS},`)}`);
  });

  it("un loyer à zéro est affiché, un montant absent ne l'est pas", () => {
    expect(description(unique({ amount: 0 }, fr))).toBe(`DESCRIPTION:Reste dû : ${formaterMontant(0, "EUR", "fr")}`);
    expect(description(unique({ amount: null }, fr))).toBeUndefined();
  });

  it("une révision de loyer écrit le nouveau loyer avec sa devise ; sans montant, rien", () => {
    const rev = (surcharge: Partial<EvenementAgenda>) => unique({ type: "RENT_REVISION", ...surcharge }, fr);
    expect(description(rev({ amount: 35000, currency: "XOF" }))).toBe(`DESCRIPTION:Nouveau loyer : ${formaterMontant(35000, "XOF", "fr")}`);
    expect(description(rev({ amount: 0 }))).toBe(`DESCRIPTION:Nouveau loyer : ${formaterMontant(0, "EUR", "fr")}`);
    expect(description(rev({ amount: null }))).toBeUndefined();
  });

  it("assurance, document et sortie n'écrivent leur ligne que s'ils ont un libellé, et seulement pour leur type", () => {
    const cas = [
      ["INSURANCE_EXPIRY", "Assureur : AXA"],
      ["DOCUMENT_EXPIRY", "Document : AXA"],
      ["EXIT", "Motif : AXA"],
    ] as const;
    for (const [type, attendu] of cas) {
      expect(description(unique({ type, amount: null, label: "AXA" }, fr))).toBe(`DESCRIPTION:${attendu}`);
      expect(description(unique({ type, amount: null, label: null }, fr))).toBeUndefined();
    }
  });

  it("un type sans description (fin de bail) n'a pas de ligne DESCRIPTION, même avec un montant ou un libellé", () => {
    expect(description(unique({ type: "LEASE_END", amount: 300, label: "AXA" }, fr))).toBeUndefined();
  });

  it("un libellé n'ajoute rien à un loyer dû : la ligne ne dit que le reste dû", () => {
    expect(description(unique({ label: "AXA" }, fr))).toBe(`DESCRIPTION:Reste dû : ${formaterMontant(300, "EUR", "fr")}`);
  });

  it("les libellés saisis (virgule, point-virgule, barre oblique) sont échappés dans la description", () => {
    expect(description(unique({ type: "INSURANCE_EXPIRY", amount: null, label: "AXA, Paris; agence" }, fr))).toBe(
      `DESCRIPTION:Assureur : AXA${BS}, Paris${BS}; agence`
    );
  });
});

describe("identifiant et catégorie", () => {
  it("l'identifiant est échappé dans l'UID, pour ne pas casser la ligne", () => {
    expect(ligne(unique({ id: "RENT_DUE:a;b,c" }), "UID:")).toBe(`UID:RENT_DUE:a${BS};b${BS},c@immoplatform.agenda`);
  });

  it("la catégorie est l'intitulé du type dans la langue du calendrier, pas son code", () => {
    expect(ligne(unique({}, { langue: "fr", maintenant: MAINTENANT }), "CATEGORIES:")).toBe("CATEGORIES:Loyer dû");
    expect(ligne(unique({}, { langue: "en", maintenant: MAINTENANT }), "CATEGORIES:")).toBe("CATEGORIES:Rent due");
  });
});
