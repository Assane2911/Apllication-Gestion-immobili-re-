import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import GaleriePhotos from "./GaleriePhotos";

const PHOTOS = ["http://s.test/a.jpg", "http://s.test/b.jpg", "http://s.test/c.jpg"];
const affichee = () => screen.getAllByRole("img").find((i) => i.getAttribute("alt")?.includes("Villa Ngor"))!;

describe("GaleriePhotos", () => {
  it("affiche la première photo, un compteur, et un bouton par photo", () => {
    render(<GaleriePhotos photos={PHOTOS} titre="Villa Ngor" />);

    expect(affichee()).toHaveAttribute("src", PHOTOS[0]);
    expect(affichee()).toHaveAttribute("alt", "Villa Ngor — photo 1 sur 3");
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Afficher la photo/ })).toHaveLength(3);
  });

  it("les flèches font défiler les photos, en boucle", async () => {
    const user = userEvent.setup();
    render(<GaleriePhotos photos={PHOTOS} titre="Villa Ngor" />);

    await user.click(screen.getByRole("button", { name: "Photo suivante" }));
    expect(affichee()).toHaveAttribute("src", PHOTOS[1]);
    await user.click(screen.getByRole("button", { name: "Photo précédente" }));
    await user.click(screen.getByRole("button", { name: "Photo précédente" }));
    expect(affichee()).toHaveAttribute("src", PHOTOS[2]);
    await user.click(screen.getByRole("button", { name: "Photo suivante" }));
    expect(affichee()).toHaveAttribute("src", PHOTOS[0]);
  });

  it("une vignette affiche sa photo et se signale comme courante ; le clavier (flèches) fonctionne aussi", async () => {
    const user = userEvent.setup();
    render(<GaleriePhotos photos={PHOTOS} titre="Villa Ngor" />);

    await user.click(screen.getByRole("button", { name: "Afficher la photo 3 sur 3" }));
    expect(affichee()).toHaveAttribute("src", PHOTOS[2]);
    expect(screen.getByRole("button", { name: "Afficher la photo 3 sur 3" })).toHaveAttribute("aria-current", "true");

    screen.getByLabelText("Photos de l'annonce « Villa Ngor »").focus();
    await user.keyboard("{ArrowRight}");
    expect(affichee()).toHaveAttribute("src", PHOTOS[0]);
    await user.keyboard("{ArrowLeft}");
    expect(affichee()).toHaveAttribute("src", PHOTOS[2]);
  });

  it("avec une seule photo : l'image seule, sans flèche, compteur ni vignette", () => {
    render(<GaleriePhotos photos={[PHOTOS[0]]} titre="Villa Ngor" />);

    expect(affichee()).toHaveAttribute("alt", "Villa Ngor");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/ \/ /)).not.toBeInTheDocument();
  });

  it("sans photo : un fond d'illustration, aucune image, et le contenu superposé (badge) reste affiché", () => {
    render(
      <GaleriePhotos photos={[]} titre="Villa Ngor">
        <span>À la une</span>
      </GaleriePhotos>
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("À la une")).toBeInTheDocument();
  });
});
