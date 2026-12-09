import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Les tests vérifient chaque règle isolément ; ils ne disent pas que l'enchaînement d'une agence fonctionne quand tout est
 * branché. `backend/scripts/verifier-parcours.js` joue ce parcours par de vraies requêtes HTTP sur le backend compilé
 * (inscription, confirmation par e-mail, connexion, bien, locataire, bail, encaissement, quittance PDF, isolation entre
 * agences), et la CI le lance dans le job de démarrage réel.
 *
 * Ce garde-fou vérifie que le pas existe, qu'il ne peut pas toucher de vraies données et que le script garde ses étapes ;
 * il est ignoré si le dépôt n'est pas complet.
 */
const RACINE = join(__dirname, "../../..");
const dispo = existsSync(join(RACINE, ".github/workflows/ci.yml")) && existsSync(join(RACINE, "backend/scripts/verifier-parcours.js"));

const ci = () => readFileSync(join(RACINE, ".github/workflows/ci.yml"), "utf8");
const script = () => readFileSync(join(RACINE, "backend/scripts/verifier-parcours.js"), "utf8");
const jobDemarrage = () => {
  const texte = ci();
  const debut = texte.indexOf("  demarrage:");
  const fin = texte.indexOf("\n  frontend:", debut);
  return texte.slice(debut, fin === -1 ? undefined : fin);
};

describe.skipIf(!dispo)("parcours complet d'une agence en CI", () => {
  it("la CI le lance dans le job de démarrage réel, sur le backend compilé sans dépendances de développement", () => {
    const job = jobDemarrage();
    expect(job).toContain("scripts/verifier-parcours.js");
    expect(job.indexOf("verifier-parcours.js")).toBeGreaterThan(job.indexOf("npm prune --omit=dev"));
    expect(job.indexOf("verifier-parcours.js")).toBeGreaterThan(job.indexOf("npm run build"));
  });

  it("il travaille sur une base en mémoire et ne peut pas envoyer de vrai e-mail", () => {
    const s = script();
    expect(s).toMatch(/process\.env\.DATABASE_URL = ""/);
    expect(s).toMatch(/process\.env\.LOCAL_DB_MEMOIRE = "1"/);
    expect(s).toMatch(/emailService\.sendEmail = /);
    expect(s).not.toMatch(/SMTP_/);
  });

  it("il garde toutes les étapes du parcours et échoue (code 1) à la première qui casse", () => {
    const s = script();
    for (const morceau of [
      "/api/auth/register",
      "/api/auth/verify-email",
      "/api/auth/login",
      "/api/properties",
      "/api/tenants",
      "/api/contracts",
      "/mark-paid",
      "%PDF-",
      "Une autre agence ne voit ni le bien ni le locataire",
    ]) {
      expect(s).toContain(morceau);
    }
    expect(s).toMatch(/process\.exit\(1\)/);
  });

  it("DEPLOYMENT.md le décrit", () => {
    const guide = readFileSync(join(RACINE, "DEPLOYMENT.md"), "utf8");
    expect(guide).toMatch(/verifier-parcours\.js/);
    expect(guide).toMatch(/Parcours complet d'une agence/);
  });
});
