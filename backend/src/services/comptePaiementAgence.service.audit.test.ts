import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { agencyPaymentAccounts, agencySettings } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import {
  chargerCompteEncaissant,
  chiffrementDisponible,
  enregistrerCompteAgence,
  lireIdentifiantsAgence,
} from "./comptePaiementAgence.service";

/**
 * Audit par sabotage de comptePaiementAgence.service.ts : 85 variantes du code ont été introduites une à une.
 * Les tests existants (comptePaiementAgence.chiffrement.test.ts, .cycle.test.ts et ceux des contrôleurs) en attrapaient 70.
 * Les 15 autres se répartissent ainsi :
 *
 *  - 11 tuées par ce fichier : clé entourée d'espaces (rognée), clé hexadécimale en majuscules, de longueur exacte, sans
 *    caractère devant ni derrière, clé base64 de 33 octets refusée, message du refus 503, vecteur d'initialisation de 12 octets
 *    et étiquette de 16, secret enregistré tel quel (sans rognage), une seule valeur illisible (la clé privée) suffisant à
 *    traiter le compte comme non configuré, nom de l'agence lu dans SES réglages.
 *  - 4 équivalentes, non testables :
 *      · `if (!brute) return null` : une clé vide n'est ni du hexadécimal de 64 caractères, ni du base64 de 32 octets ;
 *      · `if (!cle) return null` dans `dechiffrer` : sans clé, `createDecipheriv` lève et le `catch` rend le même `null` ;
 *      · `if (!iv || !tag || !donnees) return null` : une partie absente fait lever `setAuthTag` ou `update`, même `null` ;
 *      · `return null` du `catch` remplacé par `""` : `lireIdentifiantsAgence` traite une chaîne vide comme un secret absent.
 */
const CLE_HEX = "ab".repeat(32);
const SECRETS = { masterKey: "MASTER-SECRETE-123456", privateKey: "PRIVEE-SECRETE-123456", token: "TOKEN-SECRET-WXYZ" };
const COMPTE = { ...SECRETS, mode: "live" as const, currency: "xof", enabled: true };

const cleOriginale = env.payments.keysEncryptionKey;
beforeEach(() => {
  env.payments.keysEncryptionKey = CLE_HEX;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  env.payments.keysEncryptionKey = cleOriginale;
  vi.restoreAllMocks();
});

describe("forme de la clé de chiffrement", () => {
  it("une clé entourée d'espaces ou de sauts de ligne est rognée avant d'être lue", async () => {
    env.payments.keysEncryptionKey = `  ${CLE_HEX}\n`;
    expect(chiffrementDisponible()).toBe(true);
    const manager = await createManager();
    await enregistrerCompteAgence(manager.id, COMPTE);

    expect(await lireIdentifiantsAgence(manager.id)).toMatchObject(SECRETS);
  });

  it("une clé hexadécimale en majuscules est acceptée, et lit ce qu'une clé en minuscules a écrit", async () => {
    const manager = await createManager();
    await enregistrerCompteAgence(manager.id, COMPTE);

    env.payments.keysEncryptionKey = CLE_HEX.toUpperCase();

    expect(chiffrementDisponible()).toBe(true);
    expect(await lireIdentifiantsAgence(manager.id)).toMatchObject(SECRETS);
  });

  it.each([
    ["65 caractères hexadécimaux", `${CLE_HEX}a`],
    ["66 caractères hexadécimaux", `${CLE_HEX}ab`],
    ["un caractère étranger devant les 64 hexadécimaux", `zz${CLE_HEX}`],
    ["un caractère étranger derrière les 64 hexadécimaux", `${CLE_HEX}zz`],
    ["un base64 de 33 octets", Buffer.alloc(33, 5).toString("base64")],
    ["un base64 de 31 octets", Buffer.alloc(31, 5).toString("base64")],
  ])("%s : le chiffrement n'est pas disponible", (_nom, cle) => {
    env.payments.keysEncryptionKey = cle;

    expect(chiffrementDisponible()).toBe(false);
  });
});

describe("refus d'enregistrer sans clé", () => {
  it("répond 503 avec son message", async () => {
    env.payments.keysEncryptionKey = "";
    const manager = await createManager();

    await expect(enregistrerCompteAgence(manager.id, COMPTE)).rejects.toMatchObject({
      statusCode: 503,
      message: "Le paiement en ligne des loyers n'est pas encore activé sur cette plateforme.",
      code: "AGENCY_PAYMENTS_UNAVAILABLE",
    });
  });
});

describe("valeur chiffrée en base", () => {
  it("est écrite en trois parties base64 : vecteur de 12 octets, étiquette de 16, puis les données", async () => {
    const manager = await createManager();
    await enregistrerCompteAgence(manager.id, COMPTE);

    const [ligne] = await testDb.select().from(agencyPaymentAccounts).where(eq(agencyPaymentAccounts.managerId, manager.id));
    for (const valeur of [ligne.masterKeyEnc, ligne.privateKeyEnc, ligne.tokenEnc]) {
      const parties = valeur.split(".");
      expect(parties).toHaveLength(3);
      expect(Buffer.from(parties[0], "base64")).toHaveLength(12);
      expect(Buffer.from(parties[1], "base64")).toHaveLength(16);
      expect(Buffer.from(parties[2], "base64").length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(ligne)).not.toContain(SECRETS.masterKey);
  });

  it("garde les secrets tels qu'ils sont saisis, espaces comprises (aucun rognage)", async () => {
    const manager = await createManager();
    await enregistrerCompteAgence(manager.id, { ...COMPTE, masterKey: "  clé avec espaces  ", token: " jeton " });

    const identifiants = await lireIdentifiantsAgence(manager.id);

    expect(identifiants?.masterKey).toBe("  clé avec espaces  ");
    expect(identifiants?.token).toBe(" jeton ");
  });
});

describe("identifiants illisibles", () => {
  it("une seule valeur altérée, même la clé privée, suffit à traiter le compte comme non configuré", async () => {
    const manager = await createManager();
    await enregistrerCompteAgence(manager.id, COMPTE);
    const [ligne] = await testDb.select().from(agencyPaymentAccounts).where(eq(agencyPaymentAccounts.managerId, manager.id));
    const partiesAlterees = ligne.privateKeyEnc.split(".");
    partiesAlterees[2] = Buffer.from("altéré").toString("base64");
    await testDb.update(agencyPaymentAccounts).set({ privateKeyEnc: partiesAlterees.join(".") }).where(eq(agencyPaymentAccounts.managerId, manager.id));

    expect(await lireIdentifiantsAgence(manager.id)).toBeNull();
  });
});

describe("nom de l'agence qui encaisse", () => {
  it("est lu dans les réglages de CETTE agence, pas dans ceux d'une autre", async () => {
    const autre = await createManager();
    await testDb.insert(agencySettings).values({ userId: autre.id, agencyName: "Agence voisine" });
    const manager = await createManager();
    await testDb.insert(agencySettings).values({ userId: manager.id, agencyName: "  Agence Teranga  " });
    await enregistrerCompteAgence(manager.id, COMPTE);

    const compte = await chargerCompteEncaissant(manager.id);

    expect(compte?.nomAgence).toBe("Agence Teranga");
  });
});
