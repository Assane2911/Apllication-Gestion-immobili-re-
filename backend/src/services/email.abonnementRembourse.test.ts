import { describe, expect, it } from "vitest";
import { LANGUES, type Langue } from "../utils/langue";
import { TEXTES_COMPTE } from "./email.comptes.textes";
import { TEXTES_SUITE } from "./email.suite.textes";
import { abonnementRembourseEmail } from "./email.service";

/**
 * E-mail « votre paiement d'abonnement a été remboursé » : dans chaque langue, pour un remboursement total (abonnement arrêté) comme
 * partiel (rien n'est coupé), avec le montant échappé, le lien vers l'abonnement et la salutation de la langue.
 */
const URL_APP = "https://app.exemple.test";

describe("abonnementRembourseEmail", () => {
  for (const l of LANGUES as readonly Langue[]) {
    for (const total of [true, false]) {
      it(`${l}, remboursement ${total ? "total" : "partiel"} : sujet, titre, montant, suite, lien et pied de page`, () => {
        const t = TEXTES_SUITE[l].abonnementRembourse;
        const m = total ? t.total : t.partiel;
        const { subject, html } = abonnementRembourseEmail({ montant: "29,00 <€>", total, frontendUrl: URL_APP, langue: l });

        expect(subject).toBe(m.sujet);
        expect(html).toContain(m.titre);
        expect(html).toContain(m.intro("29,00 &lt;€&gt;"));
        expect(html).not.toContain("<€>");
        expect(html).toContain(m.suite);
        expect(html).toContain(t.bouton);
        expect(html).toContain(`href="${URL_APP}/subscription"`);
        expect(html).toContain(TEXTES_COMPTE[l].bonjour);
        expect(html).toContain(TEXTES_COMPTE[l].pied);
      });
    }
  }

  it("sans langue, écrit en français", () => {
    const { subject } = abonnementRembourseEmail({ montant: "29 €", total: true, frontendUrl: URL_APP });
    expect(subject).toBe(TEXTES_SUITE.fr.abonnementRembourse.total.sujet);
  });

  it("le total et le partiel ne se disent pas la même chose, dans aucune langue", () => {
    for (const l of LANGUES as readonly Langue[]) {
      const t = TEXTES_SUITE[l].abonnementRembourse;
      expect(t.total.sujet).not.toBe(t.partiel.sujet);
      expect(t.total.intro("X")).not.toBe(t.partiel.intro("X"));
    }
  });
});
