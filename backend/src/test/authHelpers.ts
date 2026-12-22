import { createId } from "@paralleldrive/cuid2";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { testDb } from "./setupTestDb";
import {
  contracts,
  expenses,
  inspections,
  insurancePolicies,
  invoices,
  owners,
  platformSubscriptions,
  properties,
  tenants,
  users,
  vendors,
} from "../db/schema";

/**
 * Date de fin par défaut d'un bail ou d'une assurance de test : toujours à plus d'un an. Une date fixe (1er janvier 2027)
 * a fait échouer 28 tests dès le 18 décembre 2026 : à moins de 14 jours de la fin, chaque bail de test déclenchait
 * l'alerte « contrat se terminant » et faussait le compte des notifications.
 */
export const finLointaine = () => new Date(new Date().getFullYear() + 2, 0, 1);

/**
 * Construit un buffer commençant par la vraie signature magique JPEG
 * (FF D8 FF), pour les tests d'upload : depuis le correctif de
 * middleware/upload.ts (vérification du contenu réel du fichier, pas
 * seulement du Content-Type déclaré), un buffer de test qui ne contient
 * pas ces trois octets est désormais rejeté (400) même s'il est déclaré
 * comme "image/jpeg". Le texte fourni n'a plus valeur d'image réelle, mais
 * reste utile pour distinguer plusieurs fichiers de test entre eux.
 */
export function fakeJpegBuffer(label: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(label)]);
}

/** Crée un gestionnaire (email déjà vérifié, essai en cours) directement en base de test. */
export async function createManager(overrides: Partial<typeof users.$inferInsert> = {}) {
  const id = overrides.id ?? createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [user] = await testDb
    .insert(users)
    .values({
      id,
      email: `manager-${id}@test.local`,
      passwordHash,
      role: "MANAGER" as const,
      subscriptionStatus: "TRIAL" as const,
      subscriptionPlan: "STARTER" as const,
      trialEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      emailVerifiedAt: new Date(),
      ...overrides,
    })
    .returning();
  return user;
}

/** Crée un administrateur de la plateforme directement en base de test. */
export async function createAdmin(overrides: Partial<typeof users.$inferInsert> = {}) {
  const id = overrides.id ?? createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [user] = await testDb
    .insert(users)
    .values({
      id,
      email: `admin-${id}@test.local`,
      passwordHash,
      role: "ADMIN" as const,
      emailVerifiedAt: new Date(),
      // L'administration exige la double authentification (voir exigerDeuxFacteursAdmin) : par défaut, l'administrateur de test
      // l'a activée, sans secret réel (aucun test ne se connecte avec). Un test de la règle passe `totpEnabledAt: null`.
      totpEnabledAt: new Date(),
      ...overrides,
    })
    .returning();
  return user;
}

/** Crée un bien pour un gestionnaire donné. */
export async function createProperty(managerId: string, overrides: Partial<typeof properties.$inferInsert> = {}) {
  const [property] = await testDb
    .insert(properties)
    .values({
      managerId,
      title: "Appartement Test",
      address: "1 rue du Test",
      surface: 50,
      rent: 500,
      ...overrides,
    })
    .returning();
  return property;
}

/** Crée directement une dépense pour un bien donné (sans passer par createExpense du contrôleur). */
export async function createExpense(propertyId: string, overrides: Partial<typeof expenses.$inferInsert> = {}) {
  const [expense] = await testDb
    .insert(expenses)
    .values({
      propertyId,
      category: "MAINTENANCE",
      title: "Dépense de test",
      amount: 100,
      ...overrides,
    })
    .returning();
  return expense;
}

/** Crée directement une police d'assurance pour un bien donné. */
export async function createInsurancePolicy(propertyId: string, overrides: Partial<typeof insurancePolicies.$inferInsert> = {}) {
  const [policy] = await testDb
    .insert(insurancePolicies)
    .values({
      propertyId,
      insurerName: "Assureur Test",
      policyNumber: "POL-TEST-001",
      expiryDate: finLointaine(),
      ...overrides,
    })
    .returning();
  return policy;
}

/** Crée une fiche locataire pour un gestionnaire donné. */
export async function createTenant(managerId: string, overrides: Partial<typeof tenants.$inferInsert> = {}) {
  const id = overrides.id ?? createId();
  const [tenant] = await testDb
    .insert(tenants)
    .values({
      id,
      managerId,
      firstName: "Jean",
      lastName: "Dupont",
      phone: "0600000000",
      email: `tenant-${id}@test.local`,
      ...overrides,
    })
    .returning();
  return tenant;
}

/**
 * Compte utilisateur minimal, sans fiche associée.
 *
 * Depuis que `authenticate` relit la ligne `users` à chaque requête (contrôle
 * de révocation, voir middleware/auth.ts), un jeton forgé sur un identifiant
 * inventé est refusé en 401 — ce qui est le comportement voulu, mais rendait
 * muets les tests qui ne s'intéressaient qu'au rôle porté par le jeton et
 * fabriquaient un id au hasard. Ce helper donne à ces tests un compte qui
 * existe vraiment, comme en production où le jeton est toujours émis à partir
 * d'une ligne lue en base.
 */
export async function createPortalUser(role: "MANAGER" | "TENANT" | "ADMIN" | "OWNER") {
  const id = createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [user] = await testDb
    .insert(users)
    .values({
      id,
      email: `portail-${id}@test.local`,
      passwordHash,
      role,
      emailVerifiedAt: new Date(),
    })
    .returning();
  return user;
}

/** Crée une fiche propriétaire (Espace propriétaire) pour un gestionnaire donné. */
export async function createOwner(managerId: string, overrides: Partial<typeof owners.$inferInsert> = {}) {
  const id = overrides.id ?? createId();
  const [owner] = await testDb
    .insert(owners)
    .values({
      id,
      managerId,
      firstName: "Fatou",
      lastName: "Diop",
      phone: "0600000000",
      email: `owner-${id}@test.local`,
      ...overrides,
    })
    .returning();
  return owner;
}

export async function createVendor(managerId: string, overrides: Partial<typeof vendors.$inferInsert> = {}) {
  const id = overrides.id ?? createId();
  const [vendor] = await testDb
    .insert(vendors)
    .values({
      id,
      managerId,
      name: "Plomberie Diallo",
      trade: "Plombier",
      phone: "0600000001",
      ...overrides,
    })
    .returning();
  return vendor;
}

/** Émet un JWT valide pour les tests, avec le même secret que l'app en mode test. */
/**
 * `tokenVersion` est volontairement ABSENT du jeton produit ici : c'est la
 * forme qu'ont les jetons émis avant l'introduction du mécanisme de
 * révocation, et `authenticate` les lit comme la version 0. Les tests
 * couvrent ainsi, sans rien faire de particulier, la compatibilité que ce
 * mécanisme promet — et un test qui veut provoquer une révocation n'a qu'à
 * incrémenter users.tokenVersion (voir controllers/revocationJetons.test.ts).
 */
export function tokenFor(
  user: { id: string; role: "MANAGER" | "TENANT" | "ADMIN" | "OWNER" },
  tenantId: string | null = null,
  ownerId: string | null = null,
  collaboratorId: string | null = null
) {
  return jwt.sign(
    { userId: user.id, role: user.role, tenantId, ownerId, collaboratorId },
    process.env.JWT_SECRET!,
    { expiresIn: "1h" }
  );
}

export function authHeader(token: string) {
  return { Authorization: `Bearer ${token}` };
}

/** Crée un contrat de location entre un bien et un locataire donnés. */
export async function createContract(
  propertyId: string,
  tenantId: string,
  overrides: Partial<typeof contracts.$inferInsert> = {}
) {
  const [contract] = await testDb
    .insert(contracts)
    .values({
      propertyId,
      tenantId,
      rent: 500,
      deposit: 1000,
      startDate: new Date(2026, 0, 1),
      endDate: finLointaine(),
      ...overrides,
    })
    .returning();
  return contract;
}

/** Crée directement un état des lieux (sans passer par createInspection du contrôleur). */
export async function createInspection(
  contract: { id: string; propertyId: string; tenantId: string },
  managerId: string,
  overrides: Partial<typeof inspections.$inferInsert> = {}
) {
  const [inspection] = await testDb
    .insert(inspections)
    .values({
      contractId: contract.id,
      propertyId: contract.propertyId,
      managerId,
      tenantId: contract.tenantId,
      ...overrides,
    })
    .returning();
  return inspection;
}

/** Crée directement une facture pour un contrat donné (sans passer par generateInvoicesForContract). */
export async function createInvoice(
  contractId: string,
  overrides: Partial<typeof invoices.$inferInsert> = {}
) {
  const [invoice] = await testDb
    .insert(invoices)
    .values({
      contractId,
      periodMonth: 6,
      periodYear: 2026,
      amount: 500,
      dueDate: new Date(2026, 5, 20),
      ...overrides,
    })
    .returning();
  return invoice;
}

/**
 * Crée un enregistrement d'historique de facturation SaaS (platform_subscriptions)
 * directement en base de test — utilisé par les tests du tableau de bord admin
 * pour simuler un paiement confirmé (calcul du MRR) sans passer par le flux de
 * paiement complet (initiatePayment).
 */
export async function createPlatformSubscription(
  userId: string,
  overrides: Partial<typeof platformSubscriptions.$inferInsert> = {}
) {
  const now = new Date();
  const [record] = await testDb
    .insert(platformSubscriptions)
    .values({
      userId,
      plan: "STARTER",
      amount: 9,
      billingCycle: "MONTHLY",
      status: "PAID",
      paymentMethod: "DEMO",
      startDate: now,
      endDate: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      ...overrides,
    })
    .returning();
  return record;
}

/**
 * Crée un compte utilisateur "portail" (role TENANT) et le lie à la fiche
 * locataire donnée (tenants.userId). Nécessaire pour tout flux de test qui
 * insère une ligne référençant réellement users.id — ex: messages.senderId
 * (contrainte de clé étrangère) — contrairement à un simple GET ou à une
 * fiche locataire "hors-ligne" (sans compte portail), où un identifiant
 * fictif dans le JWT de test suffit.
 */
export async function createTenantPortalUser(tenant: { id: string }) {
  const id = createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [user] = await testDb
    .insert(users)
    .values({
      id,
      email: `tenant-portal-${id}@test.local`,
      passwordHash,
      role: "TENANT" as const,
      emailVerifiedAt: new Date(),
    })
    .returning();
  await testDb.update(tenants).set({ userId: user.id }).where(eq(tenants.id, tenant.id));
  return user;
}

/**
 * Crée un compte utilisateur "portail" (role OWNER) et le lie à la fiche
 * propriétaire donnée (owners.userId) — même principe que
 * createTenantPortalUser ci-dessus, pour tester login/me côté propriétaire
 * sans passer par le flux d'invitation complet (email + token).
 */
export async function createOwnerPortalUser(owner: { id: string; email: string }) {
  const id = createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [user] = await testDb
    .insert(users)
    .values({
      id,
      email: owner.email,
      passwordHash,
      role: "OWNER" as const,
    })
    .returning();
  await testDb.update(owners).set({ userId: user.id }).where(eq(owners.id, owner.id));
  return user;
}

/**
 * Jeton d'un locataire RÉELLEMENT rattaché à la fiche.
 *
 * Les tests forgeaient jusqu'ici un jeton portant un `tenantId` sur un compte
 * qui n'était lié à rien. Depuis que le portail résout la fiche par le compte
 * et non par le jeton (voir chargerLocataireDuCompte), c'est exactement la
 * situation qu'il refuse — et c'est tant mieux : un test qui met en scène un
 * cas impossible en production ne prouve rien.
 *
 * Pour le cas inverse, celui de l'intrus, on garde délibérément un compte non
 * rattaché : c'est lui que le service doit éconduire.
 */
export async function tokenLocataire(tenantId: string) {
  const compte = await createTenantPortalUser({ id: tenantId });
  return tokenFor(compte, tenantId);
}

/**
 * Jeton d'un propriétaire RÉELLEMENT rattaché à la fiche — pendant de
 * tokenLocataire, pour la même raison : le portail propriétaire résout
 * désormais la fiche par le compte.
 */
export async function tokenProprietaire(owner: { id: string; email: string }) {
  const compte = await createOwnerPortalUser(owner);
  return tokenFor(compte, null, owner.id);
}

/**
 * Crée un compte collaborateur (multi-utilisateurs, formule Entreprise —
 * voir team.controller.ts), rattaché au gestionnaire propriétaire donné.
 * Mot de passe déjà posé (contrairement au flux d'invitation réel par email +
 * token) : ces tests portent sur l'autorisation, pas sur l'activation.
 */
export async function createTeamMember(ownerId: string, overrides: Partial<typeof users.$inferInsert> = {}) {
  // Un collaborateur n'existe que dans une agence sur la formule Entreprise : son accès en dépend (voir middleware/auth.ts). Le
  // propriétaire passe donc en Entreprise (hors essai, qui vaut Pro) ; un test qui veut une agence rétrogradée l'écrit APRÈS.
  const [proprietaire] = await testDb.select().from(users).where(eq(users.id, ownerId));
  if (proprietaire && (proprietaire.subscriptionPlan !== "ENTERPRISE" || proprietaire.subscriptionStatus === "TRIAL")) {
    await testDb
      .update(users)
      .set({
        subscriptionPlan: "ENTERPRISE",
        subscriptionStatus: "ACTIVE",
        subscriptionEndsAt: proprietaire.subscriptionEndsAt && proprietaire.subscriptionEndsAt > new Date() ? proprietaire.subscriptionEndsAt : new Date(Date.now() + 30 * 24 * 3600 * 1000),
      })
      .where(eq(users.id, ownerId));
  }
  const id = createId();
  const passwordHash = await bcrypt.hash("Password123!", 10);
  const [collaborateur] = await testDb
    .insert(users)
    .values({
      id,
      email: `collaborateur-${id}@test.local`,
      passwordHash,
      role: "MANAGER" as const,
      teamOwnerId: ownerId,
      emailVerifiedAt: new Date(),
      ...overrides,
    })
    .returning();
  return collaborateur;
}

/**
 * Jeton d'un collaborateur RÉELLEMENT rattaché au propriétaire donné : porte
 * l'id du PROPRIÉTAIRE (pas celui du collaborateur) plus collaboratorId pour
 * son identité propre — même construction que identiteJetonPourManager
 * (auth.controller.ts), reproduite ici pour ne pas dépendre du flux de
 * connexion complet dans les tests d'autorisation.
 */
export async function tokenCollaborateur(owner: { id: string }, overrides: Partial<typeof users.$inferInsert> = {}) {
  const collaborateur = await createTeamMember(owner.id, overrides);
  return tokenFor({ id: owner.id, role: "MANAGER" }, null, null, collaborateur.id);
}
