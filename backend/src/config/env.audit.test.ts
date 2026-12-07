import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Audit par sabotage de env.ts : la configuration lue à l'import. Chaque test remplace `process.env` par un objet qui ne contient
 * que ce qu'il pose, recharge le module, puis remet l'environnement d'origine : rien ne dépend de la machine ni d'un fichier `.env`
 * (dotenv est neutralisé).
 *
 * Ce que ces tests verrouillent :
 *  - toutes les valeurs par défaut, d'un seul bloc : un défaut modifié (mode PayDunya « test », devise XOF, tarif WhatsApp, cron
 *    interne actif, paiement du loyer en ligne désactivé, démo des paiements en local) change ce bloc ;
 *  - le NOM de chaque variable : un nom mal écrit est ignoré sans bruit, la valeur posée par l'hébergeur ne serait jamais lue ;
 *    chaque variable reçoit une valeur distincte, lue dans le bon champ ;
 *  - la lecture des nombres en base 10 (« 25 » ne vaut pas 37) ;
 *  - l'URL publique du backend (variable vide, adresse Vercel, port), les booléens (« true » exactement), la liste des devises Stripe
 *    (séparateur, espaces, majuscules, éléments vides), le nom du magasin (ordre des deux variables), le tarif WhatsApp (nombre
 *    décimal, texte illisible), la concurrence des envois (jamais moins de 1) et le budget du cron en millisecondes ;
 *  - le démarrage refusé sans JWT_SECRET, avec le nom de la variable dans le message ;
 *  - le mode démo : ignoré sur un déploiement (NODE_ENV=production ou VERCEL), signalé quand il a été demandé.
 *
 * 144 variantes introduites une à une : 62 étaient attrapées par les tests existants (modeDemo, secretJwt, cleTotp, cron, PayDunya…) ;
 * ce fichier tue 79 des 82 survivantes. Trois restent vivantes et sont ÉQUIVALENTES :
 *  - la valeur par défaut « "" » remplacée par « "x" » dans `parseFloat(process.env.META_WHATSAPP_COST_UTILITY_USD ?? "")` : « x »
 *    et « » donnent tous deux NaN, donc le tarif par défaut ;
 *  - `process.env[name] ?? fallback` sans le repli : le seul appel, `required("JWT_SECRET")`, n'en passe pas ; le paramètre est mort
 *    (un appel qui en passerait un est tué : voir « JWT: sans secret ») ;
 *  - `|| 1` remplacé par `|| 0` dans la concurrence des envois : `Math.max(1, …)` ramène de toute façon le résultat à 1.
 */
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));
vi.mock("@sentry/node", () => ({ init: vi.fn(), setupExpressErrorHandler: vi.fn(), flush: vi.fn(), captureMessage: vi.fn() }));

const environnementInitial = process.env;
afterEach(() => {
  process.env = environnementInitial;
});

type Variables = Record<string, string | undefined>;

async function charger(variables: Variables = {}) {
  process.env = { JWT_SECRET: "j".repeat(40), ...variables } as NodeJS.ProcessEnv;
  vi.resetModules();
  return (await import("./env")).env;
}

describe("valeurs par défaut", () => {
  it("sans aucune variable (sauf JWT_SECRET), toute la configuration prend sa valeur par défaut", async () => {
    const env = await charger();

    expect(env).toEqual({
      port: 4000,
      nodeEnv: "development",
      sentryDsn: "",
      frontendUrl: "http://localhost:5173",
      publicBackendUrl: "http://localhost:4000",
      jwtSecret: "j".repeat(40),
      jwtExpiresIn: "7d",
      totpEncryptionKey: null,
      totpEncryptionKeyInvalide: false,
      googleClientId: "",
      smtp: { host: "smtp.gmail.com", port: 465, secure: true, user: "", appPassword: "", from: "Gestion Immobilière <no-reply@example.com>" },
      whatsapp: {
        accessToken: "",
        phoneNumberId: "",
        templateNameRentDue: "",
        templateNameRentDueSoon: "",
        templateNameRentDueDated: "",
        templateNameOverdue: "",
        templateLanguage: "fr",
        coutMessageUtilityUsd: 0.004,
      },
      reminder: { daysBefore: 14, cron: "0 8 * * *", rentDueSoonDays: 3, insuranceReminderDays: 30, documentReminderDays: 30 },
      cronSecret: "",
      cronBudgetMs: 240_000,
      cronConcurrence: 5,
      enableInternalCron: true,
      payments: {
        demoMode: true,
        demoModeIgnore: false,
        rentOnline: false,
        keysEncryptionKey: "",
        stripeSecretKey: "",
        stripeWebhookSecret: "",
        stripeCurrencies: ["EUR"],
        storeName: "ImmoPlatform Pro",
        paydunya: { masterKey: "", privateKey: "", publicKey: "", token: "", mode: "test", currency: "XOF" },
      },
    });
  });
});

describe("noms des variables", () => {
  it("chaque variable posée par l'hébergeur est lue, dans le bon champ", async () => {
    const env = await charger({
      PORT: "25",
      NODE_ENV: "staging",
      SENTRY_DSN: "dsn-1",
      FRONTEND_URL: "https://front.example",
      PUBLIC_BACKEND_URL: "https://api.example",
      JWT_SECRET: "secret-jwt-1",
      JWT_EXPIRES_IN: "2h",
      GOOGLE_CLIENT_ID: "google-1",
      SMTP_HOST: "smtp.example",
      SMTP_PORT: "587",
      SMTP_SECURE: "false",
      SMTP_USER: "smtp-user",
      SMTP_APP_PASSWORD: "smtp-mdp",
      EMAIL_FROM: "Agence <agence@example.com>",
      META_WHATSAPP_ACCESS_TOKEN: "wa-jeton",
      META_WHATSAPP_PHONE_NUMBER_ID: "wa-numero",
      META_WHATSAPP_TEMPLATE_RENT_DUE: "modele-echeance",
      META_WHATSAPP_TEMPLATE_RENT_DUE_SOON: "modele-bientot",
      META_WHATSAPP_TEMPLATE_RENT_DUE_DATED: "modele-date",
      META_WHATSAPP_TEMPLATE_OVERDUE: "modele-retard",
      META_WHATSAPP_TEMPLATE_LANGUAGE: "pt",
      META_WHATSAPP_COST_UTILITY_USD: "0.0123",
      CONTRACT_REMINDER_DAYS: "21",
      REMINDER_CRON: "30 6 * * 1",
      RENT_DUE_SOON_DAYS: "12",
      INSURANCE_REMINDER_DAYS: "45",
      DOCUMENT_REMINDER_DAYS: "50",
      CRON_SECRET: "cron-secret",
      CRON_BUDGET_SECONDS: "100",
      CRON_ENVOIS_PARALLELES: "7",
      ENABLE_INTERNAL_CRON: "false",
      RENT_ONLINE_PAYMENTS: "true",
      PAYMENT_KEYS_ENCRYPTION_KEY: "cle-paiements",
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_WEBHOOK_SECRET: "whsec_x",
      STRIPE_CURRENCIES: "XOF,EUR",
      PAYMENTS_STORE_NAME: "Mon agence",
      PAYDUNYA_MASTER_KEY: "pd-master",
      PAYDUNYA_PRIVATE_KEY: "pd-prive",
      PAYDUNYA_PUBLIC_KEY: "pd-public",
      PAYDUNYA_TOKEN: "pd-jeton",
      PAYDUNYA_MODE: "live",
      PAYDUNYA_CURRENCY: "EUR",
    });

    expect(env).toEqual({
      port: 25,
      nodeEnv: "staging",
      sentryDsn: "dsn-1",
      frontendUrl: "https://front.example",
      publicBackendUrl: "https://api.example",
      jwtSecret: "secret-jwt-1",
      jwtExpiresIn: "2h",
      totpEncryptionKey: null,
      totpEncryptionKeyInvalide: false,
      googleClientId: "google-1",
      smtp: { host: "smtp.example", port: 587, secure: false, user: "smtp-user", appPassword: "smtp-mdp", from: "Agence <agence@example.com>" },
      whatsapp: {
        accessToken: "wa-jeton",
        phoneNumberId: "wa-numero",
        templateNameRentDue: "modele-echeance",
        templateNameRentDueSoon: "modele-bientot",
        templateNameRentDueDated: "modele-date",
        templateNameOverdue: "modele-retard",
        templateLanguage: "pt",
        coutMessageUtilityUsd: 0.0123,
      },
      reminder: { daysBefore: 21, cron: "30 6 * * 1", rentDueSoonDays: 12, insuranceReminderDays: 45, documentReminderDays: 50 },
      cronSecret: "cron-secret",
      cronBudgetMs: 100_000,
      cronConcurrence: 7,
      enableInternalCron: false,
      payments: {
        demoMode: true,
        demoModeIgnore: false,
        rentOnline: true,
        keysEncryptionKey: "cle-paiements",
        stripeSecretKey: "sk_test",
        stripeWebhookSecret: "whsec_x",
        stripeCurrencies: ["XOF", "EUR"],
        storeName: "Mon agence",
        paydunya: { masterKey: "pd-master", privateKey: "pd-prive", publicKey: "pd-public", token: "pd-jeton", mode: "live", currency: "EUR" },
      },
    });
  });

  it("une valeur vide pour NODE_ENV est conservée, pas remplacée par « development »", async () => {
    expect((await charger({ NODE_ENV: "" })).nodeEnv).toBe("");
  });
});

describe("URL publique du backend", () => {
  it("PUBLIC_BACKEND_URL l'emporte", async () => {
    const env = await charger({ PUBLIC_BACKEND_URL: "https://api.example", VERCEL_PROJECT_PRODUCTION_URL: "projet.vercel.app" });
    expect(env.publicBackendUrl).toBe("https://api.example");
  });

  it("une PUBLIC_BACKEND_URL vide retombe sur l'adresse Vercel, en https", async () => {
    const env = await charger({ PUBLIC_BACKEND_URL: "", VERCEL_PROJECT_PRODUCTION_URL: "projet.vercel.app" });
    expect(env.publicBackendUrl).toBe("https://projet.vercel.app");
  });

  it("sans adresse Vercel, retombe sur localhost avec le port configuré, en http", async () => {
    expect((await charger({ PUBLIC_BACKEND_URL: "", PORT: "5000" })).publicBackendUrl).toBe("http://localhost:5000");
    expect((await charger({ PUBLIC_BACKEND_URL: "" })).publicBackendUrl).toBe("http://localhost:4000");
  });
});

describe("booleans", () => {
  it("SMTP_SECURE, ENABLE_INTERNAL_CRON : « true » exactement", async () => {
    expect((await charger({ SMTP_SECURE: "true", ENABLE_INTERNAL_CRON: "true" })).smtp.secure).toBe(true);
    const autres = await charger({ SMTP_SECURE: "oui", ENABLE_INTERNAL_CRON: "1" });
    expect(autres.smtp.secure).toBe(false);
    expect(autres.enableInternalCron).toBe(false);
  });

  it("le paiement du loyer en ligne ne s'active que par « true » explicite", async () => {
    expect((await charger({ RENT_ONLINE_PAYMENTS: "true" })).payments.rentOnline).toBe(true);
    for (const valeur of ["1", "false", "oui", "TRUE", ""]) {
      expect((await charger({ RENT_ONLINE_PAYMENTS: valeur })).payments.rentOnline, valeur).toBe(false);
    }
  });
});

describe("devises Stripe et nom du magasin", () => {
  it("la liste se coupe sur la virgule, rogne les espaces, passe en majuscules et ignore les éléments vides", async () => {
    const env = await charger({ STRIPE_CURRENCIES: " eur, xof ,,usd ," });
    expect(env.payments.stripeCurrencies).toEqual(["EUR", "XOF", "USD"]);
    expect((await charger({ STRIPE_CURRENCIES: "eur;xof" })).payments.stripeCurrencies).toEqual(["EUR;XOF"]);
  });

  it("PAYMENTS_STORE_NAME l'emporte sur PAYDUNYA_STORE_NAME, qui l'emporte sur le nom par défaut", async () => {
    expect((await charger({ PAYMENTS_STORE_NAME: "A", PAYDUNYA_STORE_NAME: "B" })).payments.storeName).toBe("A");
    expect((await charger({ PAYDUNYA_STORE_NAME: "B" })).payments.storeName).toBe("B");
    expect((await charger({ PAYMENTS_STORE_NAME: "A" })).payments.storeName).toBe("A");
  });
});

describe("tarif WhatsApp, cron et nombres", () => {
  it("un tarif décimal est lu tel quel, un tarif absent ou illisible vaut 0,004", async () => {
    expect((await charger({ META_WHATSAPP_COST_UTILITY_USD: "0.0123" })).whatsapp.coutMessageUtilityUsd).toBe(0.0123);
    expect((await charger({ META_WHATSAPP_COST_UTILITY_USD: "0" })).whatsapp.coutMessageUtilityUsd).toBe(0);
    for (const valeur of ["abc", "", undefined]) {
      expect((await charger({ META_WHATSAPP_COST_UTILITY_USD: valeur })).whatsapp.coutMessageUtilityUsd, String(valeur)).toBe(0.004);
    }
  });

  it("la concurrence des envois n'est jamais inférieure à 1", async () => {
    expect((await charger({ CRON_ENVOIS_PARALLELES: "8" })).cronConcurrence).toBe(8);
    for (const valeur of ["0", "-3", "abc", ""]) {
      expect((await charger({ CRON_ENVOIS_PARALLELES: valeur })).cronConcurrence, valeur).toBe(1);
    }
  });

  it("le budget du cron est donné en secondes et lu en millisecondes", async () => {
    expect((await charger({ CRON_BUDGET_SECONDS: "10" })).cronBudgetMs).toBe(10_000);
  });
});

describe("démarrage et mode démo", () => {
  it("refuse de démarrer sans JWT_SECRET, en nommant la variable", async () => {
    process.env = {} as NodeJS.ProcessEnv;
    vi.resetModules();
    await expect(import("./env")).rejects.toThrow("Variable d'environnement manquante: JWT_SECRET");
  });

  it("le mode démo suit PAYMENTS_DEMO_MODE en local : actif par défaut, coupé par « false »", async () => {
    expect((await charger()).payments).toMatchObject({ demoMode: true, demoModeIgnore: false });
    expect((await charger({ PAYMENTS_DEMO_MODE: "false" })).payments).toMatchObject({ demoMode: false, demoModeIgnore: false });
  });

  it("sur un déploiement (NODE_ENV=production, ou VERCEL), le mode démo est ignoré, et signalé quand il était demandé", async () => {
    for (const variables of [{ NODE_ENV: "production" }, { VERCEL: "1" }]) {
      expect((await charger({ ...variables, PAYMENTS_DEMO_MODE: "true" })).payments, JSON.stringify(variables)).toMatchObject({
        demoMode: false,
        demoModeIgnore: true,
      });
      expect((await charger(variables)).payments, JSON.stringify(variables)).toMatchObject({ demoMode: false, demoModeIgnore: false });
    }
  });

  it("une clé TOTP valide est lue (32 octets), une clé invalide est signalée", async () => {
    const valide = await charger({ TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") });
    expect(valide.totpEncryptionKey).toHaveLength(32);
    expect(valide.totpEncryptionKeyInvalide).toBe(false);

    const invalide = await charger({ TOTP_ENCRYPTION_KEY: "pas-une-cle" });
    expect(invalide.totpEncryptionKey).toBeNull();
    expect(invalide.totpEncryptionKeyInvalide).toBe(true);
  });
});
