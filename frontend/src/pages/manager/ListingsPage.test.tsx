import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { AuthProvider } from "../../context/AuthContext";
import { CurrencyProvider } from "../../context/CurrencyContext";
import type { Listing, PaginatedResponse } from "../../types";
import ListingsPage from "./ListingsPage";

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() } };
});

const mockedApi = vi.mocked(api, { deep: true });

function listing(overrides: Partial<Listing> = {}): Listing {
  return {
    id: "list-1",
    type: "RENT",
    title: "Appartement 2 pièces vue mer",
    description: "Bel appartement lumineux proche des commodités.",
    price: 450,
    currency: "EUR",
    pricePeriod: "MONTH",
    surface: 55,
    rooms: 2,
    location: "Dakar, Almadies",
    country: "SN",
    imageUrl: null,
    contactPhone: null,
    contactWhatsapp: null,
    contactEmail: null,
    status: "PUBLISHED",
    featured: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function paginated(items: Listing[]): { data: PaginatedResponse<Listing> } {
  return { data: { items, page: 1, pageSize: 20, total: items.length, totalPages: 1 } };
}

function renderPage() {
  return render(
    <AuthProvider>
      <CurrencyProvider>
        <MemoryRouter>
          <ListingsPage />
        </MemoryRouter>
      </CurrencyProvider>
    </AuthProvider>
  );
}

function formDataEntries(fd: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  fd.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

describe("ListingsPage (manager)", () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    mockedApi.put.mockReset();
    mockedApi.delete.mockReset();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "alert").mockImplementation(() => {});
  });

  it("affiche la liste des annonces avec statut, type et prix", async () => {
    mockedApi.get.mockResolvedValueOnce(paginated([listing()]));
    renderPage();

    await waitFor(() => expect(screen.getByText("Appartement 2 pièces vue mer")).toBeInTheDocument());
    expect(screen.getByText(/Dakar, Almadies/)).toBeInTheDocument();
    expect(screen.getByText("Location")).toBeInTheDocument();
    expect(screen.getByText("Publiée")).toBeInTheDocument();
    expect(screen.getByText(/450 €/)).toBeInTheDocument();
  });

  it("affiche l'état vide avec un bouton d'ajout quand il n'y a aucune annonce", async () => {
    mockedApi.get.mockResolvedValueOnce(paginated([]));
    renderPage();

    await waitFor(() => expect(screen.getByText("Aucune annonce pour l'instant")).toBeInTheDocument());
    expect(screen.getAllByRole("button", { name: "+ Nouvelle annonce" }).length).toBeGreaterThan(0);
  });

  it("affiche une erreur de chargement avec un bouton réessayer", async () => {
    mockedApi.get.mockRejectedValueOnce({
      response: { data: { error: "Erreur serveur" } },
      isAxiosError: true,
    });
    renderPage();

    await waitFor(() => expect(screen.getByText("Erreur serveur")).toBeInTheDocument());

    mockedApi.get.mockResolvedValueOnce(paginated([listing()]));
    await userEvent.setup().click(screen.getByRole("button", { name: "Réessayer" }));
    await waitFor(() => expect(screen.getByText("Appartement 2 pièces vue mer")).toBeInTheDocument());
  });

  it("propose la devise du pays choisi, sans l'imposer", async () => {
    // `data/pays.ts` porte la devise de chaque pays : une annonce à Dakar
    // s'affiche en FCFA sans qu'on ait à y penser. La devise reste modifiable
    // juste à côté — un bien peut être libellé dans une autre monnaie que
    // celle du lieu.
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValue(paginated([]));

    renderPage();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "+ Nouvelle annonce" }).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole("button", { name: "+ Nouvelle annonce" })[0]);

    const devise = screen.getByLabelText("Devise") as HTMLSelectElement;
    expect(devise.tagName).toBe("SELECT");
    expect(devise.value).toBe("EUR");

    await user.selectOptions(screen.getByLabelText("Pays"), "SN");
    expect(devise.value).toBe("XOF");

    await user.selectOptions(devise, "EUR");
    expect(devise.value).toBe("EUR");
  });

  it("propose un prix unique pour un terrain ou une vente, par mois pour une location, sans l'imposer", async () => {
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValue(paginated([]));

    renderPage();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "+ Nouvelle annonce" }).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole("button", { name: "+ Nouvelle annonce" })[0]);

    const type = document.getElementById("listing-type") as HTMLSelectElement;
    const periode = document.getElementById("listing-pricePeriod") as HTMLSelectElement;
    expect(periode.value).toBe("MONTH");
    for (const valeur of ["LAND", "SALE", "PROMOTION"]) {
      await user.selectOptions(type, valeur);
      expect(periode.value).toBe("ONE_TIME");
      await user.selectOptions(type, "RENT");
      expect(periode.value).toBe("MONTH");
    }

    // Un terrain mis en location : le choix du gestionnaire reste.
    await user.selectOptions(type, "LAND");
    await user.selectOptions(periode, "MONTH");
    expect(periode.value).toBe("MONTH");
    // « Autre » garde la période déjà choisie.
    await user.selectOptions(type, "OTHER");
    expect(periode.value).toBe("MONTH");
  });

  it("crée une annonce : envoie un FormData avec les bons champs, y compris featured et l'image", async () => {
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValueOnce(paginated([]));
    mockedApi.post.mockResolvedValueOnce({ data: { id: "list-new" } });
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-new" })]));

    const { container } = renderPage();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "+ Nouvelle annonce" }).length).toBeGreaterThan(0));
    await user.click(screen.getAllByRole("button", { name: "+ Nouvelle annonce" })[0]);

    await user.type(screen.getByLabelText("Titre"), "Studio meublé centre-ville");
    await user.type(screen.getByLabelText("Prix"), "300");
    await user.type(screen.getByLabelText("Localisation"), "Abidjan, Cocody");
    // La devise n'est plus un champ libre mais une liste : choisir la Côte
    // d'Ivoire propose le franc CFA, ce que le test vérifie plus bas.
    await user.selectOptions(screen.getByLabelText("Pays"), "CI");
    await user.click(screen.getByLabelText("Mettre en avant (à la une de la vitrine)"));
    await user.type(screen.getByLabelText("Description"), "Studio calme et sécurisé.");

    const file = new File(["fake-image-content"], "photo.jpg", { type: "image/jpeg" });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, file);

    await user.click(screen.getByRole("button", { name: "Enregistrer" }));

    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const [url, formData] = mockedApi.post.mock.calls[0];
    expect(url).toBe("/listings");
    const entries = formDataEntries(formData as FormData);
    expect(entries.title).toBe("Studio meublé centre-ville");
    expect(entries.price).toBe("300");
    expect(entries.currency).toBe("XOF");
    expect(entries.location).toBe("Abidjan, Cocody");
    expect(entries.country).toBe("CI");
    expect(entries.featured).toBe("true");
    expect(entries.description).toBe("Studio calme et sécurisé.");
    expect((entries.photos as File).name).toBe("photo.jpg");
    // Une création n'a aucune photo existante à conserver : pas de « keep ».
    expect(entries).not.toHaveProperty("keep");

    await waitFor(() => expect(screen.queryByRole("button", { name: "Enregistrer" })).not.toBeInTheDocument());
  });

  it("« Publier » sur un brouillon sans photo ouvre le formulaire avec le message, sans appeler le serveur ; avec une photo, il publie", async () => {
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValueOnce(
      paginated([
        listing({ id: "sans", title: "Brouillon sans photo", status: "DRAFT", photos: [] }),
        listing({ id: "avec", title: "Brouillon avec photo", status: "DRAFT", imageUrl: "http://s.test/a.jpg", photos: ["http://s.test/a.jpg"] }),
      ])
    );
    mockedApi.put.mockResolvedValue({ data: {} });
    mockedApi.get.mockResolvedValue(paginated([]));

    renderPage();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Publier" })).toHaveLength(2));
    const [publierSans, publierAvec] = screen.getAllByRole("button", { name: "Publier" });

    await user.click(publierSans);
    expect(mockedApi.put).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Ajoutez au moins une photo pour publier l'annonce");

    await user.click(publierAvec);
    await waitFor(() => expect(mockedApi.put).toHaveBeenCalledTimes(1));
    expect(mockedApi.put.mock.calls[0][0]).toBe("/listings/avec");
  });

  it("modifie les photos : retirer une photo et en mettre une autre en principale envoie `keep` dans le nouvel ordre", async () => {
    const user = userEvent.setup();
    const photos = ["http://s.test/a.jpg", "http://s.test/b.jpg", "http://s.test/c.jpg"];
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-1", imageUrl: photos[0], photos })]));
    mockedApi.put.mockResolvedValueOnce({ data: {} });
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-1" })]));

    renderPage();
    await waitFor(() => expect(screen.getAllByText("Appartement 2 pièces vue mer").length).toBeGreaterThan(0));
    await user.click(screen.getByRole("button", { name: /Modifier/ }));

    expect(screen.getAllByRole("img", { name: /Photo \d sur 3/ })).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Retirer la photo 2" }));
    await user.click(screen.getByRole("button", { name: "Mettre en principale" }));
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));

    await waitFor(() => expect(mockedApi.put).toHaveBeenCalledTimes(1));
    const entries = formDataEntries(mockedApi.put.mock.calls[0][1] as FormData);
    expect(JSON.parse(entries.keep as string)).toEqual([photos[2], photos[0]]);
    expect(entries).not.toHaveProperty("photos");
  });

  it("modifie une annonce existante : pré-remplit le formulaire et envoie une requête PUT", async () => {
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-1", title: "Appartement 2 pièces vue mer" })]));
    mockedApi.put.mockResolvedValueOnce({ data: {} });
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-1", title: "Appartement rénové vue mer" })]));

    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Modifier" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Modifier" }));

    const titleInput = screen.getByLabelText("Titre") as HTMLInputElement;
    expect(titleInput.value).toBe("Appartement 2 pièces vue mer");
    await user.clear(titleInput);
    await user.type(titleInput, "Appartement rénové vue mer");

    await user.click(screen.getByRole("button", { name: "Enregistrer" }));

    await waitFor(() => expect(mockedApi.put).toHaveBeenCalledTimes(1));
    const [url, formData] = mockedApi.put.mock.calls[0];
    expect(url).toBe("/listings/list-1");
    expect(formDataEntries(formData as FormData).title).toBe("Appartement rénové vue mer");
    // featured n'était pas coché sur cette annonce : la case décochée doit
    // bien renvoyer la chaîne "false" (jamais omise), sans quoi le backend
    // (booleanField) ne pourrait pas distinguer "non modifié" de "décoché".
    expect(formDataEntries(formData as FormData).featured).toBe("false");
  });

  it("supprime une annonce après confirmation", async () => {
    const user = userEvent.setup();
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ id: "list-1" })]));
    mockedApi.delete.mockResolvedValueOnce({ data: {} });
    mockedApi.get.mockResolvedValueOnce(paginated([]));

    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Supprimer" })).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Supprimer" }));

    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(mockedApi.delete).toHaveBeenCalledWith("/listings/list-1"));
  });
});

describe("ListingsPage (manager) — annonce masquée par l'administration", () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
  });

  it("explique au gestionnaire pourquoi son annonce n'est plus visible, avec le motif", async () => {
    mockedApi.get.mockResolvedValueOnce(
      paginated([
        listing({ id: "l-masquee", title: "Villa masquée", hiddenByAdminAt: "2026-10-01T10:00:00.000Z", moderationReason: "Photos sans rapport avec le bien" }),
        listing({ id: "l-normale", title: "Studio visible" }),
      ])
    );

    renderPage();

    expect(await screen.findByText("Villa masquée")).toBeInTheDocument();
    expect(screen.getByText(/masquée de la vitrine par l'administration/i)).toBeInTheDocument();
    expect(screen.getByText(/Motif : Photos sans rapport avec le bien/)).toBeInTheDocument();
    // Une seule annonce est concernée : le bandeau n'apparaît pas sur l'autre.
    expect(screen.getAllByRole("note")).toHaveLength(1);
  });

  it("n'affiche aucun bandeau pour une annonce non masquée", async () => {
    mockedApi.get.mockResolvedValueOnce(paginated([listing({ title: "Studio visible", hiddenByAdminAt: null })]));

    renderPage();

    expect(await screen.findByText("Studio visible")).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  describe("synthèse, recherche, partage et publication", () => {
    const parc = () => [
      listing({ id: "a", title: "Villa Baobab", price: 900, status: "PUBLISHED", featured: true }),
      listing({ id: "b", title: "Studio Plateau", price: 300, status: "DRAFT", imageUrl: "http://s.test/a.jpg", photos: ["http://s.test/a.jpg"] }),
      listing({ id: "c", title: "Atelier Mermoz", price: 600, status: "PUBLISHED", hiddenByAdminAt: "2026-10-01T00:00:00.000Z", moderationReason: "Prix trompeur." }),
      listing({ id: "d", title: "Loft Sacré-Cœur", price: 700, status: "ARCHIVED", location: "Sacré-Cœur, Dakar" }),
    ];
    const titres = () => screen.getAllByRole("article").map((a) => within(a).getByRole("heading", { level: 2 }).textContent);

    async function afficher() {
      mockedApi.get.mockResolvedValueOnce(paginated(parc()));
      renderPage();
      await screen.findByText("Villa Baobab");
    }

    it("résume les annonces publiées, en brouillon, à la une et masquées", async () => {
      await afficher();
      const synthese = screen.getByLabelText("Synthèse des annonces");
      expect(within(synthese).getByText("2")).toBeInTheDocument(); // publiées
      expect(within(synthese).getAllByText("1")).toHaveLength(3); // brouillon, à la une, masquée
    });

    it("filtre par statut et cherche sans tenir compte des accents", async () => {
      const user = userEvent.setup();
      await afficher();
      const filtres = screen.getByRole("group", { name: "Filtrer par statut" });
      await user.click(within(filtres).getByRole("button", { name: /Brouillon\s*1/ }));
      expect(titres()).toEqual(["Studio Plateau"]);

      await user.click(within(filtres).getByRole("button", { name: /Tous\s*4/ }));
      await user.type(screen.getByRole("searchbox"), "sacre coeur");
      expect(titres()).toEqual(["Loft Sacré-Cœur"]);
    });

    it("trie par prix décroissant", async () => {
      const user = userEvent.setup();
      await afficher();
      await user.selectOptions(screen.getByLabelText("Trier par"), "Prix décroissant");
      expect(titres()).toEqual(["Villa Baobab", "Loft Sacré-Cœur", "Atelier Mermoz", "Studio Plateau"]);
    });

    it("propose de voir et de copier le lien d'une annonce publiée, et de publier un brouillon", async () => {
      const user = userEvent.setup();
      const ecrire = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText: ecrire }, configurable: true });
      await afficher();

      const villa = screen.getByRole("heading", { level: 2, name: "Villa Baobab" }).closest("article") as HTMLElement;
      expect(within(villa).getByRole("link", { name: /Voir sur la vitrine/ })).toHaveAttribute("href", "/vitrine/annonces/a");
      await user.click(within(villa).getByRole("button", { name: /Copier le lien/ }));
      expect(ecrire).toHaveBeenCalledWith(`${window.location.origin}/vitrine/annonces/a`);
      expect(await within(villa).findByText("Lien copié")).toBeInTheDocument();

      const studio = screen.getByRole("heading", { level: 2, name: "Studio Plateau" }).closest("article") as HTMLElement;
      expect(within(studio).queryByRole("link", { name: /Voir sur la vitrine/ })).not.toBeInTheDocument();
      mockedApi.put.mockResolvedValueOnce({ data: {} });
      mockedApi.get.mockResolvedValueOnce(paginated(parc()));
      await user.click(within(studio).getByRole("button", { name: "Publier" }));
      await waitFor(() => expect(mockedApi.put).toHaveBeenCalledTimes(1));
      const [url, corps] = mockedApi.put.mock.calls[0];
      expect(url).toBe("/listings/b");
      expect(formDataEntries(corps as FormData)).toEqual({ status: "PUBLISHED" });
    });
  });
});
