import { describe, expect, it } from "vitest";
import { invoices } from "../db/schema";
import { testDb } from "../test/setupTestDb";
import { encaisseeDansLAnnee } from "./fiscal.controller";

/**
 * La synthèse fiscale, le Grand Livre, le FEC et l'export SYSCOHADA répondaient 500 en production : la condition « encaissée dans
 * l'année » plaçait des objets Date bruts dans un gabarit `sql`, que drizzle ne convertit pas. Le pilote postgres-js de la production
 * (que drizzle règle pour ne rien sérialiser lui-même) échoue alors avec « Received an instance of Date ». PGlite des tests, lui, les
 * accepte : la requête réussissait ici et échouait en production. On vérifie donc ce que la requête ENVOIE, pas ce qu'elle rend.
 */
describe("condition « encaissée dans l'année » : ce qui part vers la base", () => {
  it("aucun paramètre n'est un objet Date (le pilote de production ne sait pas l'envoyer)", () => {
    const requete = testDb
      .select({ id: invoices.id })
      .from(invoices)
      .where(encaisseeDansLAnnee(new Date("2026-01-01T00:00:00.000Z"), new Date("2026-12-31T23:59:59.999Z")))
      .toSQL();

    const dates = requete.params.filter((p: unknown) => p instanceof Date);

    expect(dates).toEqual([]);
    expect(requete.params).toContain("2026-01-01T00:00:00.000Z");
    expect(requete.params).toContain("2026-12-31T23:59:59.999Z");
  });
});
