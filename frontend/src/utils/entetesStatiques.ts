/**
 * Les balises du <head> de `index.html` sont écrites une fois pour toutes, en français. React 19 ne les remplace pas : il en
 * AJOUTE d'autres à côté pour la page affichée (`<title>` de <Seo> ou des espaces connectés). Mesuré dans un navigateur sur
 * `/en`, avant ce correctif :
 *
 *  - deux `<title>`, celui de la page en anglais puis celui d'`index.html` en français ;
 *  - `og:locale` à `fr_FR` et `og:title` en français, sur les pages anglaise, espagnole et portugaise.
 *
 * Un moteur de recherche qui exécute le JavaScript lisait donc deux langues pour une seule page. Les robots de partage (Facebook,
 * LinkedIn, WhatsApp) n'exécutent pas le JavaScript : ils ne lisent que `index.html`, ce qui ne change pas.
 */

/** `og:locale` de chaque langue du site : le portugais est celui du Portugal, comme les textes (voir portugaisDuPortugal.test.ts). */
export const LOCALE_OPEN_GRAPH: Record<string, string> = { fr: "fr_FR", en: "en_US", es: "es_ES", pt: "pt_PT" };

/**
 * Retire le `<title>` d'`index.html` (repéré par `data-statique`) dès qu'une page en pose un à elle, et le remet si plus aucune
 * ne le fait : une page sans titre propre garde ainsi le titre du site au lieu de s'afficher sans titre dans l'onglet.
 * À appeler une fois, avant le premier affichage.
 */
export function gererTitreStatique(): void {
  const tete = document.head;
  const statique = tete.querySelector<HTMLTitleElement>("title[data-statique]");
  if (!statique) return;

  const accorder = () => {
    const pageAUnTitre = Array.from(tete.querySelectorAll("title")).some((titre) => titre !== statique);
    if (pageAUnTitre && statique.isConnected) statique.remove();
    else if (!pageAUnTitre && !statique.isConnected) tete.prepend(statique);
  };

  new MutationObserver(accorder).observe(tete, { childList: true });
  accorder();
}

interface OpenGraph {
  titre: string;
  /** Absente : les balises de description gardent leur texte. */
  description?: string;
  /** Code de langue de la page affichée (« fr », « en »…). */
  langue: string;
}

/**
 * Aligne les balises Open Graph et Twitter d'`index.html` sur la page affichée (titre, description, langue). Rend une fonction qui
 * remet les valeurs d'origine, à appeler au démontage de la page.
 */
export function synchroniserOpenGraph({ titre, description, langue }: OpenGraph): () => void {
  const reglages: Array<[string, string | undefined]> = [
    ['meta[property="og:locale"]', LOCALE_OPEN_GRAPH[langue]],
    ['meta[property="og:title"]', titre],
    ['meta[name="twitter:title"]', titre],
    ['meta[property="og:description"]', description],
    ['meta[name="twitter:description"]', description],
  ];

  const origines: Array<[HTMLMetaElement, string]> = [];
  for (const [selecteur, valeur] of reglages) {
    const balise = document.head.querySelector<HTMLMetaElement>(selecteur);
    if (!balise || valeur === undefined) continue;
    origines.push([balise, balise.content]);
    balise.content = valeur;
  }
  return () => {
    for (const [balise, valeur] of origines) balise.content = valeur;
  };
}
