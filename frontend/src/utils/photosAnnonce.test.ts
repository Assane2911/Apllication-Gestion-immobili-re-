import { describe, expect, it } from "vitest";
import { ensembleTropLourd, MAX_PHOTOS_ANNONCE, mettreEnPremier, photosAffichees, placesRestantes } from "./photosAnnonce";

const fichier = (octets: number) => new File([new Uint8Array(octets)], "p.jpg", { type: "image/jpeg" });

describe("photos d'une annonce", () => {
  it("le plafond est de 5, comme au serveur", () => {
    expect(MAX_PHOTOS_ANNONCE).toBe(5);
  });

  it.each([
    [0, 0, 5],
    [2, 1, 2],
    [3, 2, 0],
    [4, 3, 0],
  ])("%i conservées + %i nouvelles : il reste %i places", (conservees, nouvelles, reste) => {
    expect(placesRestantes(conservees, nouvelles)).toBe(reste);
  });

  it("met la photo choisie en premier sans changer l'ordre des autres", () => {
    expect(mettreEnPremier(["a", "b", "c", "d"], 2)).toEqual(["c", "a", "b", "d"]);
    expect(mettreEnPremier(["a", "b", "c"], 1)).toEqual(["b", "a", "c"]);
  });

  it("ne change rien quand la photo est déjà la première ou que l'index n'existe pas", () => {
    const liste = ["a", "b"];
    expect(mettreEnPremier(liste, 0)).toBe(liste);
    expect(mettreEnPremier(liste, 5)).toBe(liste);
    expect(mettreEnPremier(liste, -1)).toBe(liste);
  });

  it("ne modifie pas la liste d'origine", () => {
    const liste = ["a", "b", "c"];
    mettreEnPremier(liste, 2);
    expect(liste).toEqual(["a", "b", "c"]);
  });

  it("l'ensemble est trop lourd au-delà de 4 Mo au total, pas avant (à l'octet près)", () => {
    const MO = 1024 * 1024;
    expect(ensembleTropLourd([fichier(2 * MO), fichier(2 * MO)])).toBe(false);
    expect(ensembleTropLourd([fichier(2 * MO), fichier(2 * MO + 1)])).toBe(true);
    expect(ensembleTropLourd([])).toBe(false);
  });

  describe("photosAffichees", () => {
    it("renvoie la liste complète quand l'annonce en a une", () => {
      expect(photosAffichees({ imageUrl: "a", photos: ["a", "b"] })).toEqual(["a", "b"]);
    });
    it("retombe sur la seule image principale sans le champ `photos` (favori ancien) ou avec une liste vide", () => {
      expect(photosAffichees({ imageUrl: "a" })).toEqual(["a"]);
      expect(photosAffichees({ imageUrl: "a", photos: [] })).toEqual(["a"]);
    });
    it("renvoie une liste vide pour une annonce sans photo", () => {
      expect(photosAffichees({ imageUrl: null })).toEqual([]);
      expect(photosAffichees({})).toEqual([]);
    });
  });
});
