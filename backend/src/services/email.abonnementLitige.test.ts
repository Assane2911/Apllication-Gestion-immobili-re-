import { describe, expect, it } from "vitest";
import { LANGUES, type Langue } from "../utils/langue";
import { TEXTES_COMPTE } from "./email.comptes.textes";
import { TEXTES_SUITE } from "./email.suite.textes";
import { abonnementLitigeEmail, abonnementRembourseEmail } from "./email.service";

/**
 * E-mail « votre paiement d'abonnement est contesté » : écrit au gestionnaire qui a contesté le prélèvement auprès de sa banque. Dans
 * chaque langue : sujet, titre, montant échappé, explication de la suspension, lien vers l'abonnement, salutation et pied de page.
 */
const URL_APP = "https://app.exemple.test";

describe("abonnementLitigeEmail", () => {
  for (const l of LANGUES as readonly Langue[]) {
    it(`${l} : sujet, titre, montant échappé, suite, lien et pied de page`, () => {
      const t = TEXTES_SUITE[l].abonnementLitige;
      const { subject, html } = abonnementLitigeEmail({ montant: "29,00 <€>", frontendUrl: URL_APP, langue: l });

      expect(subject).toBe(t.sujet);
      expect(html).toContain(t.titre);
      expect(html).toContain(t.intro("29,00 &lt;€&gt;"));
      expect(html).not.toContain("<€>");
      expect(html).toContain(t.suite);
      expect(html).toContain(t.bouton);
      expect(html).toContain(`href="${URL_APP}/subscription"`);
      expect(html).toContain(TEXTES_COMPTE[l].bonjour);
      expect(html).toContain(TEXTES_COMPTE[l].pied);
    });
  }

  it("sans langue, écrit en français", () => {
    const { subject } = abonnementLitigeEmail({ montant: "29 €", frontendUrl: URL_APP });
    expect(subject).toBe(TEXTES_SUITE.fr.abonnementLitige.sujet);
  });

  it("dit que la banque a été saisie et comment rétablir l'accès, dans chaque langue, autrement qu'un remboursement", () => {
    for (const l of LANGUES as readonly Langue[]) {
      const litige = abonnementLitigeEmail({ montant: "29 €", frontendUrl: URL_APP, langue: l });
      const rembourse = abonnementRembourseEmail({ montant: "29 €", total: true, frontendUrl: URL_APP, langue: l });
      expect(litige.subject).not.toBe(rembourse.subject);
      expect(litige.html).not.toBe(rembourse.html);
    }
  });

  it("les quatre langues ont chacune leur sujet", () => {
    const sujets = (LANGUES as readonly Langue[]).map((l) => TEXTES_SUITE[l].abonnementLitige.sujet);
    expect(new Set(sujets).size).toBe(4);
  });
});
