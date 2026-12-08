import { describe, expect, it } from "vitest";
import {
  LIBELLES_ROLES_EQUIPE,
  MAX_COLLABORATEURS,
  normaliserChemin,
  peutOuvrirPieceSensible,
  ROLE_EQUIPE_INVITATION_PAR_DEFAUT,
  ROLE_EQUIPE_PAR_DEFAUT,
  ROLES_EQUIPE,
  roleEquipeEffectif,
  roleEquipeValide,
  type RoleEquipe,
  verifierAutorisationEquipe,
} from "./rolesEquipe";

/**
 * Audit par sabotage de rolesEquipe.ts, la matrice des droits des collaborateurs : 259 variantes du code ont été introduites
 * une à une. Les tests existants en attrapaient 159. Les 100 autres se répartissent ainsi :
 *
 *  - 95 tuées : plafond de collaborateurs et liste des rôles écrits en toutes lettres, libellés, rôle lecture seule admis aux
 *    actions personnelles, nom normalisé d'un chemin (ancre, barres doublées, racine), rôles admis à ouvrir une pièce
 *    sensible, verbes en minuscules, `HEAD` et `OPTIONS` traités comme des lectures, et SURTOUT l'ancrage de chacune des
 *    règles de la matrice (écritures et lectures sensibles) : un chemin qui ne fait que CONTENIR une route de la matrice, devant
 *    ou derrière, n'en hérite ni l'autorisation ni la restriction. Le tableau ci-dessous reprend la matrice en toutes lettres,
 *    route par route : il pèse chaque règle pour chaque rôle.
 *  - 5 survivantes sans enjeu : 2 variantes générées par le script d'audit pour la fin des règles `/activity-log` et `/conservation`
 *    étaient en réalité identiques au code d'origine (l'expression de remplacement ne trouvait pas le `$` à retirer) ; elles ne
 *    comptent pas comme des mutations. Et 3 équivalentes, non testables : `typeof valeur === "string"` dans `roleEquipeValide` (une valeur qui n'est pas une chaîne
 *    n'appartient jamais à la liste) ; `ID` qui accepterait un identifiant vide (`[^/]*`), car la normalisation retire déjà
 *    les barres doublées ou finales qui le produiraient ; `/\/$/` au lieu de `/\/+$/` (les barres finales multiples sont déjà
 *    réduites à une par l'étape précédente).
 */
const RESTREINTS: RoleEquipe[] = ["AGENT", "ACCOUNTANT", "READ_ONLY"];
const ok = (role: RoleEquipe, methode: string, url: string) => verifierAutorisationEquipe(role, methode, url).autorise;

describe("constantes écrites en toutes lettres", () => {
  it("le plafond de collaborateurs est de 25", () => {
    expect(MAX_COLLABORATEURS).toBe(25);
  });

  it("les quatre rôles, dans cet ordre, avec leurs libellés", () => {
    expect([...ROLES_EQUIPE]).toEqual(["FULL", "AGENT", "ACCOUNTANT", "READ_ONLY"]);
    expect(LIBELLES_ROLES_EQUIPE).toEqual({
      FULL: "Gestionnaire (tous les droits)",
      AGENT: "Agent",
      ACCOUNTANT: "Comptable",
      READ_ONLY: "Lecture seule",
    });
  });

  it("rôle par défaut (droits d'avant) et rôle proposé à l'invitation (le moins de droits utiles)", () => {
    expect(ROLE_EQUIPE_PAR_DEFAUT).toBe("FULL");
    expect(ROLE_EQUIPE_INVITATION_PAR_DEFAUT).toBe("AGENT");
  });

  it("seules les quatre valeurs connues sont des rôles valides, les autres échouent fermées en lecture seule", () => {
    for (const r of ROLES_EQUIPE) expect(roleEquipeValide(r)).toBe(true);
    for (const v of ["SUPERADMIN", "agent", "", null, undefined, 3]) {
      expect(roleEquipeValide(v)).toBe(false);
    }
    expect(roleEquipeEffectif("agent")).toBe("READ_ONLY");
    expect(roleEquipeEffectif(null)).toBe("FULL");
    expect(roleEquipeEffectif(undefined)).toBe("FULL");
  });
});

describe("pièces personnelles sensibles", () => {
  it("le propriétaire de l'agence (aucun rôle d'équipe), le rôle complet et l'agent y accèdent ; le comptable et la lecture seule non", () => {
    expect(peutOuvrirPieceSensible(undefined)).toBe(true);
    expect(peutOuvrirPieceSensible("FULL")).toBe(true);
    expect(peutOuvrirPieceSensible("AGENT")).toBe(true);
    expect(peutOuvrirPieceSensible("ACCOUNTANT")).toBe(false);
    expect(peutOuvrirPieceSensible("READ_ONLY")).toBe(false);
  });
});

describe("normalisation du chemin", () => {
  it.each([
    ["/api/x#ancre", "/x"],
    ["/api/x?a=1#ancre", "/x"],
    ["/api//tenants///t1//export", "/tenants/t1/export"],
    ["/API/Tenants/T1/Export/", "/tenants/t1/export"],
    ["/", "/"],
    ["/api/", "/"],
    ["", "/"],
    ["/api/properties///", "/properties"],
  ])("%s → %s", (entree, attendu) => {
    expect(normaliserChemin(entree)).toBe(attendu);
  });
});

describe("verbes", () => {
  it("la casse du verbe ne change rien : un verbe en minuscules est traité comme en majuscules", () => {
    expect(ok("AGENT", "post", "/properties")).toBe(true);
    expect(ok("READ_ONLY", "post", "/properties")).toBe(false);
    expect(ok("AGENT", "get", "/tenants/t1/id-document-url")).toBe(true);
    expect(ok("ACCOUNTANT", "get", "/tenants/t1/id-document-url")).toBe(false);
  });

  it("HEAD et OPTIONS sont des lectures : permises à tout rôle hors lecture sensible", () => {
    for (const role of RESTREINTS) {
      expect(ok(role, "HEAD", "/properties"), `HEAD ${role}`).toBe(true);
      expect(ok(role, "OPTIONS", "/properties"), `OPTIONS ${role}`).toBe(true);
      expect(ok(role, "GET", "/properties"), `GET ${role}`).toBe(true);
    }
    expect(ok("AGENT", "HEAD", "/tenants/t1/export")).toBe(false);
    expect(ok("AGENT", "OPTIONS", "/tenants/t1/export")).toBe(false);
  });

  it("le rôle complet fait tout, même une écriture que personne d'autre ne peut faire", () => {
    expect(ok("FULL", "DELETE", "/properties/p1")).toBe(true);
    expect(ok("FULL", "GET", "/tenants/t1/export")).toBe(true);
  });
});

/** Écritures de la matrice : un exemple de chemin par règle, et les rôles (hors FULL) qui y ont droit. */
type Ecriture = { methode: string; chemin: string; roles: RoleEquipe[]; ouvert?: boolean };
const TOUS: RoleEquipe[] = ["AGENT", "ACCOUNTANT", "READ_ONLY"];
const ECRITURES: Ecriture[] = [
  { methode: "POST", chemin: "/auth/login", roles: TOUS, ouvert: true },
  { methode: "DELETE", chemin: "/auth/session", roles: TOUS, ouvert: true },
  { methode: "POST", chemin: "/notifications/seen", roles: TOUS },
  { methode: "POST", chemin: "/notifications/read", roles: TOUS },
  { methode: "POST", chemin: "/suggestions", roles: TOUS },
  { methode: "POST", chemin: "/properties", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/properties/p1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/tenants", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/tenants/t1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/tenants/t1/portal-account", roles: ["AGENT"] },
  { methode: "POST", chemin: "/owners", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/owners/o1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/owners/o1/invite", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts/c1/scan", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts/c1/renew", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts/c1/rent-revisions", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts/c1/guarantors", roles: ["AGENT"] },
  { methode: "POST", chemin: "/contracts/c1/cotenants", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/contracts/c1/guarantors/g1", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/contracts/c1", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/contracts/c1/deposit-refund", roles: ["AGENT"] },
  { methode: "POST", chemin: "/inspections", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/inspections/i1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/listings", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/listings/l1", roles: ["AGENT"] },
  { methode: "PATCH", chemin: "/listings/leads/ld1", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/issues/i1/status", roles: ["AGENT"] },
  { methode: "POST", chemin: "/vendors", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/vendors/v1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/insurance-policies", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/insurance-policies/ip1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/messages/c1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/stored-documents", roles: ["AGENT"] },
  { methode: "PUT", chemin: "/stored-documents/d1", roles: ["AGENT"] },
  { methode: "POST", chemin: "/import", roles: ["AGENT"] },
  { methode: "POST", chemin: "/import/preview", roles: ["AGENT"] },
  { methode: "POST", chemin: "/invoices/send-monthly-reminders", roles: ["AGENT", "ACCOUNTANT"] },
  { methode: "POST", chemin: "/invoices/i1/send-reminder", roles: ["AGENT", "ACCOUNTANT"] },
  { methode: "POST", chemin: "/contracts/c1/formal-notices", roles: ["AGENT", "ACCOUNTANT"] },
  { methode: "POST", chemin: "/invoices/i1/mark-paid", roles: ["ACCOUNTANT"] },
  { methode: "POST", chemin: "/invoices/i1/cancel", roles: ["ACCOUNTANT"] },
  { methode: "POST", chemin: "/expenses", roles: ["ACCOUNTANT"] },
  { methode: "DELETE", chemin: "/expenses/e1", roles: ["ACCOUNTANT"] },
  { methode: "POST", chemin: "/crg/o1/payouts", roles: ["ACCOUNTANT"] },
  { methode: "DELETE", chemin: "/crg/o1/payouts/p1", roles: ["ACCOUNTANT"] },
];

describe("matrice des écritures, route par route", () => {
  it.each(ECRITURES)("$methode $chemin : permis à $roles, refusé aux autres rôles restreints", ({ methode, chemin, roles }) => {
    for (const role of RESTREINTS) {
      expect(ok(role, methode, `/api${chemin}`), `${role} ${methode} ${chemin}`).toBe(roles.includes(role));
    }
    expect(ok("FULL", methode, `/api${chemin}`)).toBe(true);
  });

  it.each(ECRITURES)("$methode $chemin : une route qui ne fait que le contenir, devant, n'est permise à aucun rôle restreint", ({ methode, chemin }) => {
    for (const role of RESTREINTS) {
      expect(ok(role, methode, `/zz${chemin}`), `${role} ${methode} /zz${chemin}`).toBe(false);
    }
  });

  it.each(ECRITURES.filter((e) => !e.ouvert))(
    "$methode $chemin : une route qui le prolonge d'un segment n'est permise à aucun rôle restreint",
    ({ methode, chemin }) => {
      for (const role of RESTREINTS) {
        expect(ok(role, methode, `${chemin}/zz`), `${role} ${methode} ${chemin}/zz`).toBe(false);
      }
    }
  );

  it("les actions personnelles (/auth/…) se prolongent librement : c'est le principe de cette règle, ouverte à tous les verbes d'écriture", () => {
    for (const role of RESTREINTS) {
      for (const methode of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(ok(role, methode, "/auth/n-importe/quoi"), `${role} ${methode}`).toBe(true);
      }
    }
  });
});

/** Lectures sensibles : exemple de chemin et rôles (hors FULL) qui peuvent les lire. */
const SENSIBLES: Array<{ chemin: string; roles: RoleEquipe[] }> = [
  { chemin: "/tenants/t1/export", roles: [] },
  { chemin: "/owners/o1/export", roles: [] },
  { chemin: "/personnes/export", roles: [] },
  { chemin: "/activity-log", roles: [] },
  { chemin: "/activity-log/page/2", roles: [] },
  { chemin: "/conservation", roles: [] },
  { chemin: "/conservation/echeances", roles: [] },
  { chemin: "/tenants/t1/id-document-url", roles: ["AGENT"] },
  { chemin: "/fiscal/grand-livre", roles: ["ACCOUNTANT"] },
  { chemin: "/fiscal/fec", roles: ["ACCOUNTANT"] },
  { chemin: "/fiscal/syscohada", roles: ["ACCOUNTANT"] },
  { chemin: "/expenses/export", roles: ["ACCOUNTANT"] },
];

describe("matrice des lectures sensibles, route par route", () => {
  it.each(SENSIBLES)("GET $chemin : permis à $roles, refusé aux autres rôles restreints", ({ chemin, roles }) => {
    for (const role of RESTREINTS) {
      expect(ok(role, "GET", `/api${chemin}`), `${role} ${chemin}`).toBe(roles.includes(role));
    }
    expect(ok("FULL", "GET", `/api${chemin}`)).toBe(true);
  });

  it.each(SENSIBLES)("GET $chemin : une route qui ne fait que le contenir, devant, n'est pas sensible", ({ chemin }) => {
    for (const role of RESTREINTS) {
      expect(ok(role, "GET", `/zz${chemin}`), `${role} /zz${chemin}`).toBe(true);
    }
  });

  it.each(SENSIBLES.filter((s) => !s.chemin.includes("/activity-log") && !s.chemin.includes("/conservation")))(
    "GET $chemin : une route qui le prolonge d'un segment n'est pas sensible",
    ({ chemin }) => {
      for (const role of RESTREINTS) {
        expect(ok(role, "GET", `${chemin}/zz`), `${role} ${chemin}/zz`).toBe(true);
      }
    }
  );

  it("le journal d'activité et la conservation sont sensibles avec leurs sous-routes, mais pas avec un nom qui les prolonge sans séparateur", () => {
    for (const role of RESTREINTS) {
      expect(ok(role, "GET", "/activity-logs"), role).toBe(true);
      expect(ok(role, "GET", "/conservations"), role).toBe(true);
      expect(ok(role, "GET", "/activity-log/zz"), role).toBe(false);
      expect(ok(role, "GET", "/conservation/zz"), role).toBe(false);
    }
  });
});

describe("lecture seule : seules les actions personnelles sont permises", () => {
  it("peut se connecter, marquer ses notifications lues et suggérer, mais rien d'autre", () => {
    expect(ok("READ_ONLY", "POST", "/auth/logout")).toBe(true);
    expect(ok("READ_ONLY", "POST", "/notifications/seen")).toBe(true);
    expect(ok("READ_ONLY", "POST", "/suggestions")).toBe(true);
    expect(ok("READ_ONLY", "POST", "/properties")).toBe(false);
    expect(ok("READ_ONLY", "DELETE", "/expenses/e1")).toBe(false);
  });
});
