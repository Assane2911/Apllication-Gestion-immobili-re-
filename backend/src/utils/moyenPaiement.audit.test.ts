import { describe, expect, it } from "vitest";
import type { Langue } from "./langue";
import { libelleMoyenPaiement } from "./moyenPaiement";

// Audit par sabotage de moyenPaiement.ts : les 32 libellés (8 moyens, 4 langues), « non précisé » par langue, langue par
// défaut, valeur inconnue conservée.
const ATTENDUS: Record<Langue, Record<string, string>> = {
  fr: {
    BANK_TRANSFER: "Virement bancaire",
    STRIPE: "Carte bancaire (en ligne)",
    PAYDUNYA: "Mobile Money / carte (en ligne)",
    DEMO: "Paiement de démonstration",
    CASH: "Espèces",
    CHEQUE: "Chèque",
    MOBILE_MONEY: "Mobile Money",
    OTHER: "Autre moyen",
  },
  en: {
    BANK_TRANSFER: "Bank transfer",
    STRIPE: "Bank card (online)",
    PAYDUNYA: "Mobile Money / card (online)",
    DEMO: "Demo payment",
    CASH: "Cash",
    CHEQUE: "Cheque",
    MOBILE_MONEY: "Mobile Money",
    OTHER: "Other method",
  },
  es: {
    BANK_TRANSFER: "Transferencia bancaria",
    STRIPE: "Tarjeta bancaria (en línea)",
    PAYDUNYA: "Mobile Money / tarjeta (en línea)",
    DEMO: "Pago de demostración",
    CASH: "Efectivo",
    CHEQUE: "Cheque",
    MOBILE_MONEY: "Mobile Money",
    OTHER: "Otro medio",
  },
  pt: {
    BANK_TRANSFER: "Transferência bancária",
    STRIPE: "Cartão bancário (online)",
    PAYDUNYA: "Mobile Money / cartão (online)",
    DEMO: "Pagamento de demonstração",
    CASH: "Dinheiro",
    CHEQUE: "Cheque",
    MOBILE_MONEY: "Mobile Money",
    OTHER: "Outro meio",
  },
};

const NON_PRECISE: Record<Langue, string> = { fr: "Non précisé", en: "Not specified", es: "No especificado", pt: "Não especificado" };

describe("libellé d'un moyen de paiement", () => {
  it("chaque moyen a son libellé dans chacune des quatre langues", () => {
    for (const langue of Object.keys(ATTENDUS) as Langue[]) {
      expect(Object.keys(ATTENDUS[langue])).toHaveLength(8);
      for (const [moyen, libelle] of Object.entries(ATTENDUS[langue])) {
        expect(libelleMoyenPaiement(moyen, langue), `${langue} ${moyen}`).toBe(libelle);
      }
    }
  });

  it("sans langue, le français", () => {
    expect(libelleMoyenPaiement("CASH")).toBe("Espèces");
    expect(libelleMoyenPaiement("MOBILE_MONEY")).toBe("Mobile Money");
    expect(libelleMoyenPaiement(null)).toBe("Non précisé");
  });

  it("sans moyen enregistré (null, absent ou vide), « non précisé » dans la langue demandée", () => {
    for (const langue of Object.keys(NON_PRECISE) as Langue[]) {
      expect(libelleMoyenPaiement(null, langue)).toBe(NON_PRECISE[langue]);
      expect(libelleMoyenPaiement(undefined, langue)).toBe(NON_PRECISE[langue]);
      expect(libelleMoyenPaiement("", langue)).toBe(NON_PRECISE[langue]);
    }
  });

  it("une valeur inconnue s'affiche telle quelle, dans toutes les langues", () => {
    for (const langue of Object.keys(NON_PRECISE) as Langue[]) {
      expect(libelleMoyenPaiement("CRYPTO", langue)).toBe("CRYPTO");
    }
    expect(libelleMoyenPaiement("cash", "fr")).toBe("cash"); // la casse compte : seule la valeur de l'énumération est traduite
  });
});
