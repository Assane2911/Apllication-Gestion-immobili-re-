import { generate } from "otplib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consommerCodeSecours,
  genererCodesSecours,
  genererQrCodeDataUrl,
  genererSecretTotp,
  verifierCodeTotp,
  verifierCodeTotpAvecPas,
} from "./totp.service";

/**
 * Audit par sabotage de totp.service.ts : 63 variantes du code ont été introduites une à une.
 * Les tests existants (totp.service.test.ts et ceux de l'authentification à deux facteurs) en attrapaient 47. Les 16 autres
 * se répartissent ainsi :
 *
 *  - 15 tuées par ce fichier : le QR code construit à partir de l'URL reçue, la tolérance d'horloge au pas près (30 s : un
 *    code expiré depuis plus de 30 s est refusé, un code de la période précédente est accepté), un code de secours qui fait
 *    planter otplib (10 caractères hexadécimaux) refusé proprement au lieu d'être accepté ou de lever, la forme des codes
 *    de secours (10 caractères hexadécimaux) et de leurs hachages (bcrypt, coût 10), le dernier hachage de la liste
 *    reconnu, et le numéro de pas (arrondi à l'inférieur, avec l'écart d'horloge).
 *  - 1 équivalente, non testable : `if (hashesJson === null) return null` au lieu de `if (!hashesJson)` : une chaîne vide
 *    n'est pas du JSON, `JSON.parse` lève et le même `null` est renvoyé.
 */
afterEach(() => {
  vi.useRealTimers();
});

/** 1 800 000 000 s : un multiple de 30, donc le tout début d'un pas de temps TOTP. */
const DEBUT_DE_PAS = 1_800_000_000;
const PAS = DEBUT_DE_PAS / 30;
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

async function codeA(epoch: number) {
  return generate({ secret: SECRET, epoch });
}

function maintenant(epochSecondes: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epochSecondes * 1000);
}

describe("QR code", () => {
  it("encode l'URL reçue : deux URL différentes donnent deux images différentes", async () => {
    const a = await genererQrCodeDataUrl("otpauth://totp/a?secret=AAAA");
    const b = await genererQrCodeDataUrl("otpauth://totp/b?secret=BBBB");

    expect(a).toMatch(/^data:image\/png;base64,/);
    expect(a).not.toBe(b);
    expect(a).toBe(await genererQrCodeDataUrl("otpauth://totp/a?secret=AAAA"));
  });
});

describe("tolérance d'horloge : ±30 s, pas une de plus ni une de moins", () => {
  it("le code de ce pas est accepté jusqu'à la dernière seconde du pas suivant", async () => {
    const code = await codeA(DEBUT_DE_PAS);

    maintenant(DEBUT_DE_PAS);
    expect(await verifierCodeTotp(SECRET, code)).toBe(true);
    maintenant(DEBUT_DE_PAS + 59);
    expect(await verifierCodeTotp(SECRET, code)).toBe(true);
  });

  it("le même code est refusé dès que son pas est sorti de la fenêtre, 60 s plus tard", async () => {
    const code = await codeA(DEBUT_DE_PAS);

    maintenant(DEBUT_DE_PAS + 60);
    expect(await verifierCodeTotp(SECRET, code)).toBe(false);
    maintenant(DEBUT_DE_PAS + 120);
    expect(await verifierCodeTotp(SECRET, code)).toBe(false);
  });

  it("un code du pas suivant (téléphone en avance de moins de 30 s) est accepté", async () => {
    const codeFutur = await codeA(DEBUT_DE_PAS + 30);

    maintenant(DEBUT_DE_PAS + 1);
    expect(await verifierCodeTotp(SECRET, codeFutur)).toBe(true);
  });
});

describe("code de secours soumis comme code TOTP", () => {
  it("un code de 10 caractères hexadécimaux est refusé proprement : ni accepté, ni exception", async () => {
    const { codes } = await genererCodesSecours();

    await expect(verifierCodeTotp(SECRET, codes[0])).resolves.toBe(false);
    await expect(verifierCodeTotpAvecPas(SECRET, codes[0])).resolves.toBeNull();
  });
});

describe("codes de secours : forme des codes et des hachages", () => {
  it("huit codes de 10 caractères hexadécimaux, chacun haché en bcrypt de coût 10", async () => {
    const { codes, hashes } = await genererCodesSecours();

    expect(codes).toHaveLength(8);
    for (const code of codes) expect(code).toMatch(/^[0-9a-f]{10}$/);
    expect(hashes).toHaveLength(8);
    for (const hash of hashes) expect(hash).toMatch(/^\$2[aby]\$10\$/);
    expect(hashes).not.toEqual(codes);
  });

  it("le dernier code de la liste est reconnu, et lui seul est retiré", async () => {
    const { codes, hashes } = await genererCodesSecours();

    const restant = await consommerCodeSecours(codes[7], JSON.stringify(hashes));

    expect(restant).toEqual(hashes.slice(0, 7));
  });

  it("un code reconnu n'est plus accepté sur la liste restante", async () => {
    const { codes, hashes } = await genererCodesSecours();
    const restant = await consommerCodeSecours(codes[7], JSON.stringify(hashes));

    expect(await consommerCodeSecours(codes[7], JSON.stringify(restant))).toBeNull();
  });
});

describe("numéro de pas retenu contre le rejeu", () => {
  it("à la fin d'un pas (après la mi-pas), le numéro est celui du pas en cours, arrondi à l'inférieur", async () => {
    const code = await codeA(DEBUT_DE_PAS);

    maintenant(DEBUT_DE_PAS + 20);

    expect(await verifierCodeTotpAvecPas(SECRET, code)).toBe(PAS);
  });

  it("un code du pas précédent (toléré) porte le numéro du pas précédent, pas celui du pas en cours", async () => {
    const codePrecedent = await codeA(DEBUT_DE_PAS - 30);

    maintenant(DEBUT_DE_PAS + 10);

    expect(await verifierCodeTotpAvecPas(SECRET, codePrecedent)).toBe(PAS - 1);
  });

  it("un code du pas suivant (téléphone en avance) porte le numéro du pas suivant", async () => {
    const codeFutur = await codeA(DEBUT_DE_PAS + 30);

    maintenant(DEBUT_DE_PAS + 1);

    expect(await verifierCodeTotpAvecPas(SECRET, codeFutur)).toBe(PAS + 1);
  });

  it("un code périmé ou faux n'a pas de numéro de pas", async () => {
    const code = await codeA(DEBUT_DE_PAS);

    maintenant(DEBUT_DE_PAS + 120);
    expect(await verifierCodeTotpAvecPas(SECRET, code)).toBeNull();
    expect(await verifierCodeTotpAvecPas(genererSecretTotp(), code)).toBeNull();
  });
});
