import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { BOUTON_DANGER, BOUTON_PLEIN, BOUTON_TRAIT } from "./components/styleFormulaire";

/**
 * Les boutons d'action sont arrondis par UNE règle de index.css qui reconnaît leurs classes (voir le commentaire « Boutons d'action »).
 * Cette règle écartait les éléments « à bord partiel » (onglets soulignés, bascules collées) en cherchant `border-r`, `border-b`… comme
 * SOUS-CHAÎNES : elle écartait aussi `border-rose-700`, `border-red-…` (r), `border-brand-…`, `border-blue-…` (b), `border-teal-…` (t) et
 * `border-lime-…` (l). Tout bouton à trait rouge, dont « Se déconnecter », restait donc carré — sans qu'aucun test ne le voie, puisqu'un
 * test de composant ne calcule pas le CSS. Ici, on prend la règle TELLE QU'ELLE EST dans index.css et on demande au moteur de sélecteurs
 * si elle retient ou écarte chaque jeu de classes.
 */
const css = readFileSync(join(__dirname, "index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Découpe une liste de sélecteurs sur ses virgules de premier niveau (celles dans :is(), :not() ou [] n'en font pas partie). */
function decouper(liste: string): string[] {
  const morceaux: string[] = [];
  let profondeur = 0;
  let debut = 0;
  for (let i = 0; i < liste.length; i++) {
    const c = liste[i];
    if (c === "(" || c === "[") profondeur++;
    else if (c === ")" || c === "]") profondeur--;
    else if (c === "," && profondeur === 0) {
      morceaux.push(liste.slice(debut, i));
      debut = i + 1;
    }
  }
  morceaux.push(liste.slice(debut));
  return morceaux.map((m) => m.trim()).filter(Boolean);
}

/** Les sélecteurs dont la déclaration est exactement « border-radius: var(--rayon-bouton) » (hors règles qui s'appuient sur :has()). */
function selecteursArrondis(): string[] {
  const motif = /([^{}]+)\{\s*border-radius:\s*var\(--rayon-bouton\);\s*\}/g;
  return [...css.matchAll(motif)].flatMap((m) => decouper(m[1])).filter((s) => !s.includes(":has("));
}

function estArrondi(balise: "button" | "a", classes: string): boolean {
  const el = document.createElement(balise);
  el.className = classes;
  document.body.appendChild(el);
  try {
    return selecteursArrondis().some((s) => el.matches(s));
  } finally {
    el.remove();
  }
}

describe("règle des boutons arrondis (index.css)", () => {
  beforeAll(() => {
    // Garde-fou : si le moteur de sélecteurs ne sait plus lire la règle, tout serait « non arrondi » et les contrôles « reste droit » passeraient à tort.
    // (Trois sélecteurs hors :has() aujourd'hui : boutons pleins ou cernés, boutons-icônes, boutons en police mono.)
    expect(selecteursArrondis().length).toBeGreaterThanOrEqual(3);
  });

  it("ne cherche jamais un bord de côté par sous-chaîne (border-r attraperait border-rose, border-red…)", () => {
    expect(css).not.toMatch(/\[class\*="border-[btlr]"\]/);
  });

  describe("sont arrondis", () => {
    it.each([
      ["BOUTON_PLEIN", BOUTON_PLEIN],
      ["BOUTON_TRAIT", BOUTON_TRAIT],
      // « Se déconnecter », « Supprimer mon compte », mise en demeure… : le bouton de danger des fenêtres.
      ["BOUTON_DANGER", BOUTON_DANGER],
    ])("%s", (_nom, classes) => {
      expect(estArrondi("button", classes)).toBe(true);
    });

    it.each([
      ["bouton de danger cerné (trait et texte rouges)", "cursor-pointer border border-rose-300 px-4 py-2.5 text-xs font-semibold text-rose-800 transition-colors hover:bg-rose-50"],
      ["bouton de danger sur fond blanc", "cursor-pointer border border-rose-400 bg-white px-4 py-2.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"],
      ["bouton rouge (red)", "cursor-pointer border border-red-600 bg-red-600 px-4 py-2 text-sm font-semibold text-white"],
      ["bouton bleu de plan (brand)", "cursor-pointer border border-brand-600 bg-brand-600 px-4 py-2 text-sm font-semibold text-white"],
      ["bouton-icône carré à trait rouge", "flex size-9 cursor-pointer items-center justify-center border border-rose-300 text-rose-700"],
    ])("%s", (_nom, classes) => {
      expect(estArrondi("button", classes)).toBe(true);
    });

    it("un lien en forme de bouton de danger", () => {
      expect(estArrondi("a", "inline-block border border-rose-700 bg-rose-700 px-4 py-2 text-xs font-semibold text-white")).toBe(true);
    });
  });

  describe("restent droits (bord partiel : l'arrondi n'y aurait pas de sens)", () => {
    it.each([
      ["segment d'une bascule collée", "cursor-pointer border-r border-slate-400 px-4 py-2 font-mono text-[11px] font-semibold uppercase last:border-r-0 bg-ink-900 text-white"],
      ["dernier segment (border-r-0)", "cursor-pointer border-r-0 border-slate-400 px-4 py-2 font-mono text-[11px] font-semibold uppercase bg-ink-900 text-white"],
      ["onglet souligné", "cursor-pointer border-b-2 border-ink-900 px-3 py-2 text-sm font-semibold text-ink-900"],
      ["onglet souligné en rouge", "cursor-pointer border-b-2 border-rose-700 px-3 py-2 text-sm font-semibold text-rose-700"],
      ["onglet à filet à gauche", "cursor-pointer border-l-4 border-orange-700 bg-white px-3 py-2 text-sm font-semibold"],
      ["onglet à filet en haut", "cursor-pointer border-t border-slate-300 bg-white px-3 py-2 text-sm font-semibold"],
    ])("%s", (_nom, classes) => {
      expect(estArrondi("button", classes)).toBe(false);
    });
  });
});
