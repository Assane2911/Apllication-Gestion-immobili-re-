import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import ChampPhotosAnnonce from "./ChampPhotosAnnonce";

const A = "http://s.test/a.jpg";
const B = "http://s.test/b.jpg";
const photo = (nom: string, octets = 1000) => new File([new Uint8Array(octets)], nom, { type: "image/jpeg" });

/** Le champ branché sur un état, comme dans le formulaire : on lit ce que la page recevrait. */
function Banc({ conservees = [], nouvelles = [], onErreur }: { conservees?: string[]; nouvelles?: File[]; onErreur: (m: string | null) => void }) {
  const [c, setC] = useState(conservees);
  const [n, setN] = useState(nouvelles);
  return (
    <>
      <ChampPhotosAnnonce conservees={c} nouvelles={n} onChange={(a, b) => (setC(a), setN(b))} onErreur={onErreur} />
      <output data-testid="etat">{JSON.stringify({ conservees: c, nouvelles: n.map((f) => f.name) })}</output>
    </>
  );
}
const etat = () => JSON.parse(screen.getByTestId("etat").textContent ?? "{}") as { conservees: string[]; nouvelles: string[] };
const entree = () => document.getElementById("listing-photos") as HTMLInputElement;

describe("ChampPhotosAnnonce", () => {
  it("affiche le compteur, marque la première photo « Principale » et propose d'ajouter", () => {
    render(<Banc conservees={[A, B]} onErreur={vi.fn()} />);

    expect(screen.getByText(/2 sur 5/)).toBeInTheDocument();
    expect(screen.getAllByText("Principale")).toHaveLength(1);
    expect(screen.getAllByRole("img")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Ajouter des photos" })).toBeInTheDocument();
  });

  it("met une photo enregistrée en principale, et retire une photo", async () => {
    const user = userEvent.setup();
    render(<Banc conservees={[A, B]} onErreur={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Mettre en principale" }));
    expect(etat().conservees).toEqual([B, A]);

    await user.click(screen.getByRole("button", { name: "Retirer la photo 1" }));
    expect(etat().conservees).toEqual([A]);
  });

  it("ajoute plusieurs photos d'un coup, dans l'ordre choisi", async () => {
    const user = userEvent.setup();
    render(<Banc onErreur={vi.fn()} />);

    await user.upload(entree(), [photo("1.jpg"), photo("2.jpg"), photo("3.jpg")]);

    await waitFor(() => expect(etat().nouvelles).toEqual(["1.jpg", "2.jpg", "3.jpg"]));
    expect(screen.getByText(/3 sur 5/)).toBeInTheDocument();
  });

  it("une nouvelle photo ne peut être mise en principale que si l'annonce n'a aucune photo enregistrée", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Banc nouvelles={[photo("1.jpg"), photo("2.jpg")]} onErreur={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Mettre en principale" }));
    expect(etat().nouvelles).toEqual(["2.jpg", "1.jpg"]);
    unmount();

    render(<Banc conservees={[A]} nouvelles={[photo("1.jpg")]} onErreur={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Mettre en principale" })).not.toBeInTheDocument();
  });

  it("n'ajoute que ce qui reste de place (5 au plus, photos conservées comprises) et le dit", async () => {
    const user = userEvent.setup();
    const onErreur = vi.fn();
    render(<Banc conservees={[A, B, "http://s.test/c.jpg"]} onErreur={onErreur} />);

    await user.upload(entree(), [photo("1.jpg"), photo("2.jpg"), photo("3.jpg")]);

    await waitFor(() => expect(etat().nouvelles).toEqual(["1.jpg", "2.jpg"]));
    expect(onErreur).toHaveBeenLastCalledWith(expect.stringContaining("5 photos au plus"));
    // Plus de place : le bouton d'ajout laisse la place à un message.
    expect(screen.queryByRole("button", { name: "Ajouter des photos" })).not.toBeInTheDocument();
    expect(screen.getByText(/5 photos au maximum/)).toBeInTheDocument();
  });

  it("refuse un ensemble de nouvelles photos de plus de 4 Mo au total, sans rien ajouter", async () => {
    const user = userEvent.setup();
    const onErreur = vi.fn();
    render(<Banc onErreur={onErreur} />);

    await user.upload(entree(), [photo("1.jpg", 3 * 1024 * 1024), photo("2.jpg", 3 * 1024 * 1024)]);

    await waitFor(() => expect(onErreur).toHaveBeenLastCalledWith(expect.stringContaining("trop lourd ensemble")));
    expect(etat().nouvelles).toEqual([]);
  });

  it("une photo seule trop volumineuse (non réductible) est refusée avec le message habituel", async () => {
    const onErreur = vi.fn();
    render(<Banc onErreur={onErreur} />);
    const gif = new File([new Uint8Array(5 * 1024 * 1024)], "g.gif", { type: "image/gif" });

    fireEvent.change(entree(), { target: { files: [gif] } });

    await waitFor(() => expect(onErreur).toHaveBeenLastCalledWith(expect.stringContaining("trop volumineux")));
    expect(etat().nouvelles).toEqual([]);
  });
});
