import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sentry ne démarre que s'il a une adresse de projet ET que le visiteur n'est pas un robot (aperçu de lien Facebook, moteur de
 * recherche) : leurs « erreurs » de chargement n'en sont pas et noyaient les vraies alertes.
 */
const init = vi.fn();
vi.mock("@sentry/react", () => ({ init: (...args: unknown[]) => init(...args) }));

const UA_ROBOT_META = "meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)";
const UA_VISITEUR = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function charger(dsn: string, userAgent: string) {
  vi.resetModules();
  init.mockClear();
  vi.stubEnv("VITE_SENTRY_DSN", dsn);
  vi.stubGlobal("navigator", { userAgent });
  await import("./instrument");
}

beforeEach(() => {
  init.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("instrument : démarrage de Sentry", () => {
  it("un visiteur avec une adresse de projet : Sentry démarre, sans données personnelles", async () => {
    await charger("https://cle@o1.ingest.sentry.io/1", UA_VISITEUR);

    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0][0]).toMatchObject({ dsn: "https://cle@o1.ingest.sentry.io/1", sendDefaultPii: false, tracesSampleRate: 0.1 });
  });

  it("le robot d'aperçu de liens de Meta : Sentry ne démarre pas", async () => {
    await charger("https://cle@o1.ingest.sentry.io/1", UA_ROBOT_META);

    expect(init).not.toHaveBeenCalled();
  });

  it("sans adresse de projet : Sentry ne démarre jamais, robot ou non", async () => {
    await charger("", UA_VISITEUR);
    expect(init).not.toHaveBeenCalled();

    await charger("", UA_ROBOT_META);
    expect(init).not.toHaveBeenCalled();
  });
});
