import { describe, expect, it } from "vitest";
import type { ZodError } from "zod";
import { estMotDePasseEvident, MOT_DE_PASSE_LONGUEUR_MIN, MOT_DE_PASSE_OCTETS_MAX, motDePasseSchema, refuserMotDePasseDeLAdresse, reprendLAdresse } from "./motDePasse";

// Audit par sabotage de motDePasse.ts : liste complète des mots refusés, bornes de longueur et d'octets, messages et codes
// exacts, comparaison avec l'adresse e-mail (espaces, casse, partie locale de 4 caractères).

/** Tous les mots de la liste, recopiés : un mot retiré de la liste ne doit pas passer inaperçu. */
const MOTS_COURANTS = [
  "12345678",
  "123456789",
  "1234567890",
  "12345678910",
  "11111111",
  "00000000",
  "87654321",
  "98765432",
  "987654321",
  "password",
  "password1",
  "password12",
  "password123",
  "passw0rd",
  "p@ssw0rd",
  "p@ssword",
  "pass1234",
  "motdepasse",
  "motdepasse1",
  "motdepasse123",
  "mdp12345",
  "mdp123456",
  "azertyui",
  "azertyuiop",
  "azerty123",
  "azerty1234",
  "azerty12",
  "qwertyui",
  "qwertyuiop",
  "qwerty12",
  "qwerty123",
  "qwerty1234",
  "qwertz123",
  "abcd1234",
  "abcdefgh",
  "abcdefg1",
  "abc12345",
  "abc123456",
  "1q2w3e4r",
  "1q2w3e4r5t",
  "1qaz2wsx",
  "q1w2e3r4",
  "iloveyou",
  "jetaime1",
  "jetaime123",
  "bonjour1",
  "bonjour123",
  "bienvenue",
  "bienvenue1",
  "soleil123",
  "doudou123",
  "football",
  "football1",
  "marseille",
  "marseille13",
  "senegal221",
  "senegal123",
  "dakar2020",
  "admin123",
  "administrator",
  "welcome1",
  "welcome123",
  "letmein1",
  "letmein123",
  "changeme",
  "changeme1",
  "azerty@123",
  "immobilier",
  "immobilier1",
  "gestion123",
  "immoplatform",
  "immoplatform1",
  "immoplatformpro",
];

type Probleme = { code: string; message: string; params?: Record<string, unknown>; path: PropertyKey[] };
const problemes = (valeur: string): Probleme[] => {
  const r = motDePasseSchema.safeParse(valeur);
  return r.success ? [] : (r.error.issues as unknown as Probleme[]);
};

describe("liste des mots de passe courants", () => {
  it("refuse chacun des 73 mots de la liste, et sa version en majuscules", () => {
    for (const mot of MOTS_COURANTS) {
      expect(estMotDePasseEvident(mot), mot).toBe(true);
      expect(estMotDePasseEvident(mot.toUpperCase()), mot.toUpperCase()).toBe(true);
    }
  });

  it("ne refuse pas un mot qui n'est pas dans la liste, ni la chaîne vide", () => {
    expect(estMotDePasseEvident("")).toBe(false);
    expect(estMotDePasseEvident("password1234")).toBe(false);
    expect(estMotDePasseEvident("ab")).toBe(false);
    expect(estMotDePasseEvident("aab")).toBe(false);
  });

  it("refuse un caractère répété, quel que soit le caractère, mais pas deux caractères alternés", () => {
    expect(estMotDePasseEvident("kkkkkkkkkk")).toBe(true);
    expect(estMotDePasseEvident("é".repeat(12))).toBe(true);
    expect(estMotDePasseEvident("abababababab")).toBe(false);
  });
});

describe("longueur minimale", () => {
  it("8 caractères minimum : 7 refusé avec son message, 8 accepté", () => {
    expect(MOT_DE_PASSE_LONGUEUR_MIN).toBe(8);
    const court = problemes("Ab1!xyz");
    expect(court).toHaveLength(1);
    expect(court[0].code).toBe("too_small");
    expect(court[0].message).toBe("Le mot de passe doit contenir au moins 8 caractères");
    expect(problemes("Ab1!xyzq")).toEqual([]);
  });
});

describe("longueur maximale", () => {
  it("1 024 caractères au plus : au-delà, un refus de taille s'ajoute à celui des octets", () => {
    const base = "Ab1!".repeat(300); // 1 200 caractères variés
    const mille24 = problemes(base.slice(0, 1024));
    expect(mille24.map((p) => p.code)).toEqual(["custom"]); // seulement les octets
    const mille25 = problemes(base.slice(0, 1025));
    expect(mille25.map((p) => p.code).sort()).toEqual(["custom", "too_big"]);
  });
});

describe("limite en octets", () => {
  it("compte les octets UTF-8 : 36 caractères de 2 octets passent, 37 non", () => {
    expect(problemes("éà".repeat(18))).toEqual([]); // 36 caractères, 72 octets
    const trop = problemes("éà".repeat(18) + "é"); // 37 caractères, 74 octets
    expect(trop).toHaveLength(1);
    expect(trop[0].code).toBe("custom");
  });

  it("refuse 80 octets faits de caractères accentués variés, alors qu'ils ne font que 40 caractères", () => {
    expect(problemes("éè".repeat(20)).map((p) => p.params?.code)).toEqual(["PASSWORD_TOO_LONG"]);
  });

  it("le refus porte son message, son code et la limite à insérer dans la traduction", () => {
    const [probleme] = problemes("Ab1!".repeat(19)); // 76 octets
    expect(probleme.message).toBe(
      `Le mot de passe ne peut pas dépasser ${MOT_DE_PASSE_OCTETS_MAX} octets (environ ${MOT_DE_PASSE_OCTETS_MAX} caractères ; les accents et symboles en comptent davantage).`
    );
    expect(probleme.message).toContain("72 octets (environ 72 caractères");
    expect(probleme.params).toEqual({ code: "PASSWORD_TOO_LONG", values: { max: 72 } });
  });
});

describe("mot de passe évident dans le schéma", () => {
  it("le refus porte son message et son code", () => {
    const [probleme] = problemes("azertyuiop");
    expect(probleme.message).toBe("Ce mot de passe est trop courant ou trop prévisible : choisissez-en un plus personnel, d'au moins 8 caractères.");
    expect(probleme.params).toEqual({ code: "PASSWORD_TOO_COMMON" });
  });

  it("un mot de passe ordinaire est accepté", () => {
    expect(problemes("Dakar#Plateau2026")).toEqual([]);
  });
});

describe("mot de passe repris de l'adresse e-mail", () => {
  it("ignore les espaces et la casse, de chaque côté", () => {
    expect(reprendLAdresse("user@exemple.fr", "  user@exemple.fr")).toBe(true);
    expect(reprendLAdresse("user@exemple.fr", "user@exemple.fr  ")).toBe(true);
    expect(reprendLAdresse("user@exemple.fr", "User@Exemple.FR")).toBe(true);
    expect(reprendLAdresse("  user@exemple.fr  ", "user@exemple.fr")).toBe(true);
    expect(reprendLAdresse("USER@EXEMPLE.FR", "user@exemple.fr")).toBe(true);
  });

  it("la partie locale compte à partir de 4 caractères, avec les mêmes tolérances", () => {
    expect(reprendLAdresse("jean", "jean@exemple.fr")).toBe(true); // exactement 4
    expect(reprendLAdresse("JEAN", "jean@exemple.fr")).toBe(true);
    expect(reprendLAdresse("  jean  ", "jean@exemple.fr")).toBe(true);
    expect(reprendLAdresse("jean", "  Jean@exemple.fr ")).toBe(true);
    expect(reprendLAdresse("jea", "jea@exemple.fr")).toBe(false); // 3 : trop courte
    expect(reprendLAdresse("exemple.fr", "jean@exemple.fr")).toBe(false); // la partie après @ ne compte pas
    expect(reprendLAdresse("jean-pierre", "jean@exemple.fr")).toBe(false);
  });

  it("une adresse sans @ n'a pas de partie locale distincte : seule l'adresse entière est reprise", () => {
    expect(reprendLAdresse("abcdef", "abcdef")).toBe(true);
    expect(reprendLAdresse("abcdefgh", "abcdef")).toBe(false);
  });
});

describe("refuserMotDePasseDeLAdresse", () => {
  function refus(motDePasse: string, email: string): ZodError | null {
    try {
      refuserMotDePasseDeLAdresse(motDePasse, email);
      return null;
    } catch (e) {
      return e as ZodError;
    }
  }

  it("ne lève rien quand le mot de passe est différent de l'adresse", () => {
    expect(refus("Dakar#Plateau2026", "jean@exemple.fr")).toBeNull();
  });

  it("lève une erreur de validation sur le champ password, avec son message et son code", () => {
    const erreur = refus("jean@exemple.fr", "jean@exemple.fr");
    expect(erreur).not.toBeNull();
    expect(erreur!.issues).toHaveLength(1);
    expect(erreur!.issues[0]).toMatchObject({
      code: "custom",
      path: ["password"],
      message: "Le mot de passe ne doit pas reprendre votre adresse e-mail.",
      params: { code: "PASSWORD_IS_EMAIL" },
    });
  });
});
