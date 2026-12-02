import { eq } from "drizzle-orm";
import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { contractCotenants, tenants } from "../db/schema";
import type { AuthPayload } from "../middleware/auth";
import { createContract, createManager, createOwner, createOwnerPortalUser, createProperty, createTenant, createTenantPortalUser } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import {
  assertAccesLocataireOuGestionnaire,
  assertOwnership,
  chargerCompteCourant,
  chargerLocataireDuCompte,
  chargerProprietaireDuCompte,
  estLocataireDuBail,
  ficheLocataireDuCompte,
  idLocataireDuCompte,
} from "./authorization";
import { ApiError } from "./asyncHandler";

/**
 * Audit par sabotage de utils/authorization.ts (isolation entre agences, accès locataire et propriétaire, comptes disparus).
 * 65 mutations ont été jouées contre les tests qui traversent ce module (portails, messagerie, colocation, authentification) :
 * 23 survivaient. Ce fichier en tue 22 ; la dernière n'a aucun effet observable.
 *
 * Six des huit fonctions n'avaient AUCUN test direct : elles n'étaient exercées qu'à travers les routes, et un refus qui change de
 * code ou de statut n'y était pas vu. Les appels ci-dessous sont directs, avec une requête minimale, et vérifient le statut, le code
 * et le message de chaque refus.
 *
 * Mutation qui n'a AUCUN effet observable (équivalente), donc volontairement non testée :
 *  - retirer `if (!moi) return false` dans `estLocataireDuBail` : sans fiche, la lecture de la colocation avec un identifiant nul ne
 *    trouve aucune ligne et renvoie `false` de toute façon ; la garde ne sert qu'à épargner une requête.
 */

/** Requête minimale : seul ce que lisent les fonctions de ce module. */
const requete = (user?: Partial<AuthPayload>, extra: Record<string, unknown> = {}) =>
  ({ user: user ? { userId: "u-inconnu", role: "MANAGER", ...user } : undefined, ...extra }) as unknown as Request;

/** Capture le refus d'un appel : l'erreur de l'API, ou un échec du test si rien n'est refusé (ou si l'erreur est autre). */
async function refus(appel: () => unknown): Promise<ApiError> {
  try {
    await appel();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("aucun refus");
}

describe("chargerCompteCourant", () => {
  it("refuse une requête sans utilisateur : 401, AUTH_REQUIRED", async () => {
    const e = await refus(() => chargerCompteCourant(requete()));
    expect(e).toMatchObject({ statusCode: 401, code: "AUTH_REQUIRED", message: "Authentification requise" });
  });

  it("reprend le compte déjà chargé par la requête, sans relire la base", async () => {
    const compte = { id: "deja-charge", email: "x@test.local" };
    const res = await chargerCompteCourant(requete({ userId: "n-existe-pas" }, { compteCourant: compte }));
    expect(res).toBe(compte);
  });

  it("lit en base le compte désigné par le jeton, et lui seul", async () => {
    const premier = await createManager();
    const second = await createManager();

    const res = await chargerCompteCourant(requete({ userId: second.id }));

    expect(res.id).toBe(second.id);
    expect(res.id).not.toBe(premier.id);
  });

  it("refuse un compte qui n'existe plus : 401, ACCOUNT_GONE, pour que le client se déconnecte", async () => {
    await createManager();
    const e = await refus(() => chargerCompteCourant(requete({ userId: "supprime" })));
    expect(e).toMatchObject({ statusCode: 401, code: "ACCOUNT_GONE", message: "Ce compte n'existe plus. Veuillez vous reconnecter." });
  });
});

describe("assertAccesLocataireOuGestionnaire", () => {
  // [rôle, est le locataire du contrat, est le gestionnaire du bien, accès attendu]
  it.each([
    ["TENANT", true, false, true],
    ["TENANT", true, true, true],
    ["TENANT", false, true, false],
    ["TENANT", false, false, false],
    ["MANAGER", false, true, true],
    ["MANAGER", true, true, true],
    ["MANAGER", true, false, false],
    ["MANAGER", false, false, false],
    ["ADMIN", true, true, false],
    ["OWNER", true, true, false],
  ] as const)("%s (locataire du bail : %s, gestionnaire du bien : %s) : accès %s", (role, locataire, gestionnaire, autorise) => {
    const appel = () => assertAccesLocataireOuGestionnaire(role, locataire, gestionnaire);
    if (autorise) {
      expect(appel).not.toThrow();
      return;
    }
    try {
      appel();
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ statusCode: 403, code: "ACCESS_DENIED", message: "Accès refusé" });
      return;
    }
    throw new Error("aucun refus");
  });

  it("avec « introuvable », le refus devient un 404 identique à celui d'un identifiant inventé, avec son message et son code", () => {
    const introuvable = { message: "Bail introuvable", code: "CONTRACT_NOT_FOUND" };
    const refuse = [
      () => assertAccesLocataireOuGestionnaire("TENANT", false, true, introuvable),
      () => assertAccesLocataireOuGestionnaire("MANAGER", true, false, introuvable),
      () => assertAccesLocataireOuGestionnaire("ADMIN", true, true, introuvable),
    ];
    for (const appel of refuse) {
      try {
        appel();
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect(err).toMatchObject({ statusCode: 404, code: "CONTRACT_NOT_FOUND", message: "Bail introuvable" });
        continue;
      }
      throw new Error("aucun refus");
    }
    // Et il n'empêche pas l'accès légitime.
    expect(() => assertAccesLocataireOuGestionnaire("TENANT", true, false, introuvable)).not.toThrow();
    expect(() => assertAccesLocataireOuGestionnaire("MANAGER", false, true, introuvable)).not.toThrow();
  });
});

describe("assertOwnership", () => {
  const MOI = "gestionnaire-1";

  it("laisse passer une ressource du gestionnaire", () => {
    expect(() => assertOwnership({ managerId: MOI }, (r) => r.managerId, MOI, "Introuvable")).not.toThrow();
  });

  it("lit le gestionnaire par l'accesseur fourni, pour les ressources jointes", () => {
    const ligne = { property: { managerId: MOI } };
    expect(() => assertOwnership(ligne, (r) => r.property.managerId, MOI, "Introuvable")).not.toThrow();
    expect(() => assertOwnership(ligne, (r) => r.property.managerId, "autre", "Introuvable")).toThrow(ApiError);
  });

  it.each([
    ["absente (null)", null],
    ["absente (undefined)", undefined],
  ] as const)("refuse une ressource %s en 404, sans erreur technique", async (_nom, entite) => {
    const e = await refus(() => assertOwnership(entite as { managerId: string } | null | undefined, (r) => r.managerId, MOI, "Bien introuvable", 404, "PROPERTY_NOT_FOUND"));
    expect(e).toMatchObject({ statusCode: 404, code: "PROPERTY_NOT_FOUND", message: "Bien introuvable" });
  });

  it("refuse la ressource d'un AUTRE gestionnaire, comme si elle n'existait pas (404)", async () => {
    const e = await refus(() => assertOwnership({ managerId: "autre" }, (r) => r.managerId, MOI, "Bien introuvable"));
    expect(e).toMatchObject({ statusCode: 404, message: "Bien introuvable" });
    expect(e.code).toBeUndefined();
  });

  it("porte le statut et le code demandés, et le message donné", async () => {
    const e = await refus(() => assertOwnership({ managerId: "autre" }, (r) => r.managerId, MOI, "Accès interdit", 403, "FORBIDDEN"));
    expect(e).toMatchObject({ statusCode: 403, code: "FORBIDDEN", message: "Accès interdit" });
  });
});

describe("chargerProprietaireDuCompte", () => {
  it("renvoie la fiche rattachée au compte connecté, et non celle d'un autre propriétaire", async () => {
    const manager = await createManager();
    const ownerA = await createOwner(manager.id, { email: "a@owner.test" });
    const ownerB = await createOwner(manager.id, { email: "b@owner.test" });
    await createOwnerPortalUser(ownerA);
    const compteB = await createOwnerPortalUser(ownerB);

    const fiche = await chargerProprietaireDuCompte(requete({ userId: compteB.id, role: "OWNER" }));

    expect(fiche.id).toBe(ownerB.id);
  });

  it("refuse un compte sans fiche : 403, OWNER_NOT_LINKED", async () => {
    const manager = await createManager();
    const e = await refus(() => chargerProprietaireDuCompte(requete({ userId: manager.id, role: "OWNER" })));
    expect(e).toMatchObject({ statusCode: 403, code: "OWNER_NOT_LINKED", message: "Aucune fiche propriétaire n'est rattachée à ce compte." });
  });
});

describe("ficheLocataireDuCompte", () => {
  async function locataireAvecCompte() {
    const manager = await createManager();
    const tenant = await createTenant(manager.id);
    const compte = await createTenantPortalUser(tenant);
    return { manager, tenant, compte };
  }

  it("renvoie la fiche du compte locataire, la met en cache sur la requête, et ne relit pas la base ensuite", async () => {
    const { tenant, compte } = await locataireAvecCompte();
    const req = requete({ userId: compte.id, role: "TENANT" });

    const premiere = await ficheLocataireDuCompte(req);
    expect(premiere?.id).toBe(tenant.id);
    expect(req.ficheLocataire?.id).toBe(tenant.id);

    // La fiche est détachée du compte : la requête garde la réponse déjà donnée.
    await testDb.update(tenants).set({ userId: null }).where(eq(tenants.id, tenant.id));
    const seconde = await ficheLocataireDuCompte(req);
    expect(seconde?.id).toBe(tenant.id);
  });

  it("renvoie la fiche du compte connecté, pas celle d'un autre locataire", async () => {
    const manager = await createManager();
    const tenantA = await createTenant(manager.id);
    const tenantB = await createTenant(manager.id);
    await createTenantPortalUser(tenantA);
    const compteB = await createTenantPortalUser(tenantB);

    const fiche = await ficheLocataireDuCompte(requete({ userId: compteB.id, role: "TENANT" }));

    expect(fiche?.id).toBe(tenantB.id);
  });

  it("un compte qui n'est pas locataire n'a pas de fiche locataire, même si une fiche porte son identifiant", async () => {
    const manager = await createManager();
    const tenant = await createTenant(manager.id);
    await testDb.update(tenants).set({ userId: manager.id }).where(eq(tenants.id, tenant.id));
    const req = requete({ userId: manager.id, role: "MANAGER" });

    expect(await ficheLocataireDuCompte(req)).toBeNull();
    expect(req.ficheLocataire).toBeNull();
  });

  it("une absence déjà mise en cache est respectée, sans nouvelle lecture", async () => {
    const { compte } = await locataireAvecCompte();
    const req = requete({ userId: compte.id, role: "TENANT" }, { ficheLocataire: null });

    expect(await ficheLocataireDuCompte(req)).toBeNull();
  });

  it("un locataire sans fiche reçoit null (et non undefined), mis en cache", async () => {
    const manager = await createManager();
    const req = requete({ userId: manager.id, role: "TENANT" });

    const fiche = await ficheLocataireDuCompte(req);

    expect(fiche).toBeNull();
    expect(req.ficheLocataire).toBeNull();
  });
});

describe("chargerLocataireDuCompte et idLocataireDuCompte", () => {
  it("renvoie la fiche, ou refuse en 403 TENANT_NOT_LINKED quand le compte n'en a pas", async () => {
    const manager = await createManager();
    const tenant = await createTenant(manager.id);
    const compte = await createTenantPortalUser(tenant);

    expect((await chargerLocataireDuCompte(requete({ userId: compte.id, role: "TENANT" }))).id).toBe(tenant.id);

    const e = await refus(() => chargerLocataireDuCompte(requete({ userId: manager.id, role: "MANAGER" })));
    expect(e).toMatchObject({ statusCode: 403, code: "TENANT_NOT_LINKED", message: "Aucune fiche locataire n'est rattachée à ce compte." });
  });

  it("donne l'identifiant de la fiche, ou null pour un compte qui n'en a pas", async () => {
    const manager = await createManager();
    const tenant = await createTenant(manager.id);
    const compte = await createTenantPortalUser(tenant);

    expect(await idLocataireDuCompte(requete({ userId: compte.id, role: "TENANT" }))).toBe(tenant.id);
    expect(await idLocataireDuCompte(requete({ userId: manager.id, role: "MANAGER" }))).toBeNull();
  });
});

describe("estLocataireDuBail", () => {
  async function bail() {
    const manager = await createManager();
    const bien = await createProperty(manager.id);
    const titulaire = await createTenant(manager.id);
    const contrat = await createContract(bien.id, titulaire.id);
    const compteTitulaire = await createTenantPortalUser(titulaire);
    return { manager, bien, titulaire, contrat, compteTitulaire };
  }
  const moi = (userId: string, role: AuthPayload["role"] = "TENANT") => requete({ userId, role });

  it("le titulaire du bail en est locataire", async () => {
    const { contrat, compteTitulaire } = await bail();
    expect(await estLocataireDuBail(moi(compteTitulaire.id), contrat)).toBe(true);
  });

  it("un colocataire du bail en est locataire, mais pas d'un autre bail", async () => {
    const { manager, bien, contrat } = await bail();
    const colocataire = await createTenant(manager.id);
    const compte = await createTenantPortalUser(colocataire);
    await testDb.insert(contractCotenants).values({ contractId: contrat.id, tenantId: colocataire.id });
    const autreTitulaire = await createTenant(manager.id);
    const autreBail = await createContract(bien.id, autreTitulaire.id);

    expect(await estLocataireDuBail(moi(compte.id), contrat)).toBe(true);
    expect(await estLocataireDuBail(moi(compte.id), autreBail)).toBe(false);
  });

  it("un locataire étranger au bail n'en est pas locataire", async () => {
    const { manager, contrat } = await bail();
    const etranger = await createTenant(manager.id);
    const compte = await createTenantPortalUser(etranger);

    expect(await estLocataireDuBail(moi(compte.id), contrat)).toBe(false);
  });

  it("un colocataire d'un AUTRE bail n'est pas locataire de celui-ci", async () => {
    const { manager, bien, contrat } = await bail();
    const colocataire = await createTenant(manager.id);
    const compte = await createTenantPortalUser(colocataire);
    const autreTitulaire = await createTenant(manager.id);
    const autreBail = await createContract(bien.id, autreTitulaire.id);
    await testDb.insert(contractCotenants).values({ contractId: autreBail.id, tenantId: colocataire.id });

    expect(await estLocataireDuBail(moi(compte.id), contrat)).toBe(false);
  });

  it("un compte sans fiche locataire (gestionnaire) n'est locataire d'aucun bail", async () => {
    const { manager, contrat } = await bail();
    expect(await estLocataireDuBail(moi(manager.id, "MANAGER"), contrat)).toBe(false);
  });
});
