import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { owners, users } from "../db/schema";
import * as emailService from "../services/email.service";
import * as storageService from "../services/storage.service";
import {
  authHeader,
  createContract,
  createInsurancePolicy,
  createInvoice,
  createManager,
  createOwner,
  createOwnerPortalUser,
  createProperty,
  createTenant,
  tokenFor,
  tokenProprietaire,
} from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { hashToken } from "../utils/token";

/**
 * Audit par sabotage de owner.controller.ts (les propriétaires : fiche, invitation au portail, anonymisation, export,
 * tableau de bord et agenda du propriétaire).
 * 214 mutations du contrôleur ont été jouées contre les 18 fichiers de tests qui l'exercent (owner.controller.test.ts,
 * owner.cas.test.ts, owner.invitationDelai.test.ts, portailProprietaire.test.ts, ownerAgenda.test.ts, les tests
 * d'anonymisation, d'isolation et d'export…) : 31 survivaient. Ce fichier en tue 13 ; les 18 autres n'ont aucun effet observable.
 *
 * Mutations qui n'ont AUCUN effet observable (équivalentes), donc volontairement non testées :
 *  - le retrait des espaces de l'adresse email, dans la transformation du schéma : la vérification du format passe AVANT et refuse déjà
 *    toute adresse qui commence ou finit par un espace ;
 *  - la valeur de repli de la version de jeton (`?? 0`) à la lecture d'une fiche ou d'une liste : elle ne sert que si la fiche a un
 *    compte, donc une ligne de la table des comptes (clé étrangère) ; sans compte, l'état du portail est tranché avant de la lire ;
 *  - le « compte du portail introuvable » de l'invitation : la fiche ne peut pointer que vers un compte qui existe (clé étrangère) ;
 *  - le contrôle du rôle dans le refus d'un compte déjà pris : un compte qui n'est pas un compte propriétaire reçoit déjà une ligne
 *    factice de rattachement, le refus par le nombre de lignes suffit ;
 *  - le « propriétaire introuvable » de l'export : la fiche vient d'être lue juste avant ;
 *  - le tableau de bord : les baux lus sans filtre par bien, ou les factures du mois ou payées lues sans filtre par bail, ramènent
 *    des lignes que la suite écarte (aucun bien du propriétaire ne leur correspond) ; la borne de date des factures payées est
 *    redoublée par le tri des encaissements ; un bien inconnu n'y arrive jamais ; la comparaison de l'année du paiement est
 *    redoublée par la borne de six mois ; la valeur « zéro » des factures partielles ne ramène aucun paiement.
 *
 * Ce que les tests existants ne voyaient pas : la longueur de l'email et son format, le nom de famille vide, les codes des refus
 * d'anonymisation, d'accès déjà ouvert et de compte déjà pris, la suppression d'un seul propriétaire parmi plusieurs, le lien de
 * l'e-mail d'invitation, les petits montants (moins de 1) et le cumul de deux biens du tableau de bord, la durée par défaut de l'agenda.
 */

beforeEach(() => {
  vi.spyOn(storageService, "deleteStorageObjectBestEffort").mockResolvedValue(undefined);
  vi.spyOn(emailService, "sendEmail").mockResolvedValue(undefined as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const corps = (extra: Record<string, unknown> = {}) => ({
  firstName: "Fatou",
  lastName: "Diop",
  phone: "+33 6 12 34 56 78",
  email: `fatou-${Math.random().toString(36).slice(2)}@test.local`,
  ...extra,
});

describe("saisie d'un propriétaire", () => {
  it("refuse un nom de famille vide", async () => {
    const manager = await createManager();

    const res = await request(app).post("/api/owners").set(authHeader(tokenFor(manager))).send(corps({ lastName: "" }));

    expect(res.status).toBe(400);
  });

  it("refuse une adresse email qui n'en est pas une", async () => {
    const manager = await createManager();

    const res = await request(app).post("/api/owners").set(authHeader(tokenFor(manager))).send(corps({ email: "pas-une-adresse" }));

    expect(res.status).toBe(400);
  });

  it("accepte une adresse de 254 caractères et refuse celle de 255", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const adresse = (derniere: number) => `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(derniere)}`;
    expect(adresse(61)).toHaveLength(254);
    expect(adresse(62)).toHaveLength(255);

    const ok = await request(app).post("/api/owners").set(h).send(corps({ email: adresse(61) }));
    const trop = await request(app).post("/api/owners").set(h).send(corps({ email: adresse(62) }));

    expect(ok.status).toBe(201);
    expect(trop.status).toBe(400);
  });
});

describe("suppression et anonymisation", () => {
  it("ne supprime que le propriétaire demandé", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const cible = await createOwner(manager.id, { firstName: "Cible" });
    const autre = await createOwner(manager.id, { firstName: "Autre" });
    const autreAgence = await createManager();
    const voisin = await createOwner(autreAgence.id, { firstName: "Voisin" });

    const res = await request(app).delete(`/api/owners/${cible.id}`).set(h);

    expect(res.status).toBe(204);
    const restants = (await testDb.select().from(owners)).map((o: { id: string }) => o.id);
    expect(restants).not.toContain(cible.id);
    expect(restants).toContain(autre.id);
    expect(restants).toContain(voisin.id);
  });

  it("donne un code précis au refus d'une deuxième anonymisation, et au refus de modifier ou d'inviter une fiche anonymisée", async () => {
    const manager = await createManager();
    const h = authHeader(tokenFor(manager));
    const owner = await createOwner(manager.id);
    expect((await request(app).post(`/api/owners/${owner.id}/anonymiser`).set(h)).status).toBe(200);

    const encore = await request(app).post(`/api/owners/${owner.id}/anonymiser`).set(h);
    const modif = await request(app).put(`/api/owners/${owner.id}`).set(h).send({ firstName: "Nouveau" });
    const invit = await request(app).post(`/api/owners/${owner.id}/invite`).set(h);

    expect(encore.status).toBe(409);
    expect(encore.body.code).toBe("OWNER_ALREADY_ANONYMIZED");
    expect(modif.status).toBe(409);
    expect(modif.body.code).toBe("OWNER_ANONYMIZED_LOCKED");
    expect(invit.status).toBe(409);
    expect(invit.body.code).toBe("OWNER_ANONYMIZED_LOCKED");
  });
});

describe("invitation au portail", () => {
  it("refuse avec son code un propriétaire dont l'accès est déjà actif", async () => {
    const manager = await createManager();
    const owner = await createOwner(manager.id);
    await createOwnerPortalUser(owner);

    const res = await request(app).post(`/api/owners/${owner.id}/invite`).set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("OWNER_PORTAL_EXISTS");
  });

  it("refuse avec son code une adresse déjà prise par un compte qui n'est pas propriétaire", async () => {
    const manager = await createManager();
    const autre = await createManager({ email: "deja.pris@test.local" });
    const owner = await createOwner(manager.id, { email: "deja.pris@test.local" });

    const res = await request(app).post(`/api/owners/${owner.id}/invite`).set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PORTAL_EMAIL_EXISTS");
    expect(autre.id).toBeTruthy();
  });

  it("envoie un lien vers la page de réinitialisation dont le jeton est celui enregistré pour le compte", async () => {
    const manager = await createManager();
    const owner = await createOwner(manager.id, { email: "lien@test.local" });

    const res = await request(app).post(`/api/owners/${owner.id}/invite`).set(authHeader(tokenFor(manager)));

    expect(res.status).toBe(200);
    const html = String(vi.mocked(emailService.sendEmail).mock.calls[0][2]);
    const lien = html.match(/\/reinitialiser-mot-de-passe\?token=([0-9a-f]{64})/);
    expect(lien).not.toBeNull();
    const [compte] = await testDb.select().from(users).where(eq(users.email, "lien@test.local"));
    expect(compte.resetPasswordTokenHash).toBe(hashToken(lien![1]));
  });
});

describe("tableau de bord du propriétaire", () => {
  async function bienLoue(managerId: string, ownerId: string, titre: string) {
    const bien = await createProperty(managerId, { ownerId, title: titre, currency: "EUR" });
    const locataire = await createTenant(managerId);
    const bail = await createContract(bien.id, locataire.id, { status: "ACTIVE", currency: "EUR" });
    return bail;
  }
  const ceMois = () => {
    const maintenant = new Date();
    return { periodMonth: maintenant.getMonth() + 1, periodYear: maintenant.getFullYear(), dueDate: maintenant, paidAt: maintenant };
  };

  it("additionne le perçu de deux biens dans la même devise", async () => {
    const manager = await createManager();
    const owner = await createOwner(manager.id);
    const bailA = await bienLoue(manager.id, owner.id, "Villa A");
    const bailB = await bienLoue(manager.id, owner.id, "Villa B");
    await createInvoice(bailA.id, { ...ceMois(), amount: 300, currency: "EUR", status: "PAID" });
    await createInvoice(bailB.id, { ...ceMois(), amount: 200, currency: "EUR", status: "PAID" });

    const res = await request(app).get("/api/owners/mine/dashboard").set(authHeader(await tokenProprietaire(owner)));

    expect(res.status).toBe(200);
    expect(res.body.collectedThisMonthByCurrency).toEqual({ EUR: 500 });
  });

  it("compte aussi un perçu et un reste dû de moins de 1", async () => {
    const manager = await createManager();
    const owner = await createOwner(manager.id);
    const bailA = await bienLoue(manager.id, owner.id, "Villa A");
    const bailB = await bienLoue(manager.id, owner.id, "Villa B");
    await createInvoice(bailA.id, { ...ceMois(), amount: 0.5, currency: "EUR", status: "PAID" });
    await createInvoice(bailB.id, { ...ceMois(), amount: 0.4, currency: "EUR", status: "PENDING", paidAt: null });

    const res = await request(app).get("/api/owners/mine/dashboard").set(authHeader(await tokenProprietaire(owner)));

    expect(res.status).toBe(200);
    expect(res.body.collectedThisMonthByCurrency).toEqual({ EUR: 0.5 });
    expect(res.body.pendingThisMonthByCurrency).toEqual({ EUR: 0.4 });
  });
});

describe("agenda du propriétaire — durée par défaut", () => {
  it("couvre 180 jours quand la durée n'est pas précisée : une échéance à 179 jours y est, une à 181 jours n'y est pas", async () => {
    // 15 juin 2026 : le 11 décembre est à 179 jours, le 13 décembre à 181.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15, 8, 0, 0));
    const manager = await createManager();
    const owner = await createOwner(manager.id);
    const bien = await createProperty(manager.id, { ownerId: owner.id, title: "Villa Baobab" });
    await createInsurancePolicy(bien.id, { insurerName: "Dans la fenêtre", expiryDate: new Date(2026, 11, 11) });
    await createInsurancePolicy(bien.id, { insurerName: "Hors fenêtre", expiryDate: new Date(2026, 11, 13) });
    const jeton = await tokenProprietaire(owner);

    const res = await request(app).get("/api/owners/mine/agenda").set(authHeader(jeton));

    expect(res.status).toBe(200);
    const libelles = res.body.map((e: { label: string }) => e.label);
    expect(libelles).toContain("Dans la fenêtre");
    expect(libelles).not.toContain("Hors fenêtre");
  });
});
