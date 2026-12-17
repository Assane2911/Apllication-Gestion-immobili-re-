import { ImagePlus, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { fileUrl, MAX_UPLOAD_SIZE_MB } from "../api/client";
import { preparerPhoto } from "../utils/fichiers";
import { ensembleTropLourd, MAX_PHOTOS_ANNONCE, mettreEnPremier, placesRestantes } from "../utils/photosAnnonce";

interface Props {
  /** Photos déjà enregistrées qu'on garde, dans l'ordre : la première est l'image principale. */
  conservees: string[];
  /** Photos choisies et pas encore envoyées, ajoutées APRÈS les photos conservées. */
  nouvelles: File[];
  onChange: (conservees: string[], nouvelles: File[]) => void;
  /** Message d'erreur à afficher par la page (ou `null` pour l'effacer). */
  onErreur: (message: string | null) => void;
  disabled?: boolean;
}

type Vignette = { cle: string; src: string; nouvelle: boolean };

/**
 * Les photos d'une annonce : de 1 à 5, la première est l'image principale.
 *
 * L'ordre suit celui du serveur : d'abord les photos déjà enregistrées (dans l'ordre voulu), puis les nouvelles. Une photo
 * enregistrée peut donc devenir la principale ; une nouvelle ne le peut que si l'annonce n'a encore aucune photo enregistrée.
 */
export default function ChampPhotosAnnonce({ conservees, nouvelles, onChange, onErreur, disabled = false }: Props) {
  const { t } = useTranslation();
  const entree = useRef<HTMLInputElement>(null);

  // Une adresse locale par photo choisie, libérée dès qu'elle n'est plus affichée (absente là où le navigateur ne sait pas la fabriquer).
  const apercus = useMemo(() => nouvelles.map((f) => (typeof URL.createObjectURL === "function" ? URL.createObjectURL(f) : "")), [nouvelles]);
  useEffect(() => () => apercus.forEach((url) => url && URL.revokeObjectURL(url)), [apercus]);

  const vignettes: Vignette[] = [
    ...conservees.map((url) => ({ cle: url, src: fileUrl(url) ?? url, nouvelle: false })),
    ...nouvelles.map((f, i) => ({ cle: `${f.name}-${f.size}-${f.lastModified}-${i}`, src: apercus[i], nouvelle: true })),
  ];
  const places = placesRestantes(conservees.length, nouvelles.length);

  async function ajouter(e: React.ChangeEvent<HTMLInputElement>) {
    const choisies = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (choisies.length === 0) return;
    onErreur(null);

    const retenues = choisies.slice(0, places);
    const pretes = await Promise.all(retenues.map((f) => preparerPhoto(f)));
    if (pretes.some((f) => f === null)) {
      onErreur(t("common.errors.fileTooLarge", { maxMb: MAX_UPLOAD_SIZE_MB }));
      return;
    }
    const ajoutees = pretes as File[];
    const toutes = [...nouvelles, ...ajoutees];
    if (ensembleTropLourd(toutes)) {
      onErreur(t("manager.listings.photos.tooHeavy", { maxMb: MAX_UPLOAD_SIZE_MB }));
      return;
    }
    onChange(conservees, toutes);
    if (choisies.length > retenues.length) onErreur(t("manager.listings.photos.tooMany", { max: MAX_PHOTOS_ANNONCE }));
  }

  function retirer(index: number) {
    onErreur(null);
    if (index < conservees.length) onChange(conservees.filter((_, i) => i !== index), nouvelles);
    else onChange(conservees, nouvelles.filter((_, i) => i !== index - conservees.length));
  }

  function mettrePrincipale(index: number) {
    if (index < conservees.length) onChange(mettreEnPremier(conservees, index), nouvelles);
    else if (conservees.length === 0) onChange(conservees, mettreEnPremier(nouvelles, index));
  }

  const peutEtrePrincipale = (index: number) => index > 0 && (index < conservees.length || conservees.length === 0);

  return (
    <fieldset className="md:col-span-2">
      <legend className="mb-1 block font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-600">
        {t("manager.listings.photos.label")} · {t("manager.listings.photos.counter", { count: vignettes.length, max: MAX_PHOTOS_ANNONCE })}
      </legend>
      <p className="mb-2 text-xs text-slate-600">{t("manager.listings.photos.hint")}</p>

      {vignettes.length > 0 && (
        <ul className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5">
          {vignettes.map((v, index) => (
            <li key={v.cle} className="border border-slate-300 bg-white">
              <div className="relative aspect-[4/3] bg-slate-100">
                <img src={v.src} loading="lazy" decoding="async" alt={t("manager.listings.photos.alt", { n: index + 1, total: vignettes.length })} className="h-full w-full object-cover" />
                {index === 0 && (
                  <span className="absolute left-1 top-1 inline-flex items-center gap-1 bg-orange-700 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-white">
                    <Star className="size-3" aria-hidden="true" />
                    {t("manager.listings.photos.main")}
                  </span>
                )}
                {v.nouvelle && (
                  <span className="absolute bottom-1 left-1 bg-ink-900/80 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-white">
                    {t("manager.listings.photos.unsaved")}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => retirer(index)}
                  disabled={disabled}
                  aria-label={t("manager.listings.photos.remove", { n: index + 1 })}
                  className="absolute right-1 top-1 inline-flex size-6 cursor-pointer items-center justify-center bg-white/90 text-slate-800 hover:bg-white disabled:opacity-60"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
              {peutEtrePrincipale(index) && (
                <button
                  type="button"
                  onClick={() => mettrePrincipale(index)}
                  disabled={disabled}
                  className="w-full cursor-pointer border-t border-slate-300 px-2 py-1 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                >
                  {t("manager.listings.photos.makeMain")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {places > 0 ? (
        <>
          <button
            type="button"
            onClick={() => entree.current?.click()}
            disabled={disabled}
            className="inline-flex cursor-pointer items-center gap-2 border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:border-orange-700 hover:text-orange-700 disabled:opacity-60"
          >
            <ImagePlus className="size-4" aria-hidden="true" />
            {t("manager.listings.photos.add")}
          </button>
          <input
            ref={entree}
            id="listing-photos"
            type="file"
            accept="image/*"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-label={t("manager.listings.photos.add")}
            disabled={disabled}
            onChange={(e) => void ajouter(e)}
          />
        </>
      ) : (
        <p className="text-xs font-medium text-slate-700">{t("manager.listings.photos.full", { max: MAX_PHOTOS_ANNONCE })}</p>
      )}
    </fieldset>
  );
}
