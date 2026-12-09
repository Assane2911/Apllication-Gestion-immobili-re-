import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { htmlEnTexte } from "../utils/htmlEnTexte";

vi.mock("@sentry/node", () => ({ captureException: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn() } }));

// Audit par sabotage du cœur d'envoi de email.service.ts : transporteur (réglages, mémorisation, absence de configuration),
// ce que `sendMail` reçoit exactement, neutralisation des en-têtes, masquage des adresses dans les journaux, bornes du
// second essai, et alerte Sentry (message exact, cause, bornes de la fenêtre de dix minutes).
//
// Chaque test recharge le module : le transporteur est mémorisé au premier envoi, et rien d'un test ne doit fuir dans le suivant.
async function charger() {
  vi.resetModules();
  const mod = await import("./email.service");
  const { env } = await import("../config/env");
  const nodemailer = (await import("nodemailer")).default;
  const Sentry = await import("@sentry/node");
  const sendMail = vi.fn().mockResolvedValue({ messageId: "id-1" });
  vi.mocked(nodemailer.createTransport).mockReturnValue({ sendMail } as never);
  env.smtp.user = "agence@test.local";
  env.smtp.appPassword = "mot-de-passe-app";
  env.smtp.host = "smtp.exemple.test";
  env.smtp.port = 465;
  env.smtp.secure = true;
  env.smtp.from = "Gestion Immobilière <contact@immoplatformpro.test>";
  return { mod, env, nodemailer, Sentry, sendMail, capturer: vi.mocked(Sentry.captureException) };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("transporteur", () => {
  it("est créé avec les réglages SMTP et des délais de 10 secondes, une seule fois pour plusieurs envois", async () => {
    const { mod, nodemailer } = await charger();

    await mod.sendEmail("a@exemple.sn", "Un", "<p>1</p>");
    await mod.sendEmail("b@exemple.sn", "Deux", "<p>2</p>");

    expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
    expect(nodemailer.createTransport).toHaveBeenCalledWith({
      host: "smtp.exemple.test",
      port: 465,
      secure: true,
      auth: { user: "agence@test.local", pass: "mot-de-passe-app" },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    });
  });

  it("sans identifiant, sans mot de passe ou sans les deux : aucun transporteur, l'envoi est simulé", async () => {
    for (const [user, pass] of [["", "mot-de-passe-app"], ["agence@test.local", ""], ["", ""]] as const) {
      const { mod, env, nodemailer, sendMail } = await charger();
      env.smtp.user = user;
      env.smtp.appPassword = pass;
      const r = await mod.sendEmail("a@exemple.sn", "Sujet", "<p>x</p>");
      expect(r, `${user}|${pass}`).toEqual({ simulated: true });
      expect(nodemailer.createTransport).not.toHaveBeenCalled();
      expect(sendMail).not.toHaveBeenCalled();
    }
  });

  it("l'envoi simulé journalise le destinataire MASQUÉ, le sujet et le nombre de pièces jointes", async () => {
    const { mod, env } = await charger();
    env.smtp.user = "";
    const avertir = vi.mocked(console.warn);

    await mod.sendEmail("amadou.diallo@exemple.sn", "Quittance de mai", "<p>x</p>");
    await mod.sendEmail("fatou@exemple.sn", "Avec pièces", "<p>x</p>", [
      { filename: "a.pdf", content: Buffer.from("a") },
      { filename: "b.pdf", content: Buffer.from("b") },
    ]);
    await mod.sendEmail("moussa@exemple.sn", "Liste vide", "<p>x</p>", []);

    const lignes = avertir.mock.calls.map((c) => String(c[0]));
    expect(lignes[0]).toContain('email simulé vers a***@exemple.sn: "Quittance de mai"');
    expect(lignes[0]).not.toContain("amadou");
    expect(lignes[0]).not.toContain("pièce(s) jointe(s)");
    expect(lignes[1]).toContain('email simulé vers f***@exemple.sn: "Avec pièces" (avec 2 pièce(s) jointe(s))');
    expect(lignes[2]).not.toContain("pièce(s) jointe(s)");
  });
});

describe("ce que sendMail reçoit", () => {
  it("l'expéditeur, le destinataire, le sujet, le HTML, la version texte, les en-têtes de message automatique et les pièces", async () => {
    const { mod, sendMail } = await charger();
    const pieces = [{ filename: "quittance.pdf", content: Buffer.from("pdf"), contentType: "application/pdf" }];
    const html = "<h1>Bonjour</h1><p>Votre quittance</p>";

    const r = await mod.sendEmail("locataire@exemple.sn", "Quittance", html, pieces);

    expect(r).toEqual({ simulated: false, messageId: "id-1" });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toEqual({
      from: "Gestion Immobilière <contact@immoplatformpro.test>",
      to: "locataire@exemple.sn",
      subject: "Quittance",
      html,
      text: htmlEnTexte(html),
      headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "OOF, AutoReply" },
      attachments: pieces,
    });
    expect(sendMail.mock.calls[0][0]).not.toHaveProperty("replyTo");
    expect(sendMail.mock.calls[0][0].text).not.toContain("<p>");
  });

  it("l'adresse de réponse (celle de l'agence) n'est transmise que si elle est fournie, et rognée", async () => {
    const { mod, sendMail } = await charger();
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>", undefined, { replyTo: "  agence@exemple.sn\r\nBcc: pirate@x.sn " });
    await mod.sendEmail("b@exemple.sn", "S", "<p>x</p>", undefined, {});
    await mod.sendEmail("c@exemple.sn", "S", "<p>x</p>", undefined, { replyTo: "" });

    expect(sendMail.mock.calls[0][0].replyTo).toBe("agence@exemple.sn Bcc: pirate@x.sn");
    expect(sendMail.mock.calls[1][0]).not.toHaveProperty("replyTo");
    expect(sendMail.mock.calls[2][0]).not.toHaveProperty("replyTo");
  });
});

describe("neutralisation des en-têtes (injection CRLF)", () => {
  it("un retour à la ligne glissé dans le destinataire ou le sujet devient un espace, quel que soit le nombre de retours", async () => {
    const { mod, sendMail } = await charger();

    await mod.sendEmail("a@exemple.sn\r\nBcc: pirate@x.sn", "Sujet\r\n\r\nBcc: x", "<p>x</p>");
    await mod.sendEmail("a@exemple.sn\nBcc: p@x.sn", "Un\rDeux\nTrois\nQuatre", "<p>x</p>");

    expect(sendMail.mock.calls[0][0].to).toBe("a@exemple.sn Bcc: pirate@x.sn");
    expect(sendMail.mock.calls[0][0].subject).toBe("Sujet Bcc: x"); // « \r\n\r\n » = un seul espace
    expect(sendMail.mock.calls[1][0].to).toBe("a@exemple.sn Bcc: p@x.sn");
    expect(sendMail.mock.calls[1][0].subject).toBe("Un Deux Trois Quatre"); // toutes les occurrences, \r seul comme \n seul
  });

  it("les espaces autour du destinataire et du sujet sont retirés", async () => {
    const { mod, sendMail } = await charger();
    await mod.sendEmail("  a@exemple.sn  ", "  Sujet  ", "<p>x</p>");
    expect(sendMail.mock.calls[0][0].to).toBe("a@exemple.sn");
    expect(sendMail.mock.calls[0][0].subject).toBe("Sujet");
  });
});

describe("masquage des adresses dans les journaux", () => {
  it("garde l'initiale et le domaine, et masque tout le reste", async () => {
    const { mod, env } = await charger();
    env.smtp.user = "";
    const avertir = vi.mocked(console.warn);
    for (const a of ["amadou@exemple.sn", "x@y.z", "a@b@c.d", "@exemple.sn", "sans-arobase", "ab@"]) await mod.sendEmail(a, "S", "<p>x</p>");
    const masques = avertir.mock.calls.map((c) => /vers (\S+):/.exec(String(c[0]))![1]);
    expect(masques).toEqual(["a***@exemple.sn", "x***@y.z", "a***@c.d", "***", "***", "a***@"]);
  });

  it("l'échec d'envoi journalise lui aussi l'adresse masquée, jamais en clair", async () => {
    const { mod, sendMail } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("refusé"), { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 }));
    await mod.sendEmail("amadou.diallo@exemple.sn", "S", "<p>x</p>");
    const [message] = vi.mocked(console.error).mock.calls[0];
    expect(String(message)).toContain("a***@exemple.sn");
    expect(String(message)).not.toContain("amadou");
  });
});

describe("second essai", () => {
  it("les réglages par défaut : deux essais, une seconde de pause", async () => {
    const { mod } = await charger();
    expect(mod.reglagesEnvoi).toEqual({ essais: 2, pauseEntreEssaisMs: 1000 });
  });

  it("attend la pause configurée AVANT le second essai, et seulement avant lui (pas après le dernier échec)", async () => {
    const { mod, sendMail } = await charger();
    mod.reglagesEnvoi.pauseEntreEssaisMs = 7;
    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("dns"), { code: "EDNS", command: "CONN" }));
    const minuteries = vi.spyOn(globalThis, "setTimeout");

    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");

    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(minuteries.mock.calls.filter((c) => c[1] === 7)).toHaveLength(1);
  });

  it("n'attend pas du tout quand le premier échec n'est pas réessayable", async () => {
    const { mod, sendMail } = await charger();
    mod.reglagesEnvoi.pauseEntreEssaisMs = 7;
    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("auth"), { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 }));
    const minuteries = vi.spyOn(globalThis, "setTimeout");

    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(minuteries.mock.calls.filter((c) => c[1] === 7)).toHaveLength(0);
  });

  it("une réponse du serveur est réessayée de 400 à 499 inclus, jamais en dessous, au-dessus, ni si le code n'est pas un nombre", async () => {
    const { mod, sendMail } = await charger();
    mod.reglagesEnvoi.pauseEntreEssaisMs = 0;
    const essais = async (responseCode: unknown) => {
      sendMail.mockReset();
      sendMail.mockRejectedValue(Object.assign(new Error("x"), { code: "EENVELOPE", command: "RCPT TO", responseCode }));
      await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
      return sendMail.mock.calls.length;
    };
    expect(await essais(400)).toBe(2);
    expect(await essais(451)).toBe(2);
    expect(await essais(499)).toBe(2);
    expect(await essais(500)).toBe(1);
    expect(await essais(550)).toBe(1);
    expect(await essais(399)).toBe(1);
    expect(await essais(300)).toBe(1);
    expect(await essais("450")).toBe(1);
    expect(await essais(undefined)).toBe(1);
  });

  it("une connexion refusée (commande CONN) est réessayée, même sans code de réponse ; une autre commande ne l'est pas", async () => {
    const { mod, sendMail } = await charger();
    mod.reglagesEnvoi.pauseEntreEssaisMs = 0;
    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("x"), { code: "ECONNECTION", command: "CONN" }));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(sendMail).toHaveBeenCalledTimes(2);

    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("x"), { code: "ESOCKET", command: "DATA" }));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("le journal d'erreur donne le message de l'erreur, ou la valeur brute si ce n'est pas une erreur", async () => {
    const { mod, sendMail } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValueOnce(Object.assign(new Error("serveur injoignable"), { code: "EAUTH" }));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    sendMail.mockRejectedValueOnce("chaîne brute");
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    const messages = vi.mocked(console.error).mock.calls.map((c) => c[1]);
    expect(messages).toEqual(["serveur injoignable", "chaîne brute"]);
  });
});

describe("alerte Sentry", () => {
  const erreur = (code: unknown, responseCode?: unknown, command?: unknown) => Object.assign(new Error("secret du serveur"), { code, responseCode, command });

  it("le message d'alerte porte le code puis le code de réponse, séparés par un seul espace, sans le message du serveur", async () => {
    const { mod, sendMail, capturer } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValue(erreur("EAUTH", 535, "AUTH PLAIN"));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    const [e, contexte] = capturer.mock.calls[0] as [Error, Record<string, any>];
    expect(e.message).toBe("Échec d'envoi d'e-mail (SMTP) : EAUTH 535");
    expect(contexte.extra).toEqual({
      responseCode: 535,
      command: "AUTH PLAIN",
      hote: "smtp.exemple.test",
      port: 465,
      domaine_expediteur: "immoplatformpro.test",
    });
    expect(contexte.tags).toEqual({ source: "email.sendEmail", smtp_code: "EAUTH" });
    expect(contexte.fingerprint).toEqual(["email-send-failure", "EAUTH", "535"]);
  });

  it("sans code de réponse numérique : message sans nombre, commande ignorée si ce n'est pas du texte, empreinte vide", async () => {
    const { mod, sendMail, capturer } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValue(erreur("ESOCKET", "535", 42));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    const [e, contexte] = capturer.mock.calls[0] as [Error, Record<string, any>];
    expect(e.message).toBe("Échec d'envoi d'e-mail (SMTP) : ESOCKET");
    expect(contexte.extra.responseCode).toBeUndefined();
    expect(contexte.extra.command).toBeUndefined();
    expect(contexte.fingerprint).toEqual(["email-send-failure", "ESOCKET", ""]);
  });

  it("deux codes différents avec le même code de réponse sont deux causes : deux alertes", async () => {
    const { mod, sendMail, capturer } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValueOnce(erreur("EAUTH", 535));
    sendMail.mockRejectedValueOnce(erreur("EENVELOPE", 535));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    await mod.sendEmail("b@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(2);
  });

  it("la fenêtre de dix minutes : à 9 min 59 s la même cause ne repart pas, à 10 min pile elle repart", async () => {
    const { mod, sendMail, capturer } = await charger();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-04T10:00:00Z"));
    sendMail.mockReset();
    sendMail.mockRejectedValue(erreur("EAUTH", 535));

    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-11-04T10:09:59.999Z"));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-11-04T10:10:00.000Z"));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(2);

    // Une cause différente n'est pas freinée par la première.
    sendMail.mockRejectedValue(erreur("ECONNECTION", undefined, "CONN"));
    mod.reglagesEnvoi.pauseEntreEssaisMs = 0;
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(3);
  });

  it("réinitialiser les alertes (tests) permet de signaler de nouveau la même cause aussitôt", async () => {
    const { mod, sendMail, capturer } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValue(erreur("EAUTH", 535));
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(1);
    mod.reinitialiserAlertesEmailPourTests();
    await mod.sendEmail("a@exemple.sn", "S", "<p>x</p>");
    expect(capturer).toHaveBeenCalledTimes(2);
  });

  it("une panne de Sentry lui-même ne fait jamais échouer ni lever l'envoi", async () => {
    const { mod, sendMail, capturer } = await charger();
    sendMail.mockReset();
    sendMail.mockRejectedValue(erreur("EAUTH", 535));
    capturer.mockImplementation(() => {
      throw new Error("Sentry injoignable");
    });
    await expect(mod.sendEmail("a@exemple.sn", "S", "<p>x</p>")).resolves.toEqual({ simulated: false, error: true });
  });
});
