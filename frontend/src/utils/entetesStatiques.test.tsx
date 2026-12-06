import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Seo from "../components/Seo";
import { changerLangue } from "../i18n";
import { gererTitreStatique, LOCALE_OPEN_GRAPH, synchroniserOpenGraph } from "./entetesStatiques";

/**
 * Mesuré dans un navigateur sur le site construit, avant ce correctif : sur /en, le <head> portait deux <title> (celui de la page en
 * anglais, puis celui d'index.html en français) et `og:locale` à `fr_FR`. Ces tests tiennent la même situation dans jsdom.
 */

const TITRE_STATIQUE = "ImmoPlatform Pro — Gestion locative et immobilière intelligente";

function installerLeHeadStatique() {
  document.head.innerHTML = `
    <title data-statique>${TITRE_STATIQUE}</title>
    <meta property="og:locale" content="fr_FR" />
    <meta property="og:title" content="${TITRE_STATIQUE}" />
    <meta property="og:description" content="Description française" />
    <meta name="twitter:title" content="${TITRE_STATIQUE}" />
    <meta name="twitter:description" content="Description française" />`;
}

const titres = () => Array.from(document.head.querySelectorAll("title")).map((t) => t.textContent);
const meta = (selecteur: string) => document.head.querySelector<HTMLMetaElement>(selecteur)?.content;

const attendreLeObservateur = () => new Promise((fin) => setTimeout(fin, 0));

describe("index.html", () => {
  const html = readFileSync(resolve(__dirname, "../../index.html"), "utf8");

  it("repère son <title> par data-statique, et lui seul", () => {
    const sansCommentaires = html.replace(/<!--[\s\S]*?-->/g, "");
    expect(sansCommentaires.match(/<title[^>]*>/g)).toEqual(["<title data-statique>"]);
  });

  it("porte l'og:locale français, valeur d'origine que les robots de partage continuent de lire", () => {
    expect(html).toContain('<meta property="og:locale" content="fr_FR" />');
  });
});

describe("gererTitreStatique — un seul <title> à la fois", () => {
  beforeEach(installerLeHeadStatique);
  afterEach(() => {
    document.head.innerHTML = "";
  });

  it("garde le titre du site tant qu'aucune page n'en pose un", () => {
    gererTitreStatique();
    expect(titres()).toEqual([TITRE_STATIQUE]);
  });

  it("le retire dès qu'une page pose le sien : un seul titre, celui de la page", async () => {
    gererTitreStatique();
    const page = document.createElement("title");
    page.textContent = "ImmoPlatform Pro — Smart Property & Rental Management";
    document.head.appendChild(page);
    await attendreLeObservateur();

    expect(titres()).toEqual(["ImmoPlatform Pro — Smart Property & Rental Management"]);
    expect(document.title).toBe("ImmoPlatform Pro — Smart Property & Rental Management");
  });

  it("le remet quand la page quitte l'écran sans titre de remplacement : l'onglet n'est jamais sans titre", async () => {
    gererTitreStatique();
    const page = document.createElement("title");
    page.textContent = "Connexion | ImmoPlatform Pro";
    document.head.appendChild(page);
    await attendreLeObservateur();
    page.remove();
    await attendreLeObservateur();

    expect(titres()).toEqual([TITRE_STATIQUE]);
  });

  it("retire le titre statique si la page en posait déjà un avant l'appel", () => {
    const page = document.createElement("title");
    page.textContent = "Déjà là";
    document.head.appendChild(page);
    gererTitreStatique();
    expect(titres()).toEqual(["Déjà là"]);
  });

  it("ne fait rien sans titre statique (autre document, test)", () => {
    document.head.innerHTML = "<title>Autre</title>";
    expect(() => gererTitreStatique()).not.toThrow();
    expect(titres()).toEqual(["Autre"]);
  });
});

describe("synchroniserOpenGraph — langue, titre et description de la page affichée", () => {
  beforeEach(installerLeHeadStatique);
  afterEach(() => {
    document.head.innerHTML = "";
  });

  it("chaque langue du site a son og:locale", () => {
    expect(LOCALE_OPEN_GRAPH).toEqual({ fr: "fr_FR", en: "en_US", es: "es_ES", pt: "pt_PT" });
  });

  it.each([
    ["en", "en_US"],
    ["es", "es_ES"],
    ["pt", "pt_PT"],
    ["fr", "fr_FR"],
  ])("page en %s : og:locale %s", (langue, attendu) => {
    synchroniserOpenGraph({ titre: "T", description: "D", langue });
    expect(meta('meta[property="og:locale"]')).toBe(attendu);
  });

  it("aligne les titres et descriptions Open Graph et Twitter sur la page", () => {
    synchroniserOpenGraph({ titre: "Smart Property Management", description: "Automatic PDF rent receipts", langue: "en" });
    expect(meta('meta[property="og:title"]')).toBe("Smart Property Management");
    expect(meta('meta[name="twitter:title"]')).toBe("Smart Property Management");
    expect(meta('meta[property="og:description"]')).toBe("Automatic PDF rent receipts");
    expect(meta('meta[name="twitter:description"]')).toBe("Automatic PDF rent receipts");
  });

  it("sans description (page noindex), garde celle d'origine mais change tout de même le titre et la langue", () => {
    synchroniserOpenGraph({ titre: "New password", langue: "en" });
    expect(meta('meta[property="og:description"]')).toBe("Description française");
    expect(meta('meta[name="twitter:description"]')).toBe("Description française");
    expect(meta('meta[property="og:title"]')).toBe("New password");
  });

  it("langue inconnue : laisse l'og:locale d'origine plutôt que d'en inventer un", () => {
    synchroniserOpenGraph({ titre: "T", description: "D", langue: "de" });
    expect(meta('meta[property="og:locale"]')).toBe("fr_FR");
  });

  it("rend une fonction qui remet les valeurs d'origine", () => {
    const remettre = synchroniserOpenGraph({ titre: "T", description: "D", langue: "en" });
    remettre();
    expect(meta('meta[property="og:locale"]')).toBe("fr_FR");
    expect(meta('meta[property="og:title"]')).toBe(TITRE_STATIQUE);
    expect(meta('meta[property="og:description"]')).toBe("Description française");
  });

  it("ne plante pas quand index.html n'a pas ces balises", () => {
    document.head.innerHTML = "";
    expect(() => synchroniserOpenGraph({ titre: "T", description: "D", langue: "en" })()).not.toThrow();
  });
});

describe("<Seo> — la page anglaise n'annonce plus le français", () => {
  beforeEach(installerLeHeadStatique);
  afterEach(async () => {
    cleanup(); // React retire ses balises avant qu'on vide le <head>
    await changerLangue("fr");
    document.head.innerHTML = "";
  });

  it("page en anglais : og:locale en_US, titre et description anglais", async () => {
    await changerLangue("en");
    render(<Seo title="Smart Property Management | ImmoPlatform Pro" description="Automatic PDF rent receipts" />);

    expect(meta('meta[property="og:locale"]')).toBe("en_US");
    expect(meta('meta[property="og:title"]')).toBe("Smart Property Management | ImmoPlatform Pro");
    expect(meta('meta[name="twitter:description"]')).toBe("Automatic PDF rent receipts");
  });

  it("page en français : og:locale fr_FR", () => {
    render(<Seo title="Connexion | ImmoPlatform Pro" description="Connectez-vous" />);
    expect(meta('meta[property="og:locale"]')).toBe("fr_FR");
  });

  it("au démontage, les balises reprennent leurs valeurs d'origine", async () => {
    await changerLangue("es");
    const { unmount } = render(<Seo title="Gestión de alquileres" description="Recibos de alquiler" />);
    expect(meta('meta[property="og:locale"]')).toBe("es_ES");
    unmount();
    expect(meta('meta[property="og:locale"]')).toBe("fr_FR");
    expect(meta('meta[property="og:title"]')).toBe(TITRE_STATIQUE);
  });
});
