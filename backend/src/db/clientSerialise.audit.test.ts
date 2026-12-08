import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { creerClientSerialise, DelaiBaseDepasse } from "./clientSerialise";

/**
 * Audit par sabotage de clientSerialise.ts : 53 variantes du code ont été introduites une à une.
 * Les tests existants (clientSerialise.test.ts) en attrapaient 28. Les 25 autres se répartissent ainsi :
 *
 *  - 18 tuées par ce fichier : le message, le nom et la durée en secondes (arrondie) de l'erreur de délai, la raison transmise
 *    à la journalisation du recyclage, une fermeture du client figé qui échoue sans rien casser, le minuteur de garde
 *    annulé (et non laissé courir) après une requête réussie comme après une requête en échec, `unref` posé sur le minuteur,
 *    tous les arguments de `unsafe` (requête directe et `.values()`) et de `begin` transmis au client, options lues sur le
 *    client courant sans en recréer un à chaque lecture, méthodes du client liées à lui (et non à la façade), message de
 *    l'appel direct refusé.
 *  - 7 équivalentes, non testables : les gardes `if (termine) return` et le marquage `termine = true` posés des deux côtés
 *    du minuteur (le minuteur est annulé dès la réponse, et une réponse tardive après le délai résout une promesse déjà
 *    rejetée : sans effet) ; `if (courant !== client) return` dans `recycler` (la file n'exécute qu'une tâche à la fois,
 *    donc deux délais ne peuvent pas viser le même client) ; `tache(courant)` au lieu de `tache(client)` (le client courant
 *    ne peut pas changer entre la lecture et l'appel).
 */
type Thenable = PromiseLike<unknown> & { values: () => Promise<unknown[][]> };

/** Un faux client dont on pilote les réponses : `reponse` donne le sort de chaque requête. */
function client(options: { reponse?: () => Promise<unknown>; nom?: string } = {}) {
  const appels: unknown[][] = [];
  const reponse = options.reponse ?? (() => Promise.resolve([{ ok: true }]));
  const brut = {
    nom: options.nom ?? "client",
    marque: false,
    options: { analyseurs: options.nom ?? "client" },
    unsafe: (...args: unknown[]) => {
      appels.push(args);
      return {
        then: (ok?: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => reponse().then(ok, ko),
        values: () => reponse().then(() => [[args[0]]]),
      };
    },
    begin: (...args: unknown[]) => {
      appels.push(["begin", ...args]);
      return Promise.resolve("transaction faite");
    },
    marquer() {
      (this as { marque: boolean }).marque = true;
    },
    end: vi.fn(async () => {}),
  };
  return { brut, appels };
}

const sur = (facade: unknown) =>
  facade as {
    unsafe: (r: string, p?: unknown[]) => Thenable;
    begin: (...args: unknown[]) => Promise<unknown>;
    options: unknown;
    marquer: () => void;
  };

const jamais = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("erreur de délai", () => {
  it("dit au bout de combien de secondes (arrondi au plus proche) la base n'a pas répondu, avec son nom et son code", async () => {
    const premier = client({ reponse: jamais, nom: "premier" });
    const second = client({ nom: "second" });
    const clients = [premier.brut, second.brut];
    const surRecyclage = vi.fn();
    const db = sur(creerClientSerialise(() => clients.shift() as never, { delaiRequeteMs: 1_600, delaiTransactionMs: 5_000, surRecyclage }));

    const attente = Promise.resolve(db.unsafe("SELECT figee")).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_601);
    const erreur = (await attente) as DelaiBaseDepasse;

    expect(erreur).toBeInstanceOf(DelaiBaseDepasse);
    expect(erreur.name).toBe("DelaiBaseDepasse");
    expect(erreur.code).toBe("DB_TIMEOUT");
    // 1 600 ms : 2 s arrondi, pas 1 s (troncature) ni « 1600 s ».
    expect(erreur.message).toBe("La base de données ne répond pas (aucune réponse après 2 s).");
    expect(surRecyclage).toHaveBeenCalledWith("aucune réponse après 1600 ms");
  });

  it("une transaction figée annonce son propre délai, en secondes", async () => {
    const premier = client({ nom: "premier" });
    const second = client({ nom: "second" });
    const clients = [premier.brut, second.brut];
    const surRecyclage = vi.fn();
    const db = sur(creerClientSerialise(() => clients.shift() as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 4_400, surRecyclage }));
    premier.brut.begin = () => jamais() as never;

    const attente = db.begin(async () => "jamais").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_401);
    const erreur = (await attente) as DelaiBaseDepasse;

    expect(erreur.message).toBe("La base de données ne répond pas (aucune réponse après 4 s).");
    expect(surRecyclage).toHaveBeenCalledWith("aucune réponse après 4400 ms");
  });
});

describe("fermeture du client figé", () => {
  it("une fermeture qui échoue n'est pas une erreur non gérée : le client suivant répond normalement", async () => {
    const premier = client({ reponse: jamais, nom: "premier" });
    const second = client({ nom: "second" });
    // Une fonction ordinaire, pas un espion : un espion s'abonne lui-même au rejet et le rendrait « géré ».
    let fermetures = 0;
    premier.brut.end = (() => {
      fermetures++;
      return Promise.reject(new Error("fermeture impossible"));
    }) as never;
    const clients = [premier.brut, second.brut];
    const db = sur(creerClientSerialise(() => clients.shift() as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    const nonGerees: unknown[] = [];
    const surRejet = (raison: unknown) => nonGerees.push(raison);
    process.on("unhandledRejection", surRejet);
    try {
      const figee = Promise.resolve(db.unsafe("SELECT figee")).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_001);
      await figee;
      const suite = db.unsafe("SELECT apres").values();
      await vi.advanceTimersByTimeAsync(10);
      expect(await suite).toEqual([["SELECT apres"]]);

      // Node signale un rejet non géré après le tour courant : on laisse passer de vrais tours.
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("unhandledRejection", surRejet);
    }

    expect(fermetures).toBe(1);
    expect(nonGerees).toEqual([]);
  });
});

describe("minuteur de garde", () => {
  it("est annulé dès que la requête réussit : aucun minuteur ne reste en attente", async () => {
    const { brut } = client();
    const db = sur(creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    await Promise.resolve(db.unsafe("SELECT 1"));

    expect(vi.getTimerCount()).toBe(0);
  });

  it("est annulé aussi quand la requête échoue", async () => {
    const { brut } = client({ reponse: () => Promise.reject(new Error("échec simulé")) });
    const db = sur(creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    await expect(Promise.resolve(db.unsafe("SELECT 1"))).rejects.toThrow("échec simulé");

    expect(vi.getTimerCount()).toBe(0);
  });

  it("ne retient pas le processus : `unref` est posé sur le minuteur", async () => {
    const original = globalThis.setTimeout;
    const unrefs: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const minuteur = original(fn, ms) as unknown as { unref?: () => unknown };
      if (typeof minuteur.unref === "function") {
        const espion = vi.fn(minuteur.unref.bind(minuteur));
        minuteur.unref = espion;
        unrefs.push(espion);
      }
      return minuteur;
    }) as never);
    const { brut } = client();
    const db = sur(creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    await Promise.resolve(db.unsafe("SELECT 1"));

    expect(unrefs.length).toBeGreaterThan(0);
    expect(unrefs.every((u) => u.mock.calls.length === 1)).toBe(true);
  });
});

describe("arguments transmis au client", () => {
  it("`unsafe` (attendu directement ou en `.values()`) et `begin` reçoivent tous leurs arguments", async () => {
    const { brut, appels } = client();
    const db = sur(creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));
    const corps = async () => "corps";

    await Promise.resolve(db.unsafe("SELECT $1", [42]));
    await db.unsafe("SELECT $2", [43]).values();
    await db.begin("isolation level serializable", corps);

    expect(appels).toEqual([["SELECT $1", [42]], ["SELECT $2", [43]], ["begin", "isolation level serializable", corps]]);
  });
});

describe("façade", () => {
  it("lit les options sur le client courant sans en recréer un à chaque lecture", () => {
    const premier = client({ nom: "premier" });
    const creer = vi.fn(() => premier.brut as never);
    const db = sur(creerClientSerialise(creer, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    expect(db.options).toBe(premier.brut.options);
    expect(db.options).toBe(premier.brut.options);

    expect(creer).toHaveBeenCalledTimes(1);
  });

  it("les méthodes du client lui restent liées : ce qu'elles écrivent sur `this` s'écrit sur le client", () => {
    const { brut } = client();
    const db = sur(creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 }));

    db.marquer();

    expect(brut.marque).toBe(true);
  });

  it("refuse d'être appelé comme une fonction à gabarit, en disant quoi faire", () => {
    const { brut } = client();
    const db = creerClientSerialise(() => brut as never, { delaiRequeteMs: 1_000, delaiTransactionMs: 5_000 });

    expect(() => (db as unknown as () => unknown)()).toThrow(
      "Le client serialisé ne s'utilise pas comme une fonction à gabarit : passer par Drizzle (unsafe, begin)."
    );
  });
});
