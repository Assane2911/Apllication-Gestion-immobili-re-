import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * L'ancien logo (une icône sombre en dégradé bleu et violet) a été remplacé par la marque actuelle : la maison qui abrite un P, en
 * trait bleu de plan avec une cheminée orange (composant Logo.tsx, `design/logo-marque.svg`). Il ne doit pas revenir, sous aucun nom
 * de fichier : on reconnaît ses fichiers à leur empreinte (sha256), pas à leur nom, qu'un copier-coller changerait.
 */
const RACINE = join(__dirname, "..");

const EMPREINTES_ANCIEN_LOGO = new Set([
  "00399c07dfbe5c0daf4f542cc1511301b9e1843013c739efacfa368e6e9a1cd0", // public/app-icon.png (256 px)
  "8840028be5d0165b40b38dc2c398d67b46568257129bb67e162ab17dd2417a1f", // design/app-icon-1024.png
  "c20f8e1f45369029b5d469e97e998092b1283f25b555e348412b0385cc15bcbc", // public/brand/logo-full-lockup.png
]);

function fichiers(dossier: string): string[] {
  return readdirSync(dossier).flatMap((nom) => {
    const chemin = join(dossier, nom);
    return statSync(chemin).isDirectory() ? fichiers(chemin) : [chemin];
  });
}

describe("l'ancien logo ne revient pas", () => {
  it("aucun fichier de public/ ou de design/ n'a le contenu de l'ancien logo", () => {
    const presents = [...fichiers(join(RACINE, "public")), ...fichiers(join(RACINE, "design"))]
      .filter((chemin) => EMPREINTES_ANCIEN_LOGO.has(createHash("sha256").update(readFileSync(chemin)).digest("hex")))
      .map((chemin) => chemin.replace(RACINE, "frontend"));
    expect(presents).toEqual([]);
  });

  it("l'icône de l'application (onglet, données structurées) existe toujours sous son nom", () => {
    expect(statSync(join(RACINE, "public", "app-icon.png")).size).toBeGreaterThan(0);
  });

  it("la source vectorielle de la marque actuelle est dans design/", () => {
    const svg = readFileSync(join(RACINE, "design", "logo-marque.svg"), "utf8");
    // Mêmes traits et même cheminée que le composant Logo.tsx.
    expect(svg).toContain("M9 31 32 13 53 29");
    expect(svg).toContain('fill="#d9480f"');
  });
});
