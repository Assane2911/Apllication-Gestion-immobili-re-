import { chargerCompteEncaissant, type CompteAgenceEncaissant } from "./comptePaiementAgence.service";
import { moyensDePaiementDisponibles } from "./payment.service";

/** Moyens de paiement en ligne qu'un e-mail au locataire peut citer. */
export type MoyenEnLigne = "PAYDUNYA" | "STRIPE";

/**
 * Prépare la lecture des moyens de paiement en ligne réellement ouverts pour un loyer, à citer dans les e-mails au locataire.
 *
 * La liste vient de la même règle que l'espace locataire (moyensDePaiementDisponibles) : un e-mail ne promet donc pas un
 * paiement que la page refuserait. Le compte de chaque agence n'est lu qu'une fois par exécution.
 *
 * Ne lève jamais : une lecture en échec donne une liste vide (« adressez-vous à votre agence »), sans empêcher l'envoi.
 */
export function lecteurMoyensLoyer(): (managerId: string, devise: string) => Promise<MoyenEnLigne[]> {
  const comptes = new Map<string, Promise<CompteAgenceEncaissant | null>>();
  return async (managerId, devise) => {
    try {
      let compte = comptes.get(managerId);
      if (!compte) {
        compte = chargerCompteEncaissant(managerId);
        comptes.set(managerId, compte);
      }
      const disponibles: string[] = moyensDePaiementDisponibles(devise.toUpperCase(), "LOYER", await compte);
      return (["PAYDUNYA", "STRIPE"] as const).filter((moyen) => disponibles.includes(moyen));
    } catch (err) {
      console.error(`[paiement] Moyens de paiement du loyer illisibles pour l'agence ${managerId} :`, err);
      return [];
    }
  };
}
