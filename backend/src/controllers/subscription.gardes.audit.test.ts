import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { cancelSubscription, deviseFacturee, getPlans, getStatus, SUBSCRIPTION_PLANS, subscribe, tarifPourDevise } from "./subscription.controller";
import { ApiError } from "../utils/asyncHandler";

// Audit de subscription.controller.ts : les gardes que le routage rend inatteignables par HTTP (l'authentification et le rôle
// sont contrôlés avant le contrôleur) mais qui restent la dernière défense si une route est un jour mal câblée, et l'invariant
// qui rend inatteignables les deux refus « plan invalide » : toute formule a un tarif dans toute devise facturée.
async function appeler(gestionnaire: (req: Request, res: Response, next: NextFunction) => unknown, req: Partial<Request>) {
  const suivant = vi.fn();
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
  await gestionnaire(req as Request, res, suivant);
  // asyncHandler transmet l'erreur à next() sans attendre : on laisse la promesse se résoudre.
  await new Promise((r) => setImmediate(r));
  return { suivant, res };
}

describe("gardes de rôle, en dernière défense", () => {
  const gestionnaires = { getStatus, subscribe, cancelSubscription };

  for (const [nom, gestionnaire] of Object.entries(gestionnaires)) {
    it(`${nom} : sans utilisateur, ou pour un autre rôle que gestionnaire, 403 « Espace réservé aux gestionnaires »`, async () => {
      for (const user of [undefined, { userId: "u", role: "TENANT" }, { userId: "u", role: "OWNER" }, { userId: "u", role: "ADMIN" }]) {
        const { suivant, res } = await appeler(gestionnaire, { user: user as never, body: {}, query: {} });
        expect(suivant, `${nom} ${user?.role}`).toHaveBeenCalledTimes(1);
        const erreur = suivant.mock.calls[0][0] as ApiError;
        expect(erreur).toBeInstanceOf(ApiError);
        expect(erreur.statusCode).toBe(403);
        expect(erreur.code).toBe("MANAGERS_ONLY");
        expect(erreur.message).toBe("Espace réservé aux gestionnaires");
        expect(res.json).not.toHaveBeenCalled();
      }
    });
  }
});

describe("tarifs : aucune formule sans prix, donc aucun « plan invalide » atteignable après la validation", () => {
  it("chaque formule a un tarif mensuel et annuel positif dans chaque devise facturée", () => {
    const devises = new Set(["XOF", "EUR", "USD", "MAD", "GNF", "CAD", "XAF", "inconnue", "", null as unknown as string]);
    for (const demandee of devises) {
      const devise = deviseFacturee(demandee);
      for (const plan of SUBSCRIPTION_PLANS) {
        const tarif = tarifPourDevise(plan.id, devise);
        expect(tarif, `${plan.id} en ${devise}`).not.toBeNull();
        expect(tarif!.monthly).toBeGreaterThan(0);
        expect(tarif!.annual).toBeGreaterThan(0);
      }
    }
  });

  it("une formule inconnue n'a aucun tarif", () => {
    expect(tarifPourDevise("INCONNUE", "EUR")).toBeNull();
    expect(tarifPourDevise("PRO", "DEVISE-INCONNUE")).toBeNull();
  });

  it("la liste des formules renvoie le prix de chaque formule dans la devise demandée, jamais 0", async () => {
    const { res } = await appeler(getPlans, { query: { currency: "EUR" } as never });
    const plans = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0] as Array<{ id: string; currency: string; monthlyPrice: number; annualPrice: number }>;
    expect(plans).toHaveLength(SUBSCRIPTION_PLANS.length);
    for (const p of plans) {
      expect(p.currency).toBe("EUR");
      expect(p.monthlyPrice).toBe(tarifPourDevise(p.id, "EUR")!.monthly);
      expect(p.annualPrice).toBe(tarifPourDevise(p.id, "EUR")!.annual);
      expect(p.monthlyPrice).toBeGreaterThan(0);
    }
  });
});
