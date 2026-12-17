import { Building2, ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { fileUrl } from "../api/client";

interface Props {
  /** Photos de l'annonce, la principale d'abord. */
  photos: string[];
  /** Texte alternatif de base : le titre de l'annonce. */
  titre: string;
  /** Posé par-dessus l'image (par exemple le badge « à la une »). */
  children?: React.ReactNode;
}

/**
 * Les photos d'une annonce sur sa page de la vitrine : une grande image, des flèches, un compteur et des vignettes.
 * Avec une seule photo (ou aucune), elle se réduit à l'image seule, comme avant. L'image affichée est demandée en priorité : c'est
 * la première chose que voit le visiteur ; les vignettes, elles, ne se chargent qu'à la demande.
 */
export default function GaleriePhotos({ photos, titre, children }: Props) {
  const { t } = useTranslation();
  const [choisie, setChoisie] = useState(0);
  // Si la liste change (autre annonce), on revient à la première photo plutôt que de sortir de la liste.
  const index = choisie < photos.length ? choisie : 0;
  const plusieurs = photos.length > 1;

  const aller = (cible: number) => setChoisie((cible + photos.length) % photos.length);

  return (
    <div className="border-b border-slate-300">
      <div
        className="relative h-64 bg-slate-100 sm:h-96"
        tabIndex={plusieurs ? 0 : undefined}
        onKeyDown={(e) => {
          if (!plusieurs) return;
          if (e.key === "ArrowLeft") aller(index - 1);
          else if (e.key === "ArrowRight") aller(index + 1);
        }}
        aria-roledescription={plusieurs ? t("vitrine.gallery.roleDescription") : undefined}
        aria-label={plusieurs ? t("vitrine.gallery.label", { title: titre }) : undefined}
      >
        {photos.length > 0 ? (
          <img
            key={photos[index]}
            src={fileUrl(photos[index]) ?? undefined}
            alt={plusieurs ? t("vitrine.gallery.photoOf", { title: titre, n: index + 1, total: photos.length }) : titre}
            decoding="async"
            fetchPriority="high"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="bande-motif absolute inset-0 flex items-center justify-center opacity-25" aria-hidden="true">
            <Building2 size={56} strokeWidth={1.5} className="text-ink-900" />
          </div>
        )}
        {children}
        {plusieurs && (
          <>
            <button
              type="button"
              onClick={() => aller(index - 1)}
              aria-label={t("vitrine.gallery.previous")}
              className="absolute left-2 top-1/2 inline-flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center bg-white/90 text-slate-900 transition-colors hover:bg-white hover:text-orange-700"
            >
              <ChevronLeft size={20} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => aller(index + 1)}
              aria-label={t("vitrine.gallery.next")}
              className="absolute right-2 top-1/2 inline-flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center bg-white/90 text-slate-900 transition-colors hover:bg-white hover:text-orange-700"
            >
              <ChevronRight size={20} aria-hidden="true" />
            </button>
            <p className="absolute bottom-2 right-2 bg-ink-900/80 px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-white" aria-hidden="true">
              {index + 1} / {photos.length}
            </p>
          </>
        )}
      </div>
      {plusieurs && (
        <ul className="flex gap-2 overflow-x-auto bg-white p-2">
          {photos.map((photo, i) => (
            <li key={photo} className="shrink-0">
              <button
                type="button"
                onClick={() => setChoisie(i)}
                aria-label={t("vitrine.gallery.show", { n: i + 1, total: photos.length })}
                aria-current={i === index ? "true" : undefined}
                className={`block h-14 w-20 cursor-pointer overflow-hidden border-2 ${i === index ? "border-orange-700" : "border-transparent hover:border-slate-400"}`}
              >
                <img src={fileUrl(photo) ?? undefined} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
