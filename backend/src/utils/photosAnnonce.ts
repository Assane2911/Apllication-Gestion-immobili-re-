/**
 * Photos d'une annonce de la vitrine : de 1 à 5, la première étant l'image principale.
 *
 * Stockage : la première photo reste dans `image_url` (la carte de la vitrine, le plan du site, les données structurées pour
 * Google et l'écran d'administration la lisent déjà ; aucun n'a à changer), les suivantes dans `additional_photos` (tableau JSON
 * d'adresses, comme les signalements d'incident). `photos` est la liste complète, dans l'ordre d'affichage : c'est ce que les
 * réponses de l'API exposent, jamais le champ JSON brut.
 */
export const MAX_PHOTOS_PAR_ANNONCE = 5;

/** Adresses du tableau JSON `additional_photos`, ou une liste vide si le champ est vide ou illisible. */
export function lirePhotosSupplementaires(valeur: string | null | undefined): string[] {
  if (!valeur) return [];
  try {
    const adresses = JSON.parse(valeur);
    return Array.isArray(adresses) ? adresses.filter((a): a is string => typeof a === "string" && a.length > 0) : [];
  } catch {
    return [];
  }
}

/** Toutes les photos de l'annonce, la principale d'abord. */
export function photosDeLAnnonce(annonce: { imageUrl: string | null; additionalPhotos?: string | null }): string[] {
  return [...(annonce.imageUrl ? [annonce.imageUrl] : []), ...lirePhotosSupplementaires(annonce.additionalPhotos)];
}

/** Répartit la liste complète entre les deux colonnes : la première dans `image_url`, le reste dans `additional_photos`. */
export function repartirPhotos(photos: string[]): { imageUrl: string | null; additionalPhotos: string | null } {
  return { imageUrl: photos[0] ?? null, additionalPhotos: photos.length > 1 ? JSON.stringify(photos.slice(1)) : null };
}

/** L'annonce telle que l'API la renvoie : `photos` (liste complète) à la place du champ JSON brut. */
export function avecPhotos<T extends { imageUrl: string | null; additionalPhotos?: string | null }>(
  annonce: T
): Omit<T, "additionalPhotos"> & { photos: string[] } {
  const { additionalPhotos: _brut, ...reste } = annonce;
  return { ...reste, photos: photosDeLAnnonce(annonce) };
}
