import { eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { contractCotenants, contracts, inspections } from "../db/schema";
import { authHeader, createContract, createInspection, createManager, createProperty, createTenant, tokenFor, tokenLocataire } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import { loadInspectionForExport } from "./inspection.controller";

/**
 * Audit par sabotage de inspection.controller.ts : ce que les tests des états des lieux ne verrouillaient pas.
 * Bornes de chaque champ saisi, valeurs par défaut des compteurs et des clés, format exact de la signature, et textes de chaque
 * refus. Surtout l'ISOLATION : un autre gestionnaire ne lit, ne modifie, ne supprime ni ne signe l'état des lieux d'autrui, et signer
 * l'un ne signe pas les autres. Puis les courses entre la lecture et l'écriture, la comparaison avec l'entrée (bien, dates,
 * commentaires), les états d'un locataire dont le bail a changé de titulaire, et l'export imprimable.
 */
afterEach(() => {
  vi.restoreAllMocks();
});

const PNG = "data:image/png;base64,AAAA";
const entree = { type: "ENTRY" as const, status: "COMPLETED" as const };
const sortie = { type: "EXIT" as const, status: "COMPLETED" as const };

async function agence() {
  const manager = await createManager({ subscriptionStatus: "ACTIVE", subscriptionPlan: "PRO" });
  const property = await createProperty(manager.id, { title: "Villa des Almadies" });
  const tenant = await createTenant(manager.id);
  const contract = await createContract(property.id, tenant.id);
  return { manager, property, tenant, contract, h: authHeader(tokenFor(manager)) };
}
const modifier = (h: Record<string, string>, id: string, corps: object) => request(app).put(`/api/inspections/${id}`).set(h).send(corps);
const signer = (h: Record<string, string>, id: string, signatureDataUrl: string = PNG) => request(app).post(`/api/inspections/${id}/sign`).set(h).send({ signatureDataUrl });
const ligne = async (id: string) => (await testDb.select().from(inspections).where(eq(inspections.id, id)))[0];

/** Fait arriver un changement dans la base JUSTE avant l'écriture d'une modification : une autre requête est passée entre-temps. */
function avantEcriture(action: () => Promise<unknown>) {
  const origine = testDb.update.bind(testDb);
  return vi.spyOn(testDb, "update").mockImplementationOnce(((table: typeof inspections) => {
    const constructeur = origine(table);
    return {
      set: (valeurs: Record<string, unknown>) => {
        const etape = constructeur.set(valeurs as never);
        return {
          where: (condition: never) => {
            const requete = etape.where(condition);
            return {
              returning: async () => {
                await action();
                return requete.returning();
              },
            };
          },
        };
      },
    };
  }) as never);
}

describe("bornes de la saisie", () => {
  it("un nom de pièce peut faire 200 caractères, pas 201", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);

    expect((await modifier(h, edl.id, { rooms: [{ name: "n".repeat(201) }] })).status).toBe(400);
    expect((await modifier(h, edl.id, { rooms: [{ name: "n".repeat(200) }] })).status).toBe(200);
  });

  it("chaque compteur peut faire 100 caractères, pas 101 ; un compteur omis vaut « » et les autres sont conservés", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);

    for (const compteur of ["electricity", "water", "gas"]) {
      expect((await modifier(h, edl.id, { meters: { [compteur]: "9".repeat(101) } })).status).toBe(400);
      expect((await modifier(h, edl.id, { meters: { [compteur]: "9".repeat(100) } })).status).toBe(200);
    }
    const vide = await modifier(h, edl.id, { meters: {} });
    const partiel = await modifier(h, edl.id, { meters: { water: "12" } });

    expect(vide.body.meters).toEqual({ electricity: "", water: "", gas: "" });
    expect(partiel.body.meters).toEqual({ electricity: "", water: "12", gas: "" });
  });

  it("une clé : libellé de 200 caractères au plus, quantité entière de 0 à 1 000, une seule clé par défaut", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);

    expect((await modifier(h, edl.id, { keys: [{ label: "k".repeat(201), quantity: 1 }] })).status).toBe(400);
    expect((await modifier(h, edl.id, { keys: [{ label: "k".repeat(200), quantity: 1 }] })).status).toBe(200);
    expect((await modifier(h, edl.id, { keys: [{ label: "Porte", quantity: 1001 }] })).status).toBe(400);
    expect((await modifier(h, edl.id, { keys: [{ label: "Porte", quantity: 1000 }] })).status).toBe(200);
    expect((await modifier(h, edl.id, { keys: [{ label: "Porte", quantity: 1.5 }] })).status).toBe(400);
    const sansQuantite = await modifier(h, edl.id, { keys: [{ label: "Porte" }] });
    expect(sansQuantite.body.keys).toEqual([{ label: "Porte", quantity: 1 }]);
  });

  it("la création refuse un identifiant de bail vide (400, pas 404), et la modification un statut inconnu", async () => {
    const { manager, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);

    const vide = await request(app).post("/api/inspections").set(h).send({ contractId: "" });
    const inconnu = await modifier(h, edl.id, { status: "ARCHIVED" });

    expect(vide.status).toBe(400);
    expect(inconnu.status).toBe(400);
  });
});

describe("format de la signature", () => {
  async function finalise() {
    const a = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { status: "COMPLETED" });
    return { ...a, edl, th: authHeader(await tokenLocataire(a.tenant.id)) };
  }

  it("accepte un remplissage de « = » (0 à 2), refuse trois, un texte avant le préfixe ou après la fin", async () => {
    const { edl, th } = await finalise();

    const refus = [
      "data:image/png;base64,AAAA===",
      "x" + PNG,
      PNG + "!",
      "data:image/gif;base64,AAAA",
      "data:image/png;base64,",
    ];
    for (const signature of refus) expect((await signer(th, edl.id, signature)).status, signature).toBe(400);
    const ok = await signer(th, edl.id, "data:image/png;base64,AAAA==");

    expect(ok.status).toBe(200);
  });

  it("le refus désigne le champ de la signature", async () => {
    const { edl, th } = await finalise();

    const res = await signer(th, edl.id, "n'importe quoi");

    expect([res.status, res.body.code, res.body.params.fields]).toEqual([400, "VALIDATION_ERROR_FIELD", "signatureDataUrl"]);
  });
});

describe("liste et fiche", () => {
  it("la liste ne compte que MES états des lieux, avec leur bien et leur locataire", async () => {
    const { manager, property, tenant, contract, h } = await agence();
    await createInspection(contract, manager.id);
    const autre = await agence();
    await createInspection(autre.contract, autre.manager.id);
    await createInspection(autre.contract, autre.manager.id);

    const res = await request(app).get("/api/inspections").set(h);

    expect(res.body.total).toBe(1);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].property.id).toBe(property.id);
    expect(res.body.items[0].property.title).toBe("Villa des Almadies");
    expect(res.body.items[0].tenant.id).toBe(tenant.id);
  });

  it("la fiche rend le bien et le locataire ; un état inconnu ou d'un autre gestionnaire répond 404 avec son texte", async () => {
    const { manager, property, tenant, contract, h } = await agence();
    const edl = await createInspection(contract, manager.id);
    const autre = await agence();

    const fiche = await request(app).get(`/api/inspections/${edl.id}`).set(h);
    const inconnu = await request(app).get("/api/inspections/inconnu").set(h);
    const etranger = await request(app).get(`/api/inspections/${edl.id}`).set(autre.h);

    expect(fiche.body.property.id).toBe(property.id);
    expect(fiche.body.tenant.id).toBe(tenant.id);
    for (const refus of [inconnu, etranger]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
  });
});

describe("création", () => {
  it("un bail inconnu ou d'un autre gestionnaire répond 404 avec son texte ; la réponse porte le bien", async () => {
    const { contract, h, property } = await agence();
    const autre = await agence();

    const inconnu = await request(app).post("/api/inspections").set(h).send({ contractId: "inconnu" });
    const etranger = await request(app).post("/api/inspections").set(autre.h).send({ contractId: contract.id });
    const ok = await request(app).post("/api/inspections").set(h).send({ contractId: contract.id });

    for (const refus of [inconnu, etranger]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "CONTRACT_NOT_FOUND", "Contrat introuvable"]);
    expect(ok.status).toBe(201);
    expect(ok.body.property.id).toBe(property.id);
  });
});

describe("comparaison avec l'entrée", () => {
  async function paire() {
    // Un autre bien est créé AVANT celui du bail : un bien lu « au hasard » (le premier de la table) donnerait son titre.
    const autreAgence = await createManager();
    await createProperty(autreAgence.id, { title: "Premier bien de la base" });
    const a = await agence();
    const date = new Date("2026-05-04T09:00:00.000Z");
    const ent = await createInspection(a.contract, a.manager.id, { ...entree, inspectionDate: date, generalComments: null });
    const sor = await createInspection(a.contract, a.manager.id, { ...sortie, inspectionDate: new Date("2026-11-20T09:00:00.000Z"), generalComments: "RAS" });
    return { ...a, ent, sor, date };
  }

  it("le résumé porte le bien de la sortie, l'identifiant et la date de chaque état, et un commentaire absent devient « »", async () => {
    const { h, property, sor, ent, date } = await paire();

    const res = await request(app).get(`/api/inspections/${sor.id}/comparison`).set(h);

    expect(res.status).toBe(200);
    expect(res.body.property).toEqual({ id: property.id, title: "Villa des Almadies" });
    expect(res.body.entry.id).toBe(ent.id);
    expect(new Date(res.body.entry.inspectionDate).toISOString()).toBe(date.toISOString());
    expect(res.body.entry.generalComments).toBe("");
    expect(res.body.exit.id).toBe(sor.id);
    expect(res.body.exit.generalComments).toBe("RAS");
  });

  it("côté gestionnaire, chaque refus porte son texte et celui d'un autre gestionnaire répond 404", async () => {
    const a = await agence();
    const ent = await createInspection(a.contract, a.manager.id, entree);
    const brouillon = await createInspection(a.contract, a.manager.id, { ...sortie, status: "DRAFT" });
    const b = await agence();
    const sansEntree = await createInspection(b.contract, b.manager.id, sortie);

    const inconnu = await request(app).get("/api/inspections/inconnu/comparison").set(a.h);
    const etranger = await request(app).get(`/api/inspections/${ent.id}/comparison`).set(b.h);
    const type = await request(app).get(`/api/inspections/${ent.id}/comparison`).set(a.h);
    const draft = await request(app).get(`/api/inspections/${brouillon.id}/comparison`).set(a.h);
    const sans = await request(app).get(`/api/inspections/${sansEntree.id}/comparison`).set(b.h);

    for (const refus of [inconnu, etranger]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
    expect([type.status, type.body.code, type.body.error]).toEqual([400, "INSPECTION_COMPARE_NEEDS_EXIT", "La comparaison se fait à partir d'un état des lieux de sortie"]);
    expect([draft.status, draft.body.code, draft.body.error]).toEqual([409, "INSPECTION_COMPARE_EXIT_NOT_FINALIZED", "L'état des lieux de sortie doit être finalisé avant d'être comparé"]);
    expect([sans.status, sans.body.code, sans.body.error]).toEqual([404, "INSPECTION_COMPARE_NO_ENTRY", "Aucun état des lieux d'entrée finalisé pour ce bail : rien à comparer"]);
  });

  it("côté locataire, chaque refus porte son texte", async () => {
    const a = await agence();
    const th = authHeader(await tokenLocataire(a.tenant.id));
    const ent = await createInspection(a.contract, a.manager.id, entree);
    const brouillon = await createInspection(a.contract, a.manager.id, { ...sortie, status: "DRAFT" });
    const b = await agence();
    const sansEntree = await createInspection(b.contract, b.manager.id, sortie);
    const thB = authHeader(await tokenLocataire(b.tenant.id));

    const inconnu = await request(app).get("/api/inspections/mine/inconnu/comparison").set(th);
    const type = await request(app).get(`/api/inspections/mine/${ent.id}/comparison`).set(th);
    const draft = await request(app).get(`/api/inspections/mine/${brouillon.id}/comparison`).set(th);
    const sans = await request(app).get(`/api/inspections/mine/${sansEntree.id}/comparison`).set(thB);

    expect([inconnu.status, inconnu.body.code, inconnu.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
    expect([type.status, type.body.code, type.body.error]).toEqual([400, "INSPECTION_COMPARE_NEEDS_EXIT", "La comparaison se fait à partir d'un état des lieux de sortie"]);
    expect([draft.status, draft.body.code, draft.body.error]).toEqual([409, "INSPECTION_COMPARE_EXIT_NOT_FINALIZED", "L'état des lieux de sortie doit être finalisé avant d'être comparé"]);
    expect([sans.status, sans.body.code, sans.body.error]).toEqual([404, "INSPECTION_COMPARE_NO_ENTRY", "Aucun état des lieux d'entrée finalisé pour ce bail : rien à comparer"]);
  });

  it("la comparaison d'un bail ne reprend que SA sortie : un autre bail du même gestionnaire n'en a pas", async () => {
    const a = await agence();
    const autreBien = await createProperty(a.manager.id);
    const autreLocataire = await createTenant(a.manager.id);
    const autreBail = await createContract(autreBien.id, autreLocataire.id);
    await createInspection(a.contract, a.manager.id, entree);
    await createInspection(a.contract, a.manager.id, sortie);

    const sien = await request(app).get(`/api/contracts/${a.contract.id}/exit-comparison`).set(a.h);
    const autre = await request(app).get(`/api/contracts/${autreBail.id}/exit-comparison`).set(a.h);

    expect(sien.body).not.toBeNull();
    expect(autre.status).toBe(200);
    expect(autre.body).toBeNull();
  });

  it("la comparaison d'un bail inconnu ou d'un autre gestionnaire répond 404 avec son texte", async () => {
    const a = await agence();
    const b = await agence();

    const inconnu = await request(app).get("/api/contracts/inconnu/exit-comparison").set(a.h);
    const etranger = await request(app).get(`/api/contracts/${b.contract.id}/exit-comparison`).set(a.h);

    for (const refus of [inconnu, etranger]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "CONTRACT_NOT_FOUND", "Contrat introuvable"]);
  });
});

describe("états d'un locataire dont le bail a changé de titulaire", () => {
  async function bailReattribue() {
    const a = await agence();
    const nouveau = await createTenant(a.manager.id);
    const ent = await createInspection(a.contract, a.manager.id, entree);
    const sor = await createInspection(a.contract, a.manager.id, sortie);
    // Le bail passe à un autre titulaire : les états des lieux gardent le locataire d'origine.
    await testDb.update(contracts).set({ tenantId: nouveau.id }).where(eq(contracts.id, a.contract.id));
    return { ...a, nouveau, ent, sor };
  }

  it("le locataire d'origine voit encore ses états et leur comparaison, le nouveau titulaire aussi", async () => {
    const { manager, tenant, nouveau, sor } = await bailReattribue();
    // Le locataire d'origine a, de plus, un autre bail : sa liste de baux n'est pas vide, mais ne contient pas celui-ci.
    const autreBien = await createProperty(manager.id);
    await createContract(autreBien.id, tenant.id);
    const ancien = authHeader(await tokenLocataire(tenant.id));
    const actuel = authHeader(await tokenLocataire(nouveau.id));

    const liste = await request(app).get("/api/inspections/mine").set(ancien);
    const listeActuel = await request(app).get("/api/inspections/mine").set(actuel);
    const comparaison = await request(app).get(`/api/inspections/mine/${sor.id}/comparison`).set(ancien);

    expect(liste.body).toHaveLength(2);
    expect(listeActuel.body).toHaveLength(2);
    expect(comparaison.status).toBe(200);
  });

  it("« mes états des lieux » rend aussi le bien de chaque état", async () => {
    const { manager, tenant, property, contract } = await agence();
    await createInspection(contract, manager.id);
    const th = authHeader(await tokenLocataire(tenant.id));

    const res = await request(app).get("/api/inspections/mine").set(th);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].property.id).toBe(property.id);
  });
});

describe("isolation entre gestionnaires", () => {
  it("un autre gestionnaire ne modifie ni ne supprime l'état des lieux d'autrui (404), qui reste intact", async () => {
    const a = await agence();
    const b = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { generalComments: "d'origine" });

    const modif = await modifier(b.h, edl.id, { generalComments: "piraté" });
    const suppr = await request(app).delete(`/api/inspections/${edl.id}`).set(b.h);

    for (const refus of [modif, suppr]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
    expect((await ligne(edl.id)).generalComments).toBe("d'origine");
  });

  it("un autre gestionnaire Pro ne signe pas l'état des lieux d'autrui (404) : rien n'est signé", async () => {
    const a = await agence();
    const b = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { status: "COMPLETED" });

    const res = await signer(b.h, edl.id);

    expect([res.status, res.body.code]).toEqual([404, "INSPECTION_NOT_FOUND"]);
    expect((await ligne(edl.id)).signedByManagerAt).toBeNull();
  });

  it("signer un état des lieux ne signe pas les autres, ni côté locataire ni côté gestionnaire", async () => {
    const a = await agence();
    const autreBien = await createProperty(a.manager.id);
    const autreLocataire = await createTenant(a.manager.id);
    const autreBail = await createContract(autreBien.id, autreLocataire.id);
    const sien = await createInspection(a.contract, a.manager.id, { status: "COMPLETED" });
    const autre = await createInspection(autreBail, a.manager.id, { status: "COMPLETED" });

    await signer(authHeader(await tokenLocataire(a.tenant.id)), sien.id);
    await signer(a.h, sien.id);

    const intact = await ligne(autre.id);
    expect([intact.signedByTenantAt, intact.signedByManagerAt, intact.tenantSignatureUrl, intact.managerSignatureUrl]).toEqual([null, null, null, null]);
    const signe = await ligne(sien.id);
    expect(signe.signedByTenantAt).not.toBeNull();
    expect(signe.signedByManagerAt).not.toBeNull();
  });

  it("modifier un état des lieux ne touche pas les autres brouillons", async () => {
    const a = await agence();
    const autreBien = await createProperty(a.manager.id);
    const autreLocataire = await createTenant(a.manager.id);
    const autreBail = await createContract(autreBien.id, autreLocataire.id);
    const sien = await createInspection(a.contract, a.manager.id);
    const autre = await createInspection(autreBail, a.manager.id, { generalComments: "inchangé" });

    await modifier(a.h, sien.id, { generalComments: "modifié" });

    expect((await ligne(autre.id)).generalComments).toBe("inchangé");
    expect((await ligne(sien.id)).generalComments).toBe("modifié");
  });
});

describe("textes de refus de la signature", () => {
  it("inconnu et étranger : 404 ; colocataire : 403 ; brouillon : 409, chacun avec son code et son texte", async () => {
    const a = await agence();
    const coloc = await createTenant(a.manager.id);
    await testDb.insert(contractCotenants).values({ contractId: a.contract.id, tenantId: coloc.id });
    const etranger = await createTenant(a.manager.id);
    const final = await createInspection(a.contract, a.manager.id, { status: "COMPLETED" });
    const brouillon = await createInspection(a.contract, a.manager.id);
    const th = authHeader(await tokenLocataire(a.tenant.id));

    const inconnu = await signer(th, "inconnu");
    const dehors = await signer(authHeader(await tokenLocataire(etranger.id)), final.id);
    const colocataire = await signer(authHeader(await tokenLocataire(coloc.id)), final.id);
    const draft = await signer(th, brouillon.id);

    for (const refus of [inconnu, dehors]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
    expect([colocataire.status, colocataire.body.code, colocataire.body.error]).toEqual([403, "ACCESS_DENIED", "Accès refusé"]);
    expect([draft.status, draft.body.code, draft.body.error]).toEqual([409, "INSPECTION_NOT_FINALIZED", "L'état des lieux doit être finalisé avant signature"]);
  });

  it("une seconde signature est refusée (409) avec le texte de chaque partie ; la réponse du gestionnaire est lisible et sans image", async () => {
    const a = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { status: "COMPLETED", roomsData: JSON.stringify([{ name: "Salon", condition: "BON", notes: "" }]) });
    const th = authHeader(await tokenLocataire(a.tenant.id));

    const premier = await signer(a.h, edl.id);
    const deuxiemeGestionnaire = await signer(a.h, edl.id);
    await signer(th, edl.id);
    const deuxiemeLocataire = await signer(th, edl.id);

    expect(premier.status).toBe(200);
    expect(premier.body.rooms).toEqual([{ name: "Salon", condition: "BON", notes: "" }]);
    expect(premier.body.signedByManagerAt).toBeTruthy();
    expect(premier.body).not.toHaveProperty("managerSignatureUrl");
    expect([deuxiemeGestionnaire.status, deuxiemeGestionnaire.body.code, deuxiemeGestionnaire.body.error]).toEqual([409, "INSPECTION_ALREADY_SIGNED_BY_MANAGER", "Cet état des lieux est déjà signé par le gestionnaire : une signature ne se remplace pas."]);
    expect([deuxiemeLocataire.status, deuxiemeLocataire.body.code, deuxiemeLocataire.body.error]).toEqual([409, "INSPECTION_ALREADY_SIGNED_BY_YOU", "Vous avez déjà signé cet état des lieux : une signature ne se remplace pas."]);
  });
});

describe("modification, suppression : textes et courses", () => {
  it("un contenu sur un état finalisé, un retour en brouillon d'un état signé et une suppression refusée portent leur texte", async () => {
    const a = await agence();
    const final = await createInspection(a.contract, a.manager.id, { status: "COMPLETED", signedByTenantAt: new Date(), tenantSignatureUrl: PNG });

    const contenu = await modifier(a.h, final.id, { generalComments: "après coup" });
    const retour = await modifier(a.h, final.id, { status: "DRAFT" });
    const suppression = await request(app).delete(`/api/inspections/${final.id}`).set(a.h);
    const inconnu = await modifier(a.h, "inconnu", { generalComments: "x" });
    const inconnuSuppression = await request(app).delete("/api/inspections/inconnu").set(a.h);

    expect([contenu.status, contenu.body.code, contenu.body.error]).toEqual([409, "INSPECTION_FINALIZED_LOCKED", "Impossible de modifier le contenu d'un état des lieux déjà finalisé"]);
    expect([retour.status, retour.body.code, retour.body.error]).toEqual([409, "INSPECTION_NO_REVERT", "Impossible de repasser en brouillon un état des lieux déjà signé"]);
    expect([suppression.status, suppression.body.code, suppression.body.error]).toEqual([409, "INSPECTION_NO_DELETE", "Impossible de supprimer un état des lieux finalisé ou déjà signé"]);
    for (const refus of [inconnu, inconnuSuppression]) expect([refus.status, refus.body.code, refus.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
  });

  it("renvoyer le statut « finalisé », ou rien, sur un état finalisé et signé n'est pas un retour en brouillon : 200, rien ne change", async () => {
    const a = await agence();
    const final = await createInspection(a.contract, a.manager.id, { status: "COMPLETED", signedByTenantAt: new Date(), tenantSignatureUrl: PNG });

    const meme = await modifier(a.h, final.id, { status: "COMPLETED" });
    const vide = await modifier(a.h, final.id, {});

    expect(meme.status).toBe(200);
    expect(vide.status).toBe(200);
    expect((await ligne(final.id)).status).toBe("COMPLETED");
  });

  it("supprimé par une autre requête entre la lecture et l'écriture : 404 avec son texte, pas une panne", async () => {
    const a = await agence();
    const edl = await createInspection(a.contract, a.manager.id);
    avantEcriture(() => testDb.delete(inspections).where(eq(inspections.id, edl.id)));

    const res = await modifier(a.h, edl.id, { generalComments: "x" });

    expect([res.status, res.body.code, res.body.error]).toEqual([404, "INSPECTION_NOT_FOUND", "État des lieux introuvable"]);
  });

  it("finalisé entre la lecture et l'écriture d'un contenu : 409 avec son texte, et le contenu n'est pas écrit", async () => {
    const a = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { generalComments: "d'origine" });
    avantEcriture(() => testDb.update(inspections).set({ status: "COMPLETED" }).where(eq(inspections.id, edl.id)));

    const res = await modifier(a.h, edl.id, { generalComments: "tardif" });

    expect([res.status, res.body.code, res.body.error]).toEqual([409, "INSPECTION_FINALIZED_LOCKED", "Impossible de modifier le contenu d'un état des lieux déjà finalisé"]);
    expect((await ligne(edl.id)).generalComments).toBe("d'origine");
  });

  it("signé par le gestionnaire entre la lecture et l'écriture d'un retour en brouillon : 409 avec son texte, le statut reste finalisé", async () => {
    const a = await agence();
    const edl = await createInspection(a.contract, a.manager.id, { status: "COMPLETED" });
    avantEcriture(() => testDb.update(inspections).set({ signedByManagerAt: new Date(), managerSignatureUrl: PNG }).where(eq(inspections.id, edl.id)));

    const res = await modifier(a.h, edl.id, { status: "DRAFT" });

    expect([res.status, res.body.code, res.body.error]).toEqual([409, "INSPECTION_NO_REVERT", "Impossible de repasser en brouillon un état des lieux déjà signé"]);
    expect((await ligne(edl.id)).status).toBe("COMPLETED");
  });
});

describe("export imprimable", () => {
  it("un état inconnu donne null ; sinon l'état demandé, avec ses deux images de signature, son bien et son locataire", async () => {
    const a = await agence();
    const b = await agence();
    const edl = await createInspection(a.contract, a.manager.id, {
      status: "COMPLETED",
      signedByManagerAt: new Date(),
      managerSignatureUrl: "data:image/png;base64,GESTIONNAIRE",
      signedByTenantAt: new Date(),
      tenantSignatureUrl: "data:image/png;base64,LOCATAIRE",
    });
    await createInspection(b.contract, b.manager.id);

    const rien = await loadInspectionForExport("inconnu");
    const export_ = await loadInspectionForExport(edl.id);

    expect(rien).toBeNull();
    expect(export_?.id).toBe(edl.id);
    expect(export_?.managerSignatureUrl).toBe("data:image/png;base64,GESTIONNAIRE");
    expect(export_?.tenantSignatureUrl).toBe("data:image/png;base64,LOCATAIRE");
    expect(export_?.property.id).toBe(a.property.id);
    expect(export_?.tenant.id).toBe(a.tenant.id);
  });
});
