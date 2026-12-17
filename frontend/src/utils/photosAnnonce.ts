import { MAX_UPLOAD_SIZE_MB } from "../api/client";

/** De 1 à 5 photos par annonce ; la première est l'image principale (même plafond que le serveur : backend/src/utils/photosAnnonce.ts). */
export const MAX_PHOTOS_ANNONCE = 5;

/** Combien de photos peut-on encore ajouter ? */
export function placesRestantes(nbConservees: number, nbNouvelles: number): number {
  return Math.max(0, MAX_PHOTOS_ANNONCE - nbConservees - nbNouvelles);
}

/** La même liste, l'élément d'index `index` placé en premier (les autres gardent leur ordre). */
export function mettreEnPremier<T>(liste: T[], index: number): T[] {
  if (index <= 0 || index >= liste.length) return liste;
  return [liste[index], ...liste.slice(0, index), ...liste.slice(index + 1)];
}

/**
 * Les nouvelles photos partent toutes dans UNE requête, que Vercel refuse (« 413 ») au-delà d'environ 4,5 Mo : leur total doit tenir
 * dans la limite d'envoi d'un seul fichier. Une photo de téléphone, réduite avant l'envoi, pèse 250 à 400 Ko : cinq photos tiennent.
 */
export function ensembleTropLourd(fichiers: File[], maxMb: number = MAX_UPLOAD_SIZE_MB): boolean {
  return fichiers.reduce((total, f) => total + f.size, 0) > maxMb * 1024 * 1024;
}

/**
 * Les photos à montrer pour une annonce, la principale d'abord. Une annonce sans le champ `photos` (un favori enregistré avant lui,
 * ou une réponse d'un serveur pas encore à jour) retombe sur sa seule image principale.
 */
export function photosAffichees(annonce: { imageUrl?: string | null; photos?: string[] }): string[] {
  if (annonce.photos && annonce.photos.length > 0) return annonce.photos;
  return annonce.imageUrl ? [annonce.imageUrl] : [];
}
