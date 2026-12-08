import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env";
import { users } from "../db/schema";
import { createManager } from "../test/authHelpers";
import { testDb } from "../test/setupTestDb";
import * as emailService from "./email.service";
import { accorderRecompenseParrainage, obtenirOuCreerCodeParrainage, REFERRAL_MAX_REWARDED, REFERRAL_REWARD_DAYS } from "./referral.service";

/**
 * Audit par sabotage de referral.service.ts : 69 variantes du code ont été introduites une à une.
 * Les tests existants (referral.service.test.ts, .parcours.test.ts et ceux des routes) en attrapaient 51. Les 18 autres se
 * répartissent ainsi :
 *
 *  - 11 tuées par ce fichier : les deux valeurs de la règle écrites en toutes lettres (15 jours offerts, 10 filleuls au plus : les
 *    tests existants les relisaient dans les constantes, donc ne voyaient pas qu'on les changeait), le plafond compté au
 *    filleul près (le dixième est récompensé, le onzième non), le code relu pour LE bon compte quand deux onglets le demandent,
 *    un parrain absent sans exception, un parrain payant qui garde aussi une date d'essai, une récompense qui ne touche aucun
 *    autre abonné, le courriel d'un parrain payant, le lien du site dans le courriel et l'erreur d'envoi écrite en console.
 *  - 7 équivalentes, non testables : le verrou `FOR UPDATE` (la base de test n'a qu'une connexion : deux transactions ne s'y
 *    chevauchent jamais, seul un vrai Postgres le montrerait) ; les gardes d'état redites dans les `WHERE` des deux
 *    prolongations (la condition de la branche les couvre déjà, elles ne protègent que d'un changement entre deux lectures
 *    d'une même transaction) ; `trialEndsAt` ou `subscriptionEndsAt` testés dans la condition de la branche (la clause
 *    `IS NOT NULL` du `WHERE` donne le même `null`) ; `issue.parrain.email` (l'adresse est obligatoire en base).
 */
const JOUR = 86_400_000;

afterEach(() => {
  vi.restoreAllMocks();
});

async function filleulDe(parrainId: string) {
  return createManager({ referredByUserId: parrainId });
}

describe("la règle, écrite en toutes lettres", () => {
  it("la récompense vaut 15 jours et le plafond 10 filleuls", () => {
    expect(REFERRAL_REWARD_DAYS).toBe(15);
    expect(REFERRAL_MAX_REWARDED).toBe(10);
  });

  it("un parrain en essai reçoit exactement 15 jours", async () => {
    const fin = new Date("2031-03-10T12:00:00Z");
    const parrain = await createManager({ subscriptionStatus: "TRIAL", trialEndsAt: fin });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));

    const [apres] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(apres.trialEndsAt!.toISOString()).toBe("2031-03-25T12:00:00.000Z");
  });

  it("le dixième filleul est récompensé, le onzième ne l'est pas", async () => {
    const fin = new Date("2031-03-10T12:00:00Z");
    const parrain = await createManager({ subscriptionStatus: "TRIAL", trialEndsAt: fin });
    for (let i = 0; i < 9; i++) await createManager({ referredByUserId: parrain.id, referralRewardGrantedAt: new Date() });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));
    const [dixieme] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(dixieme.trialEndsAt!.toISOString()).toBe("2031-03-25T12:00:00.000Z");

    await accorderRecompenseParrainage(await filleulDe(parrain.id));
    const [onzieme] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(onzieme.trialEndsAt!.toISOString()).toBe("2031-03-25T12:00:00.000Z");
  });
});

describe("code de parrainage demandé par deux onglets", () => {
  it("le compte qui perd la course reçoit SON code, jamais celui d'un autre compte", async () => {
    const autre = await createManager({ referralCode: "AAAA1111" });
    const compte = await createManager();

    const [premier, second] = await Promise.all([obtenirOuCreerCodeParrainage(compte.id), obtenirOuCreerCodeParrainage(compte.id)]);

    const [enBase] = await testDb.select().from(users).where(eq(users.id, compte.id));
    expect(premier).toBe(enBase.referralCode);
    expect(second).toBe(enBase.referralCode);
    expect(second).not.toBe(autre.referralCode);
  });
});

describe("parrain absent ou aux deux dates", () => {
  it("un parrain introuvable ne fait pas échouer la confirmation du filleul, qui est tout de même marqué", async () => {
    const filleul = await createManager();

    await expect(accorderRecompenseParrainage({ ...filleul, referredByUserId: "parrain-inconnu" })).resolves.toBeUndefined();

    const [apres] = await testDb.select().from(users).where(eq(users.id, filleul.id));
    expect(apres.referralRewardGrantedAt).not.toBeNull();
  });

  it("un parrain payant qui garde aussi une ancienne date d'essai est prolongé sur son abonnement, pas sur l'essai", async () => {
    const essai = new Date("2030-01-10T12:00:00Z");
    const abonnement = new Date("2031-03-10T12:00:00Z");
    const parrain = await createManager({ subscriptionStatus: "ACTIVE", trialEndsAt: essai, subscriptionEndsAt: abonnement });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));

    const [apres] = await testDb.select().from(users).where(eq(users.id, parrain.id));
    expect(apres.subscriptionEndsAt!.toISOString()).toBe("2031-03-25T12:00:00.000Z");
    expect(apres.trialEndsAt!.toISOString()).toBe(essai.toISOString());
  });
});

describe("la récompense ne touche que le parrain", () => {
  it("un autre abonné payant ou en essai garde ses dates", async () => {
    const parrain = await createManager({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date("2031-03-10T12:00:00Z"), trialEndsAt: null });
    const voisinPayant = await createManager({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date("2032-01-01T00:00:00Z"), trialEndsAt: null });
    const voisinEssai = await createManager({ subscriptionStatus: "TRIAL", trialEndsAt: new Date("2031-06-01T00:00:00Z") });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));

    const [payant] = await testDb.select().from(users).where(eq(users.id, voisinPayant.id));
    const [essai] = await testDb.select().from(users).where(eq(users.id, voisinEssai.id));
    expect(payant.subscriptionEndsAt!.toISOString()).toBe("2032-01-01T00:00:00.000Z");
    expect(essai.trialEndsAt!.toISOString()).toBe("2031-06-01T00:00:00.000Z");
  });
});

describe("courriel au parrain", () => {
  it("un parrain payant est prévenu lui aussi, avec la nouvelle échéance et le lien du site", async () => {
    const envoi = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ simulated: true } as never);
    const parrain = await createManager({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: new Date("2031-03-10T12:00:00Z"), trialEndsAt: null });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));

    expect(envoi).toHaveBeenCalledTimes(1);
    const [destinataire, , html] = envoi.mock.calls[0] as unknown as [string, string, string];
    expect(destinataire).toBe(parrain.email);
    expect(html).toContain("mars");
    expect(html).toContain("25");
    expect(html).toContain(env.frontendUrl);
  });

  it("un échec d'envoi est écrit en console avec l'erreur", async () => {
    const panne = new Error("SMTP indisponible");
    vi.spyOn(emailService, "sendEmail").mockRejectedValue(panne);
    const erreurs = vi.spyOn(console, "error").mockImplementation(() => {});
    const parrain = await createManager({ subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 10 * JOUR) });

    await accorderRecompenseParrainage(await filleulDe(parrain.id));

    expect(erreurs).toHaveBeenCalledWith("[referral] Échec de l'envoi de la notification de récompense:", panne);
  });
});
