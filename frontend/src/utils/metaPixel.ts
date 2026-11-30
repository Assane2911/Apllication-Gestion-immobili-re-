import { estPagePublique, estTraficInterne } from "./analytics";

declare global {
  interface Window {
    fbq?: ((...args: unknown[]) => void) & {
      queue?: unknown[];
      loaded?: boolean;
      version?: string;
      /** Posée par fbevents.js une fois chargé : tout appel ultérieur doit lui être confié (voir loadMetaPixel). */
      callMethod?: (...args: unknown[]) => void;
      push?: unknown;
      /** Lues par fbevents.js à son chargement (voir loadMetaPixel). */
      disablePushState?: boolean;
      allowDuplicatePageViews?: boolean;
    };
    _fbq?: unknown;
  }
}

/** Lu à chaque appel plutôt que figé au chargement du module : permet aux tests de faire varier la configuration. */
function idPixel(): string | undefined {
  return import.meta.env.VITE_META_PIXEL_ID as string | undefined;
}

/** Faux tant qu'aucun ID de pixel Meta n'est configuré (dev, preview sans la variable). */
export function isMetaPixelConfigured(): boolean {
  return Boolean(idPixel());
}

let chargee = false;
/**
 * Dernière page publique dont la vue a été envoyée. Le pixel acceptant maintenant plusieurs vues de page (voir loadMetaPixel), c'est ici
 * qu'on écarte le doublon d'un même chemin envoyé deux fois de suite (chargement du pixel puis effet du bandeau, pour la même page).
 */
let dernierePageVue: string | null = null;

/**
 * Coupe (ou rétablit) TOUT ce que le pixel envoie pour la page affichée, y compris ses mesures automatiques (clics sur
 * les boutons, correspondance avancée des formulaires) qu'il déclenche de lui-même, sans passer par notre code. C'est le
 * mécanisme prévu par Meta pour cela : `fbq('consent', 'revoke' | 'grant')`, relu à chaque envoi. Même règle que pour
 * Google Analytics : le site public est mesuré, l'application (tableau de bord, locataires, factures, portails,
 * administration) ne l'est pas.
 */
function reglerMesurePour(chemin: string): void {
  window.fbq?.("consent", estPagePublique(chemin) ? "grant" : "revoke");
}

/**
 * Charge fbevents.js et initialise le pixel Meta (Facebook/Instagram) —
 * appelé uniquement après consentement explicite (CookieConsentBanner) et
 * seulement si un ID de pixel est configuré. Reprend la structure du
 * script officiel Meta (fonction fbq en file d'attente avant chargement du
 * script), réécrite lisiblement plutôt que collée depuis le snippet minifié.
 */
export function loadMetaPixel(chemin: string = window.location.pathname): void {
  const id = idPixel();
  if (chargee || !id) return;
  // Un navigateur marqué comme trafic interne (voir analytics.ts) n'envoie rien à Meta : ses visites fausseraient les
  // audiences de reciblage. Rien n'est chargé ; la marque retirée, le pixel se charge au prochain appel.
  if (estTraficInterne()) return;
  chargee = true;

  const queue: unknown[] = [];
  const fbq: NonNullable<Window["fbq"]> = Object.assign(
    (...args: unknown[]) => {
      // Même règle que le script officiel de Meta : « n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) ».
      // fbevents.js pose `callMethod` en se chargeant et rejoue la file une seule fois ; à partir de là, un appel qui irait
      // encore dans la file n'est JAMAIS lu : il se perdrait sans erreur. C'est ce qui est arrivé ici : seuls les appels faits
      // avant le chargement (init, première vue de page) partaient ; « consent », les vues de page suivantes et
      // CompleteRegistration disparaissaient, et la coupure de mesure sur l'application ne s'exécutait pas.
      if (fbq.callMethod) fbq.callMethod.apply(fbq, args);
      else queue.push(args);
    },
    { queue, loaded: true, version: "2.0" }
  );
  fbq.push = fbq;
  // Deux réglages que fbevents.js lit à son chargement. Sans le premier, le pixel envoie lui-même une vue de page À CHAQUE
  // changement d'adresse du routeur, avant que notre code ait pu couper la mesure : l'adresse d'une page de l'application
  // partirait chez Meta. Sans le second, il écarte toute vue de page après la première (comportement par défaut), alors que
  // nous les envoyons nous-mêmes, une par page publique visitée.
  fbq.disablePushState = true;
  fbq.allowDuplicatePageViews = true;
  window.fbq = fbq;
  window._fbq = fbq;

  const script = document.createElement("script");
  script.async = true;
  script.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(script);

  // Avant « init » : sur une page de l'application, rien ne doit partir, pas même les mesures automatiques.
  reglerMesurePour(chemin);
  // Coupe les mesures automatiques du pixel (clics sur les boutons avec leur texte et leurs classes, métadonnées de page) : seuls
  // les événements que notre code envoie sont voulus. Doit précéder « init » (documentation de Meta, « Automatic Configuration »).
  window.fbq("set", "autoConfig", false, id);
  window.fbq("init", id);
  if (estPagePublique(chemin)) {
    window.fbq("track", "PageView");
    dernierePageVue = chemin;
  }
}

/**
 * Événements de conversion envoyés au pixel Meta, avec les noms STANDARD de Meta (reconnus tels quels pour optimiser la
 * diffusion des annonces vers les inscriptions). Aucun ne porte de donnée personnelle : ni e-mail, ni nom, ni téléphone,
 * ni identifiant de compte.
 */
export type EvenementMeta = "CompleteRegistration";

/**
 * Signale une conversion au pixel Meta — sans effet tant que le visiteur n'a pas accepté la publicité (script non chargé),
 * et jamais depuis une page de l'application (la mesure y est coupée). L'inscription se fait sur une page publique.
 */
export function trackMetaEvent(nom: EvenementMeta, chemin: string = window.location.pathname): void {
  if (!chargee || !window.fbq) return;
  reglerMesurePour(chemin);
  if (!estPagePublique(chemin)) return;
  window.fbq("track", nom);
}

/** Réservé aux tests : remet l'état interne à zéro entre deux cas. */
export function _resetMetaPixelStateForTests(): void {
  chargee = false;
  dernierePageVue = null;
}

/**
 * Signale une vue de page au pixel Meta — sans effet tant que loadMetaPixel() n'a pas chargé le script, et jamais pour
 * une page de l'application (la mesure est alors coupée pour toute la page).
 */
export function trackMetaPageView(chemin: string = window.location.pathname): void {
  if (!chargee || !window.fbq) return;
  reglerMesurePour(chemin);
  if (!estPagePublique(chemin)) {
    // Quitter le site public : revenir ensuite sur la même page doit compter comme une nouvelle visite.
    dernierePageVue = null;
    return;
  }
  if (chemin === dernierePageVue) return;
  dernierePageVue = chemin;
  window.fbq("track", "PageView");
}
