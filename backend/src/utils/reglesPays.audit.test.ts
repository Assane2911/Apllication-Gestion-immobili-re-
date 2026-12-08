import { describe, expect, it } from "vitest";
import { delaiMiseEnDemeureParDefaut, mentionMiseEnDemeure } from "./reglesPays";

// Audit par sabotage de reglesPays.ts : délai et mention EXACTS de chaque pays (les tests existants n'en vérifient que des
// extraits), comportement neutre ailleurs.
const ATTENDUS: Record<string, { delai: number; mention: string }> = {
  FR: { delai: 8, mention: "En France, la clause résolutoire d'un bail d'habitation ne produit effet que six semaines après un commandement de payer demeuré infructueux (loi n° 89-462 du 6 juillet 1989, article 24). Le présent courrier ne remplace pas ce commandement." },
  BJ: { delai: 30, mention: "Au Bénin, le locataire est tenu de payer dans le mois qui suit la mise en demeure ; à défaut, le bailleur peut saisir le président du tribunal compétent en référé (loi n° 2022-30 du 20 décembre 2022, articles 75 et 76)." },
  BF: { delai: 15, mention: "Au Burkina Faso, le non-paiement du loyer donne lieu à un commandement de payer, qui laisse au locataire un délai d'au moins quinze jours à compter de sa notification (loi n° 103-2015/CNT portant bail d'habitation privée, articles 28 à 30). Le présent courrier ne remplace pas ce commandement." },
  SN: { delai: 30, mention: "Au Sénégal, la résiliation d'un bail d'habitation pour défaut de paiement suppose une mise en demeure de trente jours faite par acte extrajudiciaire (Code des obligations civiles et commerciales, article 571). Le présent courrier ne remplace pas cet acte." },
};

describe("règles de mise en demeure par pays", () => {
  it("chaque pays a son délai et sa mention exacts", () => {
    expect(Object.keys(ATTENDUS).sort()).toEqual(["BF", "BJ", "FR", "SN"]);
    for (const [pays, { delai, mention }] of Object.entries(ATTENDUS)) {
      expect(delaiMiseEnDemeureParDefaut(pays), pays).toBe(delai);
      expect(mentionMiseEnDemeure(pays), pays).toBe(mention);
    }
  });

  it("un pays sans règle, absent ou écrit en minuscules garde le comportement neutre : 8 jours, aucune mention", () => {
    for (const pays of ["CI", "TG", "XX", "sn", "fr", "", null, undefined]) {
      expect(delaiMiseEnDemeureParDefaut(pays), String(pays)).toBe(8);
      expect(mentionMiseEnDemeure(pays), String(pays)).toBeNull();
    }
  });
});
