/**
 * Reconnaît un robot (moteur de recherche, aperçu de lien, outil de mesure) à son identifiant de navigateur.
 *
 * Pourquoi : quand un lien du site est partagé (Facebook, WhatsApp…), le robot de la plateforme charge la page et n'exécute pas
 * correctement tous ses fichiers. Sentry enregistrait alors une « erreur » qui n'en est pas une (« Failed to fetch dynamically
 * imported module », jamais un visiteur). Plus le site est partagé, plus ce bruit gonfle et noie les vraies alertes.
 *
 * Liste de noms connus plutôt qu'un simple « bot » : certains téléphones Android se disent « CUBOT » ou « Robot » dans leur
 * identifiant, et un vrai visiteur ne doit jamais être écarté.
 */
const ROBOTS_CONNUS = [
  "googlebot",
  "adsbot",
  "bingbot",
  "applebot",
  "yandexbot",
  "baiduspider",
  "duckduckbot",
  "facebookexternalhit",
  "meta-webindexer",
  "meta-externalagent",
  "meta-externalfetcher",
  "whatsapp",
  "twitterbot",
  "linkedinbot",
  "slackbot",
  "telegrambot",
  "discordbot",
  "pinterestbot",
  "semrushbot",
  "ahrefsbot",
  "petalbot",
  "gptbot",
  "claudebot",
  "bytespider",
  "headlesschrome",
  "chrome-lighthouse",
  "pagespeed",
  "spider",
  "crawler",
  "slurp",
];

const MOTIF_ROBOTS = new RegExp(ROBOTS_CONNUS.join("|"), "i");

export function estUnRobot(userAgent: string | undefined | null): boolean {
  return typeof userAgent === "string" && MOTIF_ROBOTS.test(userAgent);
}
