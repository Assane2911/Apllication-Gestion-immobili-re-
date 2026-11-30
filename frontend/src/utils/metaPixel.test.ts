import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetMetaPixelStateForTests, isMetaPixelConfigured, loadMetaPixel, trackMetaEvent, trackMetaPageView } from "./metaPixel";

describe("metaPixel", () => {
  beforeEach(() => {
    _resetMetaPixelStateForTests();
    document.head.querySelectorAll("script[src*='fbevents']").forEach((el) => el.remove());
    delete window.fbq;
    delete window._fbq;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("n'est pas configuré sans VITE_META_PIXEL_ID", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "");
    expect(isMetaPixelConfigured()).toBe(false);
  });

  it("est configuré quand VITE_META_PIXEL_ID est défini", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    expect(isMetaPixelConfigured()).toBe(true);
  });

  it("ne charge aucun script si aucun ID n'est configuré", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "");
    loadMetaPixel();
    expect(document.head.querySelector("script[src*='fbevents']")).toBeNull();
    expect(window.fbq).toBeUndefined();
  });

  it("charge fbevents.js et initialise le pixel avec le bon ID une fois configuré", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel();

    const script = document.head.querySelector("script[src*='fbevents']");
    expect(script).not.toBeNull();
    expect(window.fbq).toBeTypeOf("function");
    expect(window.fbq!.queue).toEqual([
      ["consent", "grant"],
      ["set", "autoConfig", false, "123456789"],
      ["init", "123456789"],
      ["track", "PageView"],
    ]);
  });

  // Même règle que Google Analytics : le site public est mesuré, l'application ne l'est pas. Le pixel envoie aussi des
  // mesures automatiques (clics sur les boutons, correspondance avancée) : seul « consent » les coupe.
  it("sur une page de l'application : mesure coupée avant l'initialisation, aucune vue de page", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/dashboard");
    expect(window.fbq!.queue).toEqual([
      ["consent", "revoke"],
      ["set", "autoConfig", false, "123456789"],
      ["init", "123456789"],
    ]);
  });

  it("rétablit la mesure en revenant sur une page publique, et la coupe en entrant dans l'application", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/login");
    const depart = window.fbq!.queue!.length;

    trackMetaPageView("/dashboard");
    trackMetaPageView("/tenants");
    trackMetaPageView("/landing");

    expect(window.fbq!.queue!.slice(depart)).toEqual([
      ["consent", "revoke"],
      ["consent", "revoke"],
      ["consent", "grant"],
      ["track", "PageView"],
    ]);
  });

  it("ne mesure ni les pages à jeton (réinitialisation du mot de passe, vérification d'e-mail) ni les portails", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/");
    const depart = window.fbq!.queue!.length;

    for (const chemin of ["/reinitialiser-mot-de-passe/abc", "/portail/paiements", "/admin"]) trackMetaPageView(chemin);

    expect(window.fbq!.queue!.slice(depart).filter((a) => (a as unknown[])[0] === "track")).toEqual([]);
  });

  it("ne charge le script qu'une seule fois même appelé plusieurs fois", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel();
    loadMetaPixel();
    expect(document.head.querySelectorAll("script[src*='fbevents']").length).toBe(1);
  });

  it("trackMetaPageView n'a aucun effet tant que le pixel n'est pas chargé", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    trackMetaPageView();
    expect(window.fbq).toBeUndefined();
  });

  it("trackMetaPageView envoie un événement PageView une fois le pixel chargé", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/");
    const appels = window.fbq!.queue!.length;

    trackMetaPageView("/cgu");

    expect(window.fbq!.queue!.slice(appels)).toEqual([
      ["consent", "grant"],
      ["track", "PageView"],
    ]);
  });

  it("n'envoie pas deux fois de suite la vue de la même page (chargement du pixel puis effet du bandeau), mais compte un retour", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/cgu");
    trackMetaPageView("/cgu");
    const vues = () => window.fbq!.queue!.filter((a) => (a as unknown[])[0] === "track").length;
    expect(vues()).toBe(1);

    trackMetaPageView("/landing");
    trackMetaPageView("/cgu"); // retour sur une page déjà vue : une nouvelle visite
    expect(vues()).toBe(3);

    // Sortir du site public puis y revenir sur la même page compte aussi.
    trackMetaPageView("/dashboard");
    trackMetaPageView("/cgu");
    expect(vues()).toBe(4);
  });

  describe("trafic interne", () => {
    afterEach(() => {
      localStorage.removeItem("trafic_interne");
    });

    it("un navigateur marqué comme trafic interne ne charge pas le pixel : ses visites n'alimentent pas le reciblage", () => {
      vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
      localStorage.setItem("trafic_interne", "1");

      loadMetaPixel();
      trackMetaPageView();

      expect(document.head.querySelector("script[src*='fbevents']")).toBeNull();
      expect(window.fbq).toBeUndefined();
    });

    it("un navigateur non marqué charge le pixel comme avant", () => {
      vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
      localStorage.removeItem("trafic_interne");

      loadMetaPixel();

      expect(document.head.querySelector("script[src*='fbevents']")).not.toBeNull();
      expect(window.fbq!.queue).toEqual([
        ["consent", "grant"],
        ["set", "autoConfig", false, "123456789"],
        ["init", "123456789"],
        ["track", "PageView"],
      ]);
    });

    it("retirer la marque (?trafic_interne=0) rétablit le chargement du pixel", () => {
      vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
      localStorage.setItem("trafic_interne", "1");
      loadMetaPixel();
      expect(window.fbq).toBeUndefined();

      localStorage.removeItem("trafic_interne");
      loadMetaPixel();

      expect(window.fbq).toBeTypeOf("function");
    });
  });
});

// Conversion d'inscription : même règle que la vue de page (consentement, site public seulement), et jamais de donnée personnelle.
describe("trackMetaEvent", () => {
  beforeEach(() => {
    _resetMetaPixelStateForTests();
    document.head.querySelectorAll("script[src*='fbevents']").forEach((el) => el.remove());
    delete window.fbq;
    delete window._fbq;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("n'a aucun effet tant que le visiteur n'a pas accepté la publicité (pixel non chargé)", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    trackMetaEvent("CompleteRegistration", "/inscription");
    expect(window.fbq).toBeUndefined();
    expect(document.head.querySelector("script[src*='fbevents']")).toBeNull();
  });

  it("envoie l'événement standard CompleteRegistration depuis la page d'inscription, sans aucun paramètre", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/inscription");
    const depart = window.fbq!.queue!.length;

    trackMetaEvent("CompleteRegistration", "/inscription");

    expect(window.fbq!.queue!.slice(depart)).toEqual([
      ["consent", "grant"],
      ["track", "CompleteRegistration"],
    ]);
  });

  it("rien ne part depuis une page de l'application : la mesure y est coupée", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel("/inscription");
    const depart = window.fbq!.queue!.length;

    trackMetaEvent("CompleteRegistration", "/dashboard");

    expect(window.fbq!.queue!.slice(depart)).toEqual([["consent", "revoke"]]);
  });
});

/**
 * fbevents.js, une fois chargé, pose `fbq.callMethod` et rejoue la file UNE fois ; ensuite, tout appel qui irait dans la file est perdu
 * sans erreur (contrat du script officiel de Meta : « n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) »).
 * Les tests ci-dessus ne regardent que la file, donc ne voyaient pas ce cas : en production, « consent », les vues de page suivantes et
 * CompleteRegistration partaient dans une file que plus personne ne lisait. Ici, on simule le script en posant `callMethod`.
 */
describe("après le chargement de fbevents.js (callMethod posé)", () => {
  beforeEach(() => {
    _resetMetaPixelStateForTests();
    document.head.querySelectorAll("script[src*='fbevents']").forEach((el) => el.remove());
    delete window.fbq;
    delete window._fbq;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Charge le pixel, puis fait ce que fait fbevents.js : poser callMethod. Retourne l'espion et la longueur de file au départ. */
  function pixelCharge(chemin: string = "/") {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel(chemin);
    const callMethod = vi.fn();
    window.fbq!.callMethod = callMethod;
    return { callMethod, fileAuDepart: window.fbq!.queue!.length };
  }

  it("confie CompleteRegistration au pixel, au lieu de l'empiler dans une file que plus personne ne lit", () => {
    const { callMethod, fileAuDepart } = pixelCharge("/inscription");

    trackMetaEvent("CompleteRegistration", "/inscription");

    expect(callMethod.mock.calls).toEqual([
      ["consent", "grant"],
      ["track", "CompleteRegistration"],
    ]);
    expect(window.fbq!.queue!.length).toBe(fileAuDepart);
  });

  it("appelle callMethod avec le pixel lui-même comme contexte (comme le script officiel)", () => {
    const { callMethod } = pixelCharge();

    window.fbq!("track", "ViewContent");

    expect(callMethod.mock.contexts[0]).toBe(window.fbq);
  });

  it("confie aussi la coupure de mesure à l'entrée dans l'application : sinon elle ne s'exécuterait jamais", () => {
    const { callMethod } = pixelCharge("/cgu");

    trackMetaPageView("/dashboard");

    expect(callMethod.mock.calls).toEqual([["consent", "revoke"]]);
  });

  it("confie la vue d'une nouvelle page publique, mais n'en envoie aucune depuis l'application", () => {
    const { callMethod } = pixelCharge("/");

    trackMetaPageView("/tenants");
    trackMetaPageView("/cgu");

    expect(callMethod.mock.calls).toEqual([
      ["consent", "revoke"],
      ["consent", "grant"],
      ["track", "PageView"],
    ]);
  });

  it("empêche le pixel d'envoyer lui-même une vue à chaque changement d'adresse (elle partirait avant la coupure de mesure)", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel();
    expect(window.fbq!.disablePushState).toBe(true);
    // Sans cela, le pixel écarte toute vue de page après la première, alors que nous les envoyons nous-mêmes.
    expect(window.fbq!.allowDuplicatePageViews).toBe(true);
  });

  it("garde la forme du script officiel : push est le pixel lui-même, et la file existe avant le chargement", () => {
    vi.stubEnv("VITE_META_PIXEL_ID", "123456789");
    loadMetaPixel();
    expect(window.fbq!.push).toBe(window.fbq);
    expect(window.fbq!.callMethod).toBeUndefined();
    expect(Array.isArray(window.fbq!.queue)).toBe(true);
  });
});
