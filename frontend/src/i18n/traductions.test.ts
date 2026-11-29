import { describe, expect, it } from "vitest";
import en from "./locales/en";
import es from "./locales/es";
import fr from "./locales/fr";
import pt from "./locales/pt";

/**
 * Une clé absente d'une langue n'échoue pas : i18next affiche la CLÉ BRUTE.
 * L'utilisateur lit alors « manager.tips.contractRenew » au milieu d'une
 * phrase, et rien dans les journaux ne le signale.
 *
 * Le risque n'est pas théorique : les bulles d'aide ont ajouté une trentaine
 * de clés d'un coup, dans quatre fichiers, par script. Un oubli s'y serait
 * glissé sans bruit — et se serait vu d'abord chez un utilisateur
 * hispanophone ou lusophone, c'est-à-dire le plus tard possible.
 */
type Arbre = { [cle: string]: string | Arbre };

function cheminsDe(objet: Arbre, prefixe = ""): string[] {
  return Object.entries(objet).flatMap(([cle, valeur]) => {
    const chemin = prefixe ? `${prefixe}.${cle}` : cle;
    return typeof valeur === "string" ? [chemin] : cheminsDe(valeur, chemin);
  });
}

const langues: Array<[string, Arbre]> = [
  ["en", en as unknown as Arbre],
  ["es", es as unknown as Arbre],
  ["pt", pt as unknown as Arbre],
];

describe("Traductions — les quatre langues décrivent la même application", () => {
  const referenceFr = cheminsDe(fr as unknown as Arbre);

  it.each(langues)("%s ne laisse aucune clé du français sans traduction", (nom, arbre) => {
    const traduites = new Set(cheminsDe(arbre));
    const manquantes = referenceFr.filter((chemin) => !traduites.has(chemin));

    expect(manquantes, `Clés absentes de ${nom} : ${manquantes.slice(0, 20).join(", ")}`).toEqual([]);
  });

  it.each(langues)("%s n'invente aucune clé que le français ignore", (nom, arbre) => {
    // L'inverse compte aussi : une clé qui n'existe que dans une langue est
    // du texte mort, ou le signe d'une faute de frappe dans le nom.
    const enFrancais = new Set(referenceFr);
    const orphelines = cheminsDe(arbre).filter((chemin) => !enFrancais.has(chemin));

    expect(orphelines, `Clés en trop dans ${nom} : ${orphelines.slice(0, 20).join(", ")}`).toEqual([]);
  });

  it("traduit chaque bulle d'aide ajoutée", () => {
    // Garde ciblé : les bulles expliquent des gestes irréversibles. Une bulle
    // qui afficherait sa clé brute serait pire que pas de bulle du tout.
    const bulles = referenceFr.filter((c) => c.includes(".tips") || c.includes("tipsTenant") || c.includes("tipsOwner"));
    expect(bulles.length).toBeGreaterThan(30);

    for (const [nom, arbre] of langues) {
      const traduites = new Set(cheminsDe(arbre));
      for (const bulle of bulles) {
        expect(traduites.has(bulle), `${bulle} absente de ${nom}`).toBe(true);
      }
    }
  });
});

/**
 * Les CGU (art. 6) ne garantissent aucune disponibilité absolue et ne promettent pas de permanence : aucun texte
 * visible ne doit donc annoncer « 24/7 », « 7j/7 » ou un taux de disponibilité garanti, dans aucune langue.
 */
describe("engagements commerciaux", () => {
  const tous: Array<[string, Arbre]> = [["fr", fr as unknown as Arbre], ...langues];
  const textes = (arbre: Arbre): string[] =>
    Object.values(arbre).flatMap((v) => (typeof v === "string" ? [v] : textes(v)));

  it.each(tous)("%s : aucune promesse de permanence 24/7 ou de taux de disponibilité garanti", (_nom, arbre) => {
    for (const texte of textes(arbre)) {
      expect(texte, texte).not.toMatch(/24\s?\/\s?7|7\s?j\s?\/\s?7|\bSLA\b|99[.,]\d\s?%/);
    }
  });
});

/**
 * Le guide de démarrage est visible pendant l'essai gratuit : les deux endroits qui décrivent l'essai (page des
 * tarifs de l'accueil, bandeau d'essai dans l'application) doivent l'annoncer, dans chaque langue.
 */
describe("guide de démarrage annoncé dans l'essai", () => {
  const motsCles: Record<string, RegExp> = {
    fr: /guide de démarrage/i,
    en: /getting started guide/i,
    es: /guía de inicio/i,
    pt: /guia de início/i,
  };
  const lire = (arbre: Arbre, chemin: string): string =>
    chemin.split(".").reduce<string | Arbre>((noeud, cle) => (noeud as Arbre)[cle], arbre) as string;
  const toutes: Array<[string, Arbre]> = [["fr", fr as unknown as Arbre], ...langues];

  it.each(toutes)("%s : la page des tarifs et le bandeau d'essai mentionnent le guide", (nom, arbre) => {
    expect(lire(arbre, "landing.pricing.subtitle")).toMatch(motsCles[nom]);
    expect(lire(arbre, "components.trialBanner.trialDesc")).toMatch(motsCles[nom]);
  });
});

/**
 * Une formule n'a qu'un nom. Elle s'appelait « Pro Agence » sur l'accueil et dans les CGU, « Pro » dans
 * l'administration, « Entreprise » ailleurs, et l'interface affichait même l'identifiant brut (« Formule
 * ENTERPRISE Active ») : un client pouvait y voir quatre offres. Les noms viennent de common.plans ; l'accueil et
 * l'administration doivent dire la même chose, et les anciens noms ne doivent plus réapparaître.
 */
describe("noms des formules", () => {
  const attendus: Record<string, [string, string, string]> = {
    fr: ["Starter", "Professionnel", "Agence & Multi-Comptes"],
    en: ["Starter", "Professional", "Agency & Multi-Accounts"],
    es: ["Starter", "Profesional", "Agencia y Multicuentas"],
    pt: ["Starter", "Profissional", "Agência e Multicontas"],
  };
  const anciens: Record<string, RegExp> = {
    fr: /Pro Agence|formule Entreprise|formule Pro\b|fonctionnalités Pro\b/,
    en: /Pro Agency|Enterprise plan|Pro plan|Pro features|Professional\/Enterprise/,
    es: /Pro Agencia|(?:formula|fórmula|plan) Empresa|fórmula Pro\b|funcionalidades Pro\b/,
    pt: /Pro Agência|plano Empresa|Empresarial|plano Pro\b|funcionalidades Pro\b/,
  };
  const tousLesTextes = (arbre: Arbre): string[] =>
    Object.values(arbre).flatMap((v) => (typeof v === "string" ? [v] : tousLesTextes(v)));
  const toutes: Array<[string, Arbre]> = [["fr", fr as unknown as Arbre], ...langues];
  const lire = (arbre: Arbre, chemin: string): unknown =>
    chemin.split(".").reduce<unknown>((noeud, cle) => (noeud as Record<string, unknown>)[cle], arbre);

  it.each(toutes)("%s : les trois formules portent le même nom dans toute l'interface", (nom, arbre) => {
    const [starter, pro, agence] = attendus[nom];
    expect(lire(arbre, "common.plans")).toEqual({ STARTER: starter, PRO: pro, ENTERPRISE: agence });
    expect(lire(arbre, "admin.managers.plans")).toEqual({ STARTER: starter, PRO: pro, ENTERPRISE: agence });
    const cartesAccueil = lire(arbre, "landing.pricing") as Record<string, unknown>;
    const nomsAccueil = tousLesTextes(cartesAccueil as unknown as Arbre);
    for (const nomFormule of [starter, pro, agence]) expect(nomsAccueil).toContain(nomFormule);
  });

  it.each(toutes)("%s : aucun ancien nom de formule ne subsiste dans les textes", (nom, arbre) => {
    for (const texte of tousLesTextes(arbre)) expect(texte, texte).not.toMatch(anciens[nom]);
  });
});

/**
 * Les infobulles des boutons de relance annonçaient « par email et par WhatsApp » sans condition. WhatsApp ne
 * s'AJOUTE à l'email que si la formule le permet (Professionnel et au-delà) ; et le canal n'est pas encore ouvert
 * (prévu avec les premiers clients) : pour l'instant seul l'email part. Les deux infobulles doivent donc présenter
 * WhatsApp comme conditionnel à la formule, dans chaque langue.
 */
describe("infobulles des relances", () => {
  const formule: Record<string, RegExp> = {
    fr: /Professionnel/,
    en: /Professional/,
    es: /Profesional/,
    pt: /Profissional/,
  };
  const inconditionnel = /par email et (par )?WhatsApp|by email and WhatsApp|por correo y (por )?WhatsApp|por email e (por )?WhatsApp/;
  const lire = (arbre: Arbre, chemin: string): string =>
    chemin.split(".").reduce<string | Arbre>((noeud, cle) => (noeud as Arbre)[cle], arbre) as string;
  const toutes: Array<[string, Arbre]> = [["fr", fr as unknown as Arbre], ...langues];

  it.each(toutes)("%s : WhatsApp est présenté comme conditionnel à la formule et au service", (nom, arbre) => {
    for (const chemin of ["manager.tips.invoiceSendMonthly", "manager.tips.invoiceRemind"]) {
      const texte = lire(arbre, chemin);
      expect(texte, chemin).not.toMatch(inconditionnel);
      expect(texte, chemin).toMatch(formule[nom]);
      expect(texte, chemin).toMatch(/WhatsApp/);
    }
  });
});

/**
 * Le français s'adresse à l'utilisateur au vouvoiement partout (les emails aussi). Les écrans de connexion,
 * d'inscription, de mot de passe oublié et de double authentification tutoyaient : deux registres dans le même parcours.
 */
function valeursDe(noeud: unknown): string[] {
  if (typeof noeud === "string") return [noeud];
  if (noeud && typeof noeud === "object") return Object.values(noeud).flatMap(valeursDe);
  return [];
}

describe("Traductions — le français vouvoie", () => {
  const PRONOMS = /(?<![\p{L}])(ton|ta|tes|toi|tu)(?![\p{L}])|(?<![\p{L}])t'/iu;
  const IMPERATIFS_TU = /^(Vérifie|Clique|Choisis|Réessaie|Pense|Indique|Saisis|Renseigne|Crée ton|Entre le code)(?![\p{L}])/u;

  it("n'emploie aucun pronom ni impératif de tutoiement", () => {
    const fautes = valeursDe(fr).filter((v) => PRONOMS.test(v) || IMPERATIFS_TU.test(v));
    expect(fautes, fautes.slice(0, 10).join(" | ")).toEqual([]);
  });
});


/**
 * Le portugais traite l'utilisateur de « o senhor » (« a sua conta », « introduza »), comme le français le vouvoie. Les écrans
 * de double authentification et la cloche des alertes tutoyaient (« a tua aplicação », « introduz », « podes ») : deux registres
 * dans le même parcours.
 */
describe("Traductions — le portugais vouvoie", () => {
  const TU = /(?<![\p{L}])(tua|tuas|teu|teus|tens|podes|percas|ti|tu)(?![\p{L}])/iu;
  const IMPERATIFS_TU = /^(Insere|Introduz|Anota|Escolhe|Indica|Clica|Tenta)(?![\p{L}])/u;

  it("n'emploie aucun pronom ni verbe de tutoiement", () => {
    const fautes = valeursDe(pt).filter((v) => TU.test(v) || IMPERATIFS_TU.test(v));
    expect(fautes, fautes.slice(0, 10).join(" | ")).toEqual([]);
  });
});

/**
 * L'espagnol s'adresse à l'utilisateur de « usted » (« su cuenta », « inicie sesión »), comme le français le vouvoie et le
 * portugais le traite de « o senhor ». Une centaine de textes — connexion, inscription, accueil, portail locataire —
 * tutoyaient (« tu cuenta », « revisa tu correo », « puedes ») : deux registres dans le même parcours. Les info-bulles
 * des boutons (« Abre le panneau… »), à la troisième personne, ne sont pas concernées.
 */
describe("Traductions — l'espagnol traite de « usted »", () => {
  const TU = /(?<![\p{L}@])(tu|tus|tienes|puedes|eres|estás|quieres|necesitas|ti|tendrás|podrás|recibirás|tendrás|podrás)(?![\p{L}@])/iu;
  const IMPERATIFS_TU = /^(Inicia|Revisa|Haz|Introduce|Elige|Indica|Comprueba|Vuelve|Consulta|Disfruta|Escribe|Añade|Descubre|Traza|Anota|Comparte|Personaliza|Comienza|Chatea|Declara)(?![\p{L}])/u;

  it("n'emploie aucun pronom, possessif ni impératif de tutoiement", () => {
    const fautes = valeursDe(es).filter((v) => TU.test(v.replace("tu@ejemplo.com", "")) || IMPERATIFS_TU.test(v));
    expect(fautes, fautes.slice(0, 10).join(" | ")).toEqual([]);
  });
});
