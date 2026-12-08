import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * Sauvegarde chiffrée des FICHIERS déposés (scripts/sauvegarde/sauvegarder-fichiers.sh et verifier-fichiers.sh, lancés
 * chaque nuit par le workflow `sauvegarde.yml`, après la copie de la base).
 *
 * Le dépôt est public : les fichiers privés (contrats, pièces) ne doivent jamais en sortir en clair. Ces tests font le
 * trajet complet contre un FAUX stockage Supabase local (liste paginée avec sous-dossiers, téléchargement authentifié) :
 * copie chiffrée, restauration dans un dossier, comparaison octet par octet, puis les garde-fous (plafond de taille,
 * téléchargement incomplet, copie abîmée ou falsifiée, rien de sensible dans la sortie).
 *
 * Ils ont besoin de `gpg`, `curl`, `jq` et `tar` : absents, la suite est ignorée (le workflow, lui, refait ce trajet à
 * chaque exécution).
 */
const RACINE = join(__dirname, "../..");
const SAUVEGARDER = join(RACINE, "scripts/sauvegarde/sauvegarder-fichiers.sh");
const VERIFIER = join(RACINE, "scripts/sauvegarde/verifier-fichiers.sh");

const present = (cmd: string, arg = "--version") => spawnSync(cmd, [arg], { stdio: "ignore" }).status === 0;
const disponible = present("gpg") && present("curl") && present("jq") && present("tar");

const PHRASE = "phrase-de-passe-de-test";
const CLE = "cle-de-service-de-test.abc_DEF-123";

type Fichiers = Record<string, Record<string, Buffer>>; // espace → chemin → contenu

let serveur: Server;
let adresse: string;
let stockage: Fichiers = {};
/** Défauts injectables : chemin → statut forcé au téléchargement, ou fausse taille annoncée dans la liste. */
let statutForce: Record<string, number> = {};
let fausseTaille: Record<string, number> = {};
let entreesBrutes: Record<string, Array<{ name: string; id: string | null; metadata: { size: number } | null }>> | null = null;
let appelsListe = 0;

function lire(req: IncomingMessage): Promise<string> {
  return new Promise((ok) => {
    let corps = "";
    req.on("data", (c) => (corps += c));
    req.on("end", () => ok(corps));
  });
}

async function repondre(req: IncomingMessage, res: ServerResponse) {
  const authentifie = req.headers.authorization === `Bearer ${CLE}` && req.headers.apikey === CLE;
  if (!authentifie) {
    res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  const url = new URL(req.url ?? "/", "http://x");
  const liste = url.pathname.match(/^\/storage\/v1\/object\/list\/([^/]+)$/);
  if (req.method === "POST" && liste) {
    appelsListe++;
    const { prefix, limit, offset } = JSON.parse(await lire(req)) as { prefix: string; limit: number; offset: number };
    const espace = liste[1];
    if (entreesBrutes?.[`${espace}|${prefix}`]) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(entreesBrutes[`${espace}|${prefix}`].slice(offset, offset + limit)));
      return;
    }
    const base = prefix === "" ? "" : `${prefix}/`;
    const noms = new Map<string, { name: string; id: string | null; metadata: { size: number } | null }>();
    for (const [chemin, contenu] of Object.entries(stockage[espace] ?? {})) {
      if (!chemin.startsWith(base)) continue;
      const reste = chemin.slice(base.length);
      const [premier, ...suite] = reste.split("/");
      if (suite.length === 0) noms.set(premier, { name: premier, id: `id-${chemin}`, metadata: { size: fausseTaille[chemin] ?? contenu.length } });
      else if (!noms.has(premier)) noms.set(premier, { name: premier, id: null, metadata: null });
    }
    const triees = [...noms.values()].sort((a, b) => a.name.localeCompare(b.name));
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(triees.slice(offset, offset + limit)));
    return;
  }
  const telechargement = url.pathname.match(/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/);
  if (req.method === "GET" && telechargement) {
    const chemin = telechargement[2].split("/").map(decodeURIComponent).join("/");
    const forcee = statutForce[chemin];
    if (forcee) {
      res.writeHead(forcee).end("erreur");
      return;
    }
    const contenu = stockage[telechargement[1]]?.[chemin];
    if (!contenu) {
      res.writeHead(404).end("introuvable");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(contenu);
    return;
  }
  res.writeHead(404).end();
}

let racine: string;
let n = 0;
const dossier = (nom: string) => {
  const d = join(racine, `${nom}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};

type Resultat = { code: number | null; stdout: string; stderr: string };
function lancer(script: string, args: string[], env: Record<string, string>): Promise<Resultat> {
  return new Promise((ok) => {
    const enfant = spawn("bash", [script, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", ...env },
    });
    let stdout = "";
    let stderr = "";
    enfant.stdout.on("data", (c) => (stdout += c));
    enfant.stderr.on("data", (c) => (stderr += c));
    enfant.on("close", (code) => ok({ code, stdout, stderr }));
  });
}
const sauvegarder = (sortie: string, extra: Record<string, string> = {}) =>
  lancer(SAUVEGARDER, [sortie], { SUPABASE_URL: adresse, SUPABASE_SERVICE_ROLE_KEY: CLE, BACKUP_PASSPHRASE: PHRASE, ...extra });
const verifier = (copie: string, restauration?: string, extra: Record<string, string> = {}) =>
  lancer(VERIFIER, restauration ? [copie, restauration] : [copie], { BACKUP_PASSPHRASE: PHRASE, ...extra });

const SECRET = "CONTRAT-CONFIDENTIEL-NE-DOIT-PAS-FUIR";
function jeuDeFichiers(): Fichiers {
  return {
    "private-uploads": {
      "contrats/2026/Contrat Awa Diallo éà.pdf": Buffer.concat([Buffer.from(SECRET), randomBytes(2048)]),
      "contrats/2026/bail #1 (copie).pdf": randomBytes(500),
      "pieces/identite.jpg": randomBytes(4096),
    },
    "public-uploads": {
      "logos/agence.png": randomBytes(1500),
      "vide.txt": Buffer.alloc(0),
    },
  };
}

describe.skipIf(!disponible)("sauvegarde chiffrée des fichiers", () => {
  beforeAll(async () => {
    racine = mkdtempSync(join(tmpdir(), "sauvegarde-fichiers-"));
    serveur = createServer((req, res) => void repondre(req, res));
    await new Promise<void>((ok) => serveur.listen(0, "127.0.0.1", ok));
    adresse = `http://127.0.0.1:${(serveur.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((ok) => serveur.close(() => ok()));
    rmSync(racine, { recursive: true, force: true });
  });
  beforeEach(() => {
    stockage = jeuDeFichiers();
    statutForce = {};
    fausseTaille = {};
    entreesBrutes = null;
    appelsListe = 0;
  });
  afterEach(() => undefined);

  describe("copie et restauration", () => {
    it("produit une copie chiffrée et son empreinte, sans rien de lisible dedans", async () => {
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie);
      expect(r.code, r.stderr).toBe(0);

      const fichiers = readdirSync(sortie).sort();
      expect(fichiers).toHaveLength(2);
      expect(fichiers[0]).toMatch(/^immoplatform-fichiers-\d{8}-\d{6}\.tar\.gpg$/);
      expect(fichiers[1]).toBe(`${fichiers[0]}.sha256`);
      expect(r.stdout.trim().split("\n").pop()).toBe(fichiers[0]);

      const brut = readFileSync(join(sortie, fichiers[0]));
      expect(brut.includes(Buffer.from(SECRET))).toBe(false);
      expect(brut.includes(Buffer.from("Contrat"))).toBe(false);
      expect(brut.includes(Buffer.from("MANIFEST"))).toBe(false);
      expect(r.stderr).toContain("5 fichiers");
    });

    it("se restaure à l'identique, octet par octet (sous-dossiers, espaces, accents, # et parenthèses, fichier vide)", async () => {
      const sortie = dossier("sortie");
      const copie = (await sauvegarder(sortie)).stdout.trim().split("\n").pop()!;
      const restauration = join(dossier("restauration"), "fichiers");

      const v = await verifier(join(sortie, copie), restauration);
      expect(v.code, v.stderr).toBe(0);

      for (const [espace, contenus] of Object.entries(stockage)) {
        for (const [chemin, contenu] of Object.entries(contenus)) {
          const lu = readFileSync(join(restauration, espace, chemin));
          expect(lu.equals(contenu), `${espace}/${chemin}`).toBe(true);
        }
      }
      expect(v.stdout).toContain("| private-uploads | 3 |");
      expect(v.stdout).toContain("| public-uploads | 2 |");
      expect(v.stdout).toContain("Total : 5 fichiers, tous conformes à leur empreinte.");
      expect(v.stdout).toContain("Fichiers déposés dans le dossier de restauration.");
    });

    it("sans dossier de restauration, vérifie sans rien laisser derrière lui", async () => {
      const sortie = dossier("sortie");
      const copie = (await sauvegarder(sortie)).stdout.trim().split("\n").pop()!;
      const avant = readdirSync(tmpdir()).length;
      const v = await verifier(join(sortie, copie));
      expect(v.code, v.stderr).toBe(0);
      expect(v.stdout).not.toContain("dossier de restauration");
      expect(readdirSync(tmpdir()).length).toBeLessThanOrEqual(avant);
    });

    it("descend dans les sous-dossiers et lit toutes les pages de la liste", async () => {
      stockage = { "private-uploads": {}, "public-uploads": {} };
      for (let i = 0; i < 7; i++) stockage["private-uploads"][`a/b/fichier-${i}.bin`] = randomBytes(10 + i);
      for (let i = 0; i < 3; i++) stockage["private-uploads"][`racine-${i}.bin`] = randomBytes(5);
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie, { FICHIERS_PAGE: "2" });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("10 fichiers");
      expect(appelsListe).toBeGreaterThan(5);
      const v = await verifier(join(sortie, r.stdout.trim().split("\n").pop()!));
      expect(v.stdout).toContain("Total : 10 fichiers");
    });

    it("des espaces vides donnent une copie valide de 0 fichier", async () => {
      stockage = { "private-uploads": {}, "public-uploads": {} };
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("0 fichiers");
      const v = await verifier(join(sortie, r.stdout.trim().split("\n").pop()!));
      expect(v.code, v.stderr).toBe(0);
      expect(v.stdout).toContain("Total : 0 fichiers");
    });

    it("ne copie que les espaces demandés", async () => {
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie, { FICHIERS_BUCKETS: "public-uploads" });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("2 fichiers");
    });
  });

  describe("plafond de taille", () => {
    const poids = () => Object.values(jeuDeFichiers()).flatMap((e) => Object.values(e)).reduce((s, c) => s + c.length, 0);

    it("s'arrête avec un message clair au-dessus du plafond, sans rien écrire", async () => {
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie, { FICHIERS_TAILLE_MAX_OCTETS: "1000" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("au-dessus du plafond de 1000 octets");
      expect(r.stderr).toContain("copie incrémentale");
      expect(r.stderr).toContain("Rien n'a été sauvegardé");
      expect(readdirSync(sortie)).toEqual([]);
    });

    it("accepte exactement le plafond, refuse un octet de moins", async () => {
      const total = poids();
      const ok = await sauvegarder(dossier("ok"), { FICHIERS_TAILLE_MAX_OCTETS: String(total) });
      expect(ok.code, ok.stderr).toBe(0);
      const trop = await sauvegarder(dossier("trop"), { FICHIERS_TAILLE_MAX_OCTETS: String(total - 1) });
      expect(trop.code).toBe(1);
    });

    it("le plafond par défaut est de 10 Mo", async () => {
      stockage = { "private-uploads": { "gros.bin": Buffer.alloc(10 * 1024 * 1024) }, "public-uploads": {} };
      const ok = await sauvegarder(dossier("ok"));
      expect(ok.code, ok.stderr).toBe(0);
      stockage["private-uploads"]["gros.bin"] = Buffer.alloc(10 * 1024 * 1024 + 1);
      const trop = await sauvegarder(dossier("trop"));
      expect(trop.code).toBe(1);
      expect(trop.stderr).toContain("10485760");
    });

    it("refuse un plafond ou une taille de page qui ne sont pas des nombres", async () => {
      expect((await sauvegarder(dossier("a"), { FICHIERS_TAILLE_MAX_OCTETS: "dix" })).stderr).toContain("FICHIERS_TAILLE_MAX_OCTETS");
      expect((await sauvegarder(dossier("b"), { FICHIERS_PAGE: "0" })).stderr).toContain("FICHIERS_PAGE");
    });
  });

  describe("garde-fous de la copie", () => {
    it("exige l'adresse, la clé de service et la phrase de passe", async () => {
      const sortie = dossier("sortie");
      const base = { SUPABASE_URL: adresse, SUPABASE_SERVICE_ROLE_KEY: CLE, BACKUP_PASSPHRASE: PHRASE };
      for (const [absente, mot] of [["SUPABASE_URL", "SUPABASE_URL"], ["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_ROLE_KEY"], ["BACKUP_PASSPHRASE", "BACKUP_PASSPHRASE"]] as const) {
        const env = { ...base } as Record<string, string>;
        delete env[absente];
        const r = await lancer(SAUVEGARDER, [sortie], env);
        expect(r.code, absente).toBe(1);
        expect(r.stderr).toContain(mot);
      }
      const sansDossier = await lancer(SAUVEGARDER, [], base);
      expect(sansDossier.code).toBe(2);
      expect(sansDossier.stderr).toContain("Usage");
      expect((await lancer(SAUVEGARDER, [join(sortie, "inexistant")], base)).code).toBe(2);
    });

    it("refuse une adresse, une clé ou un nom d'espace de forme inattendue", async () => {
      const sortie = dossier("sortie");
      expect((await sauvegarder(sortie, { SUPABASE_URL: "ftp://exemple.supabase.co" })).stderr).toContain("SUPABASE_URL doit être de la forme");
      expect((await sauvegarder(sortie, { SUPABASE_URL: "https://exemple.supabase.co/rest/v1" })).stderr).toContain("SUPABASE_URL doit être de la forme");
      expect((await sauvegarder(sortie, { SUPABASE_SERVICE_ROLE_KEY: 'a"b' })).stderr).toContain("forme inattendue");
      expect((await sauvegarder(sortie, { FICHIERS_BUCKETS: "bon ../mauvais" })).stderr).toContain("nom d'espace de stockage invalide");
      expect(readdirSync(sortie)).toEqual([]);
    });

    it("accepte une adresse terminée par une barre oblique", async () => {
      const r = await sauvegarder(dossier("sortie"), { SUPABASE_URL: `${adresse}/` });
      expect(r.code, r.stderr).toBe(0);
    });

    it("une clé refusée par le serveur donne un message clair, et la clé n'apparaît nulle part dans la sortie", async () => {
      const r = await sauvegarder(dossier("sortie"), { SUPABASE_SERVICE_ROLE_KEY: "mauvaise-cle" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("HTTP 401");
      expect(r.stdout + r.stderr).not.toContain("mauvaise-cle");
      const ok = await sauvegarder(dossier("sortie2"));
      expect(ok.stdout + ok.stderr).not.toContain(CLE);
      expect(ok.stdout + ok.stderr).not.toContain(PHRASE);
    });

    it("un téléchargement en erreur arrête tout : aucune copie à moitié écrite", async () => {
      statutForce["pieces/identite.jpg"] = 500;
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("HTTP 500");
      expect(r.stderr).toContain("Rien n'a été sauvegardé");
      expect(readdirSync(sortie)).toEqual([]);
    });

    it("un fichier dont la taille ne correspond pas à celle annoncée est refusé (téléchargement incomplet)", async () => {
      fausseTaille["pieces/identite.jpg"] = 99999;
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie, { FICHIERS_TAILLE_MAX_OCTETS: "1000000" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("n'a pas la taille annoncée (99999 octets)");
      expect(readdirSync(sortie)).toEqual([]);
    });

    it("un nom de fichier qui remonte dans l'arborescence est refusé", async () => {
      entreesBrutes = { "private-uploads|": [{ name: "../evasion.txt", id: "x", metadata: { size: 1 } }], "public-uploads|": [] };
      const sortie = dossier("sortie");
      const r = await sauvegarder(sortie);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("remonte dans l'arborescence");
      expect(readdirSync(sortie)).toEqual([]);
    });

    it("ne passe ni la clé ni la phrase de passe en argument de commande (visible dans la liste des processus)", () => {
      const texte = readFileSync(SAUVEGARDER, "utf8");
      expect(texte).not.toMatch(/--passphrase\s/);
      expect(texte).toContain("--passphrase-fd 0");
      const code = texte.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
      expect(code).not.toMatch(/\bset -x\b/);
      // La clé n'est écrite que dans le fichier de configuration de curl.
      const lignesAvecCle = texte.split("\n").filter((l) => l.includes("$SUPABASE_SERVICE_ROLE_KEY") && !l.trim().startsWith("#"));
      expect(lignesAvecCle.every((l) => l.includes("printf 'header") || l.includes("=~") || l.includes("-n \"${SUPABASE_SERVICE_ROLE_KEY"))).toBe(true);
      expect(texte).not.toMatch(/curl[^\n]*(Authorization|apikey)/);
    });
  });

  describe("vérification d'une copie", () => {
    async function uneCopie() {
      const sortie = dossier("sortie");
      const nom = (await sauvegarder(sortie)).stdout.trim().split("\n").pop()!;
      return { sortie, nom, chemin: join(sortie, nom) };
    }

    it("refuse une copie dont l'empreinte ne correspond pas, avant tout déchiffrement", async () => {
      const { chemin } = await uneCopie();
      const octets = readFileSync(chemin);
      octets[octets.length - 1] ^= 0xff;
      writeFileSync(chemin, octets);
      const v = await verifier(chemin);
      expect(v.code).toBe(1);
      expect(v.stderr).toContain("empreinte");
      expect(v.stderr).toContain("Rien n'a été déchiffré");
    });

    it("refuse une mauvaise phrase de passe", async () => {
      const { chemin } = await uneCopie();
      const v = await lancer(VERIFIER, [chemin], { BACKUP_PASSPHRASE: "autre" });
      expect(v.code).toBe(1);
      expect(v.stderr).toContain("le déchiffrement a échoué");
    });

    it("exige la phrase de passe et une copie existante", async () => {
      const { chemin } = await uneCopie();
      expect((await lancer(VERIFIER, [chemin], {})).stderr).toContain("BACKUP_PASSPHRASE");
      const sans = await lancer(VERIFIER, [join(racine, "absente.tar.gpg")], { BACKUP_PASSPHRASE: PHRASE });
      expect(sans.code).toBe(2);
      expect(sans.stderr).toContain("Usage");
    });

    it("refuse de restaurer dans un dossier qui n'est pas vide", async () => {
      const { chemin } = await uneCopie();
      const cible = dossier("cible");
      writeFileSync(join(cible, "existant.txt"), "à ne pas écraser");
      const v = await verifier(chemin, cible);
      expect(v.code).toBe(1);
      expect(v.stderr).toContain("n'est pas vide");
      expect(readFileSync(join(cible, "existant.txt"), "utf8")).toBe("à ne pas écraser");
    });

    /** Fabrique une copie falsifiée : déchiffre, modifie le contenu, rechiffre avec la même phrase de passe. */
    function falsifier(chemin: string, modifier: (contenu: string) => void) {
      const atelier = dossier("atelier");
      const tar = join(atelier, "f.tar");
      execFileSync("gpg", ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase", PHRASE, "--decrypt", "--output", tar, chemin]);
      const contenu = join(atelier, "contenu");
      mkdirSync(contenu);
      execFileSync("tar", ["-xf", tar, "-C", contenu]);
      modifier(contenu);
      const nouveau = join(atelier, "nouvelle.tar");
      execFileSync("tar", ["-cf", nouveau, "-C", contenu, "."]);
      const sortie = join(atelier, "nouvelle.tar.gpg");
      execFileSync("gpg", ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase", PHRASE, "--symmetric", "--cipher-algo", "AES256", "--output", sortie, nouveau]);
      return sortie;
    }

    it("refuse une copie dont un fichier a été modifié", async () => {
      const { chemin } = await uneCopie();
      const falsifiee = falsifier(chemin, (c) => writeFileSync(join(c, "fichiers/public-uploads/logos/agence.png"), "modifié"));
      const v = await verifier(falsifiee);
      expect(v.code).toBe(1);
      expect(v.stderr).toContain("ne correspond pas à son empreinte");
    });

    it("refuse une copie qui contient un fichier de plus ou de moins que sa liste d'empreintes", async () => {
      const { chemin } = await uneCopie();
      const enPlus = falsifier(chemin, (c) => writeFileSync(join(c, "fichiers/public-uploads/intrus.txt"), "intrus"));
      const plus = await verifier(enPlus);
      expect(plus.code).toBe(1);
      expect(plus.stderr).toContain("6 fichiers pour 5 empreintes");

      const sansListe = falsifier(chemin, (c) => rmSync(join(c, "MANIFEST.sha256")));
      const moins = await verifier(sansListe);
      expect(moins.code).toBe(1);
      expect(moins.stderr).toContain("liste d'empreintes est absente");
    });

    it("refuse une copie dont un fichier listé a disparu", async () => {
      const { chemin } = await uneCopie();
      const amputee = falsifier(chemin, (c) => rmSync(join(c, "fichiers/private-uploads/pieces/identite.jpg")));
      const v = await verifier(amputee);
      expect(v.code).toBe(1);
    });

    it("la copie se déchiffre aussi à la main, comme l'indique DEPLOYMENT.md (gpg puis tar)", async () => {
      const { chemin } = await uneCopie();
      const atelier = dossier("main");
      execFileSync("gpg", ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase", PHRASE, "--decrypt", "--output", join(atelier, "f.tar"), chemin]);
      execFileSync("tar", ["-xf", join(atelier, "f.tar"), "-C", atelier]);
      expect(existsSync(join(atelier, "MANIFEST.sha256"))).toBe(true);
      expect(readFileSync(join(atelier, "fichiers/public-uploads/logos/agence.png")).equals(stockage["public-uploads"]["logos/agence.png"])).toBe(true);
    });
  });
});
