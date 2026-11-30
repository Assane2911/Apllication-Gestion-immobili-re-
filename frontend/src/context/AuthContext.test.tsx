import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { trackEvent } from "../utils/analytics";
import { trackMetaEvent } from "../utils/metaPixel";
import { AuthProvider } from "./AuthContext";
import { useAuth } from "./auth";

vi.mock("../api/client", () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

// Les événements de conversion ne partent que si le visiteur a accepté la mesure : on vérifie ici ce que le contexte demande d'envoyer.
vi.mock("../utils/analytics", async (importOriginal) => ({ ...(await importOriginal<typeof import("../utils/analytics")>()), trackEvent: vi.fn() }));

// Même règle pour le pixel Meta : le contexte demande l'événement d'inscription, le pixel décide (consentement, page publique).
vi.mock("../utils/metaPixel", async (importOriginal) => ({ ...(await importOriginal<typeof import("../utils/metaPixel")>()), trackMetaEvent: vi.fn() }));

const mockedApi = vi.mocked(api, { deep: true });

function TestConsumer() {
  const { user, loading, login, verifyTwoFactor, logout, refreshUser } = useAuth();
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="user-email">{user?.email ?? "aucun"}</span>
      <span data-testid="tenant-name">{user?.tenantName ?? "aucun"}</span>
      <span data-testid="devise">{user?.currency ?? "aucune"}</span>
      <span data-testid="pays">{user === null ? "aucun" : user?.country === undefined ? "inconnu" : (user.country ?? "non choisi")}</span>
      <span data-testid="pending-token">{pendingToken ?? "aucun"}</span>
      <button
        type="button"
        data-testid="login-btn"
        onClick={() =>
          login("alice@test.local", "Password123!")
            .then((result) => {
              if ("twoFactorRequired" in result) setPendingToken(result.pendingToken);
            })
            .catch(() => {})
        }
      >
        login
      </button>
      <button
        type="button"
        data-testid="verify-2fa-btn"
        onClick={() => {
          if (pendingToken) verifyTwoFactor(pendingToken, "123456").catch(() => {});
        }}
      >
        verify-2fa
      </button>
      <button type="button" data-testid="logout-btn" onClick={logout}>
        logout
      </button>
      <button type="button" data-testid="refresh-btn" onClick={() => void refreshUser()}>
        refresh
      </button>
    </div>
  );
}

function renderAuth() {
  return render(
    <AuthProvider>
      <TestConsumer />
    </AuthProvider>
  );
}

describe("AuthProvider", () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    vi.mocked(trackEvent).mockClear();
    vi.mocked(trackMetaEvent).mockClear();
  });

  it("register : signale une inscription par e-mail, sans aucune donnée personnelle", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({ data: { pendingVerification: true } });
    function Inscription() {
      const { register } = useAuth();
      return (
        <button type="button" onClick={() => register("nouveau@test.local", "Password123!", "SN")}>
          s'inscrire
        </button>
      );
    }
    render(
      <AuthProvider>
        <Inscription />
      </AuthProvider>
    );

    await user.click(screen.getByRole("button", { name: "s'inscrire" }));

    await waitFor(() => expect(trackEvent).toHaveBeenCalledWith({ nom: "sign_up", params: { method: "email" } }));
    expect(JSON.stringify(vi.mocked(trackEvent).mock.calls)).not.toContain("nouveau@test.local");
  });

  it("register : signale aussi l'inscription au pixel Meta, sans aucune donnée personnelle", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({ data: { pendingVerification: true } });
    function Inscription() {
      const { register } = useAuth();
      return (
        <button type="button" onClick={() => register("nouveau@test.local", "Password123!", "SN")}>
          s'inscrire
        </button>
      );
    }
    render(
      <AuthProvider>
        <Inscription />
      </AuthProvider>
    );

    await user.click(screen.getByRole("button", { name: "s'inscrire" }));

    await waitFor(() => expect(trackMetaEvent).toHaveBeenCalledWith("CompleteRegistration"));
    expect(JSON.stringify(vi.mocked(trackMetaEvent).mock.calls)).not.toContain("nouveau@test.local");
  });

  it("register refusé par le serveur : aucune conversion n'est signalée, ni à Google ni à Meta", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValueOnce(new Error("refus"));
    function Inscription() {
      const { register } = useAuth();
      return (
        <button type="button" onClick={() => register("nouveau@test.local", "Password123!", "SN").catch(() => undefined)}>
          s'inscrire
        </button>
      );
    }
    render(
      <AuthProvider>
        <Inscription />
      </AuthProvider>
    );

    await user.click(screen.getByRole("button", { name: "s'inscrire" }));

    await waitFor(() => expect(mockedApi.post).toHaveBeenCalled());
    expect(trackEvent).not.toHaveBeenCalled();
    expect(trackMetaEvent).not.toHaveBeenCalled();
  });

  function BoutonGoogle() {
    const { loginWithGoogle } = useAuth();
    return (
      <button type="button" onClick={() => void loginWithGoogle("jeton-google")}>
        continuer avec Google
      </button>
    );
  }

  it("Google, première connexion (compte créé) : signale une inscription à Google Analytics et à Meta, sans donnée personnelle", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({
      data: { token: "jwt-g", created: true, user: { id: "u9", email: "nouveau-google@test.local", role: "MANAGER" } },
    });
    render(
      <AuthProvider>
        <BoutonGoogle />
      </AuthProvider>
    );

    await user.click(screen.getByRole("button", { name: "continuer avec Google" }));

    await waitFor(() => expect(trackEvent).toHaveBeenCalledWith({ nom: "sign_up", params: { method: "google" } }));
    expect(trackMetaEvent).toHaveBeenCalledWith("CompleteRegistration");
    expect(trackEvent).toHaveBeenCalledWith({ nom: "login", params: { method: "google" } });
    expect(JSON.stringify([...vi.mocked(trackEvent).mock.calls, ...vi.mocked(trackMetaEvent).mock.calls])).not.toContain("nouveau-google@test.local");
  });

  it("Google, reconnexion (compte existant) : aucune inscription n'est signalée", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({
      data: { token: "jwt-g", user: { id: "u9", email: "ancien-google@test.local", role: "MANAGER" } },
    });
    render(
      <AuthProvider>
        <BoutonGoogle />
      </AuthProvider>
    );

    await user.click(screen.getByRole("button", { name: "continuer avec Google" }));

    await waitFor(() => expect(trackEvent).toHaveBeenCalledWith({ nom: "login", params: { method: "google" } }));
    expect(trackEvent).not.toHaveBeenCalledWith({ nom: "sign_up", params: { method: "google" } });
    expect(trackMetaEvent).not.toHaveBeenCalled();
  });

  it("démarre sans utilisateur et sans appel réseau quand localStorage est vide", async () => {
    renderAuth();

    expect(screen.getByTestId("user-email").textContent).toBe("aucun");
    // Laisse le useEffect initial (refreshUser) se dérouler avant de vérifier :
    // sans indice de session locale (voir AuthContext.tsx — `user` sur le web,
    // `token` en natif), il doit ressortir immédiatement, sans jamais appeler
    // l'API.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("login (web) : stocke l'utilisateur et met à jour le contexte, sans stocker le jeton en localStorage", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({
      data: { token: "jwt-abc", user: { id: "u1", email: "alice@test.local", role: "MANAGER" } },
    });
    renderAuth();

    await user.click(screen.getByTestId("login-btn"));

    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("alice@test.local"));
    // Le cookie httpOnly posé par le serveur (voir backend/src/utils/authCookie.ts)
    // porte désormais la session sur le web : stocker aussi le jeton en clair ici
    // recréerait le risque de vol par XSS que cette migration retire.
    expect(localStorage.getItem("token")).toBeNull();
    expect(JSON.parse(localStorage.getItem("user")!).email).toBe("alice@test.local");
    expect(localStorage.getItem("hasSession")).toBe("1");
    expect(trackEvent).toHaveBeenCalledWith({ nom: "login", params: { method: "password" } });
  });

  it("login : un compte soumis à la 2FA n'est pas compté comme connecté avant le code", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({ data: { twoFactorRequired: true, pendingToken: "pending-1" } });
    renderAuth();

    await user.click(screen.getByTestId("login-btn"));

    await waitFor(() => expect(screen.getByTestId("pending-token").textContent).toBe("pending-1"));
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it("login : un échec n'envoie aucun événement", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValueOnce(new Error("Identifiants invalides"));
    renderAuth();

    await user.click(screen.getByTestId("login-btn"));

    await waitFor(() => expect(screen.getByTestId("loading").textContent).toBe("false"));
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it("login : en cas d'échec, n'enregistre rien et repasse loading à false", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValueOnce(new Error("Identifiants invalides"));
    renderAuth();

    await user.click(screen.getByTestId("login-btn"));

    await waitFor(() => expect(screen.getByTestId("loading").textContent).toBe("false"));
    expect(screen.getByTestId("user-email").textContent).toBe("aucun");
    expect(localStorage.getItem("token")).toBeNull();
  });

  it("logout : efface le token et l'utilisateur du localStorage et du contexte", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({
      data: { token: "jwt-abc", user: { id: "u1", email: "alice@test.local", role: "MANAGER" } },
    });
    renderAuth();
    await user.click(screen.getByTestId("login-btn"));
    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("alice@test.local"));

    await user.click(screen.getByTestId("logout-btn"));

    expect(screen.getByTestId("user-email").textContent).toBe("aucun");
    expect(localStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("user")).toBeNull();
    expect(localStorage.getItem("hasSession")).toBeNull();
  });

  /**
   * Quand le compte exige la 2FA (voir twoFactor.controller.ts côté serveur),
   * login() ne doit installer AUCUNE session — ni jeton natif, ni utilisateur
   * en localStorage — tant que verifyTwoFactor() n'a pas vérifié le code.
   */
  it("login : un compte avec la 2FA activée ne pose ni jeton ni utilisateur, et renvoie le jeton intermédiaire", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({ data: { twoFactorRequired: true, pendingToken: "jeton-intermediaire" } });
    renderAuth();

    await user.click(screen.getByTestId("login-btn"));

    await waitFor(() => expect(screen.getByTestId("pending-token").textContent).toBe("jeton-intermediaire"));
    expect(screen.getByTestId("user-email").textContent).toBe("aucun");
    expect(localStorage.getItem("user")).toBeNull();
    expect(localStorage.getItem("hasSession")).toBeNull();
  });

  it("verifyTwoFactor : échange le jeton intermédiaire contre une vraie session", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValueOnce({ data: { twoFactorRequired: true, pendingToken: "jeton-intermediaire" } });
    renderAuth();
    await user.click(screen.getByTestId("login-btn"));
    await waitFor(() => expect(screen.getByTestId("pending-token").textContent).toBe("jeton-intermediaire"));

    mockedApi.post.mockResolvedValueOnce({
      data: { token: "jwt-final", user: { id: "u1", email: "alice@test.local", role: "MANAGER" } },
    });
    await user.click(screen.getByTestId("verify-2fa-btn"));

    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("alice@test.local"));
    expect(mockedApi.post).toHaveBeenLastCalledWith("/auth/2fa/verify-login", {
      pendingToken: "jeton-intermediaire",
      code: "123456",
    });
    expect(JSON.parse(localStorage.getItem("user")!).email).toBe("alice@test.local");
  });

  it("refreshUser : reconstruit tenantId/tenantName à partir de /auth/me quand une session locale est connue", async () => {
    localStorage.setItem("user", JSON.stringify({ id: "t1", email: "locataire@test.local", role: "TENANT" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockResolvedValueOnce({
      data: {
        id: "t1",
        email: "locataire@test.local",
        role: "TENANT",
        tenant: { id: "tenant-1", firstName: "Jean", lastName: "Dupont" },
        subscription: null,
      },
    });

    renderAuth();

    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("locataire@test.local"));
    expect(screen.getByTestId("tenant-name").textContent).toBe("Jean Dupont");
    expect(JSON.parse(localStorage.getItem("user")!).tenantId).toBe("tenant-1");
  });

  it("refreshUser : un 401 de /auth/me (session expirée) ferme la session locale et oublie l'indice", async () => {
    // Sans cela, l'indice « hasSession » restait posé après l'expiration du cookie : chaque visite d'une page
    // publique rappelait /auth/me, et le profil périmé restait affiché jusqu'à la prochaine requête.
    localStorage.setItem("user", JSON.stringify({ id: "u1", email: "ancien@test.local", role: "MANAGER" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 401 } });

    renderAuth();

    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("aucun"));
    expect(localStorage.getItem("hasSession")).toBeNull();
    expect(localStorage.getItem("user")).toBeNull();
  });

  it("refreshUser : ne casse rien si la session a expiré côté serveur (échec de /auth/me)", async () => {
    // Le nettoyage d'une session expirée (401) est le rôle de l'intercepteur
    // de réponse (api/client.ts), pas de refreshUser lui-même : un échec ici
    // ne doit ni planter ni écraser un profil déjà affiché — utile aussi pour
    // une simple panne réseau transitoire, où le compte reste par ailleurs
    // valide.
    localStorage.setItem("user", JSON.stringify({ id: "u1", email: "ancien@test.local", role: "MANAGER" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockRejectedValueOnce(new Error("401"));

    renderAuth();

    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("user-email").textContent).toBe("ancien@test.local");
  });
});

describe("AuthProvider — la devise du profil survit au rafraîchissement", () => {
  beforeEach(() => {
    mockedApi.get.mockReset();
    mockedApi.post.mockReset();
    localStorage.clear();
  });

  /**
   * `refreshUser` reconstruisait l'objet utilisateur champ par champ et
   * OUBLIAIT `currency`, alors que /auth/me le renvoie. `AuthUser.currency`
   * étant optionnel, TypeScript ne disait rien.
   *
   * Conséquence : au premier rafraîchissement, la devise disparaissait de
   * l'objet ET du stockage local réécrit dans la foulée. La synchronisation
   * profil -> affichage de CurrencyContext (`if (user?.currency && ...)`)
   * devenait définitivement morte, et plus rien ne pouvait rétablir le choix
   * depuis le serveur : sur un autre appareil ou après un vidage de cache, le
   * gestionnaire retombait sur l'euro sans recours.
   */
  it("conserve la devise renvoyée par le serveur", async () => {
    localStorage.setItem("user", JSON.stringify({ id: "u1", email: "alice@test.local", role: "MANAGER" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockResolvedValue({
      data: {
        id: "u1",
        email: "alice@test.local",
        role: "MANAGER",
        currency: "XOF",
        hasPassword: true,
        subscription: null,
      },
    });

    renderAuth();

    await waitFor(() => expect(screen.getByTestId("user-email").textContent).toBe("alice@test.local"));
    expect(screen.getByTestId("devise").textContent).toBe("XOF");
    expect(JSON.parse(localStorage.getItem("user")!).currency).toBe("XOF");
  });

  /**
   * Même piège que la devise : `refreshUser` reconstruit l'objet champ par champ, et `country` est facultatif dans
   * AuthUser, donc son oubli ne se voit pas à la compilation. Sans lui, le pays choisi disparaîtrait de l'objet à
   * chaque rechargement de la page et le gestionnaire serait renvoyé le choisir (voir ProtectedRoute).
   */
  it("conserve le pays renvoyé par le serveur, et distingue « pas encore choisi » (null)", async () => {
    localStorage.setItem("user", JSON.stringify({ id: "u1", email: "alice@test.local", role: "MANAGER" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockResolvedValue({
      data: { id: "u1", email: "alice@test.local", role: "MANAGER", currency: "XOF", country: "SN", hasPassword: true, subscription: null },
    });

    renderAuth();

    await waitFor(() => expect(screen.getByTestId("pays").textContent).toBe("SN"));
    expect(JSON.parse(localStorage.getItem("user")!).country).toBe("SN");
  });

  it("rend null un pays que le serveur n'a pas encore enregistré, pour que le gestionnaire soit renvoyé le choisir", async () => {
    localStorage.setItem("user", JSON.stringify({ id: "u1", email: "alice@test.local", role: "MANAGER" }));
    localStorage.setItem("hasSession", "1");
    mockedApi.get.mockResolvedValue({
      data: { id: "u1", email: "alice@test.local", role: "MANAGER", currency: "EUR", country: null, hasPassword: true, subscription: null },
    });

    renderAuth();

    await waitFor(() => expect(screen.getByTestId("pays").textContent).toBe("non choisi"));
  });
});
