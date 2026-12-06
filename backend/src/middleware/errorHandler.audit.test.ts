import * as Sentry from "@sentry/node";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { z, ZodError, type ZodIssue } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../utils/asyncHandler";
import { errorHandler, OrigineNonAutorisee } from "./errorHandler";
import { MAX_LOGO_SIZE_MB, MAX_UPLOAD_SIZE_MB } from "./upload";

/**
 * Audit par sabotage de errorHandler.ts : 124 variantes introduites une à une. 80 étaient attrapées par errorHandler.test.ts,
 * errorHandler.requetesMalformees.test.ts et les tests d'envoi de fichiers ; ce fichier tue 43 des 44 survivantes :
 *
 *  - la classe d'origine refusée a son nom et son message ; sa réponse porte le code ORIGINE_NON_AUTORISEE ;
 *  - chacun des sept messages du lecteur multipart donne un 400 « formulaire illisible », en entier (ni plus long, ni préfixé), et
 *    seulement pour une vraie Error : un objet qui porte le même message, null ou undefined restent des pannes (500) ;
 *  - le statut d'une erreur de requête se lit dans `status` avant `statusCode`, seulement quand c'est un nombre, de 400 à 499 :
 *    399 reste une panne ; 413 donne « trop volumineux » même sans type, le type « entity.too.large » le donne même avec un autre
 *    statut ; « entity.parse.failed » donne 400 « corps illisible » quel que soit le statut ; toute autre erreur 4xx garde son statut ;
 *  - un message de validation explicite dont le « code » n'est pas un texte ne produit pas de code ; le chemin d'un champ imbriqué
 *    est écrit avec des points ;
 *  - le plafond d'un envoi trop gros est celui du logo ou du tampon (2 Mo) seulement pour /agency/logo et /agency/stamp, avec ou sans
 *    paramètres d'URL, jamais pour un chemin qui les prolonge ou les contient ; une autre erreur d'envoi donne un 400 en clair ;
 *  - une ApiError 499 garde son message et son code, sans être journalisée ni envoyée à Sentry ; l'envoi à Sentry est attendu AVANT la réponse ; une ApiError 5xx
 *    garde son code et ses valeurs ; le message d'une panne est exactement « Erreur interne du serveur ».
 *
 * Une variante reste vivante et est ÉQUIVALENTE : `if (code === null || code < 400 …)` sans le test de `null` : `null < 400` vaut
 * `true` en JavaScript, la fonction rend `null` dans les deux cas.
 */
vi.mock("@sentry/node", () => ({ init: vi.fn(), setupExpressErrorHandler: vi.fn(), flush: vi.fn() }));

function fakeRes() {
  const res = { status: vi.fn(), json: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}
const noop = vi.fn() as unknown as NextFunction;
const requete = (originalUrl = "/api/test") => ({ method: "POST", path: originalUrl.split("?")[0], originalUrl }) as Request;

async function repondre(err: unknown, req: Request = requete()) {
  const res = fakeRes();
  await errorHandler(err, req, res, noop);
  return { status: res.status.mock.calls[0]?.[0] as number, corps: res.json.mock.calls[0]?.[0] as Record<string, unknown> };
}
const avecStatut = (champs: Record<string, unknown>) => Object.assign(new Error("détail interne"), champs);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(Sentry.flush).mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("origine non autorisée", () => {
  it("la classe porte son nom et son message", () => {
    const erreur = new OrigineNonAutorisee();
    expect(erreur.name).toBe("OrigineNonAutorisee");
    expect(erreur.message).toBe("Non autorisé par CORS");
  });

  it("répond 403 avec le code ORIGINE_NON_AUTORISEE", async () => {
    expect(await repondre(new OrigineNonAutorisee())).toEqual({
      status: 403,
      corps: { error: "Origine non autorisée.", code: "ORIGINE_NON_AUTORISEE" },
    });
  });
});

describe("formulaire de fichier illisible", () => {
  const attendu = { status: 400, corps: { error: "Envoi invalide : le formulaire de fichier est illisible.", code: "FORMULAIRE_ILLISIBLE" } };

  it.each([
    "Multipart: Boundary not found",
    "Malformed part header",
    "Malformed urlencoded form",
    "Unexpected end of form",
    "Unexpected end of file",
    "Part terminated early due to unexpected end of multipart data",
    "Unexpected end of multipart data",
  ])("« %s » donne un 400 en clair", async (message) => {
    expect(await repondre(new Error(message))).toEqual(attendu);
  });

  it("le message doit être exactement l'un des sept : ni préfixe, ni suite", async () => {
    for (const message of ["Erreur : Multipart: Boundary not found", "Unexpected end of multipart data : colonne users.email"]) {
      expect((await repondre(new Error(message))).status, message).toBe(500);
    }
  });

  it("un objet qui n'est pas une Error, même avec le même message, reste une panne", async () => {
    expect((await repondre({ message: "Multipart: Boundary not found" })).status).toBe(500);
  });

  it("null, undefined, un texte et un nombre restent des pannes (500), sans faire échouer le gestionnaire", async () => {
    for (const valeur of [null, undefined, "texte", 42]) {
      expect(await repondre(valeur), String(valeur)).toEqual({ status: 500, corps: { error: "Erreur interne du serveur", code: "INTERNAL_ERROR" } });
    }
  });
});

describe("statut d'une erreur de requête", () => {
  it("lit `status` avant `statusCode`, et `statusCode` seul quand `status` manque", async () => {
    expect((await repondre(avecStatut({ status: 404, statusCode: 400 }))).status).toBe(404);
    expect((await repondre(avecStatut({ statusCode: 405 }))).status).toBe(405);
    expect((await repondre(avecStatut({ status: 406 }))).status).toBe(406);
  });

  it("ignore un statut qui n'est pas un nombre", async () => {
    expect((await repondre(avecStatut({ status: "404" }))).status).toBe(500);
    expect((await repondre(avecStatut({ status: "404", statusCode: 409 }))).status).toBe(409);
  });

  it("399 est une panne, 400 et 499 sont des erreurs de requête", async () => {
    expect((await repondre(avecStatut({ status: 399 }))).status).toBe(500);
    expect((await repondre(avecStatut({ status: 400 }))).status).toBe(400);
    expect((await repondre(avecStatut({ status: 499 }))).status).toBe(499);
    expect((await repondre(avecStatut({ status: 500 }))).status).toBe(500);
  });

  it("413, ou le type « entity.too.large » : requête trop volumineuse", async () => {
    const attendu = { status: 413, corps: { error: "Requête trop volumineuse.", code: "CORPS_TROP_VOLUMINEUX" } };
    expect(await repondre(avecStatut({ status: 413 }))).toEqual(attendu);
    expect(await repondre(avecStatut({ status: 400, type: "entity.too.large" }))).toEqual(attendu);
  });

  it("« entity.parse.failed » : 400, corps illisible, quel que soit le statut", async () => {
    const attendu = { status: 400, corps: { error: "Corps de requête illisible : le JSON envoyé est invalide.", code: "CORPS_ILLISIBLE" } };
    expect(await repondre(avecStatut({ status: 422, type: "entity.parse.failed" }))).toEqual(attendu);
    expect(await repondre(avecStatut({ status: 400, type: "entity.parse.failed" }))).toEqual(attendu);
  });

  it("toute autre erreur 4xx garde son statut, avec un message neutre qui ne reprend pas le détail", async () => {
    expect(await repondre(avecStatut({ status: 405 }))).toEqual({
      status: 405,
      corps: { error: "Requête invalide.", code: "REQUETE_INVALIDE" },
    });
  });
});

describe("validation Zod", () => {
  it("un message explicite dont le « code » n'est pas un texte ne produit aucun code", async () => {
    const erreur = new ZodError([{ code: "custom", message: "Indiquez l'indicatif du pays", path: ["phone"], params: { code: 5 } } as unknown as ZodIssue]);
    expect(await repondre(erreur)).toEqual({ status: 400, corps: { error: "Indiquez l'indicatif du pays" } });
  });

  it("un champ imbriqué est nommé avec des points", async () => {
    const resultat = z.object({ adresse: z.object({ ville: z.string() }) }).safeParse({ adresse: { ville: 3 } });
    if (resultat.success) throw new Error("le schéma aurait dû rejeter cette valeur");

    const { corps } = await repondre(resultat.error);

    expect(corps.params).toEqual({ fields: "adresse.ville" });
    expect(corps.error).toContain("champ concerné : adresse.ville");
  });
});

describe("envoi de fichier trop gros", () => {
  const tropGros = () => new multer.MulterError("LIMIT_FILE_SIZE");
  const plafond = async (url: string) => {
    const { status, corps } = await repondre(tropGros(), requete(url));
    expect(status).toBe(400);
    expect(corps.code).toBe("LIMIT_FILE_SIZE");
    expect(corps.error).toBe(`Fichier trop volumineux (${(corps.params as { max: number }).max} Mo maximum).`);
    return (corps.params as { max: number }).max;
  };

  it("les plafonds du logo et du reste sont distincts", () => {
    expect(MAX_LOGO_SIZE_MB).not.toBe(MAX_UPLOAD_SIZE_MB);
  });

  it("le logo et le tampon ont le plafond du logo, avec ou sans paramètres d'URL", async () => {
    for (const url of ["/api/agency/logo", "/api/agency/stamp", "/api/agency/logo?v=2", "/agency/stamp?x=1&y=2"]) {
      expect(await plafond(url), url).toBe(MAX_LOGO_SIZE_MB);
    }
  });

  it("tout autre chemin a le plafond général, même s'il contient ou prolonge celui du logo", async () => {
    for (const url of ["/api/properties", "/api/agency/logos", "/api/agency/logo/extra", "/api/myagency/logo", "/api/agency/stampede"]) {
      expect(await plafond(url), url).toBe(MAX_UPLOAD_SIZE_MB);
    }
  });

  it("une autre erreur d'envoi donne un 400 en clair, avec son code", async () => {
    expect(await repondre(new multer.MulterError("LIMIT_UNEXPECTED_FILE"))).toEqual({
      status: 400,
      corps: { error: "Envoi de fichier invalide.", code: "FILE_UPLOAD_INVALID" },
    });
  });
});

describe("erreurs métier et pannes", () => {
  it("une ApiError 499 garde son message et son code, sans être journalisée ni envoyée à Sentry", async () => {
    const reponse = await repondre(new ApiError(499, "Client parti", "CLIENT_PARTI"));

    expect(reponse).toEqual({ status: 499, corps: { error: "Client parti", code: "CLIENT_PARTI" } });
    expect(console.error).not.toHaveBeenCalled();
    expect(Sentry.flush).not.toHaveBeenCalled();
  });

  it("l'envoi à Sentry est attendu AVANT la réponse", async () => {
    let terminer: (envoye: boolean) => void = () => {};
    vi.mocked(Sentry.flush).mockReturnValue(new Promise<boolean>((resolve) => (terminer = resolve)));
    const res = fakeRes();

    const reponse = errorHandler(new Error("panne"), requete(), res, noop);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(res.status).not.toHaveBeenCalled();

    terminer(true);
    await reponse;
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it("une ApiError 5xx garde son statut, son code et ses valeurs", async () => {
    expect(await repondre(new ApiError(503, "Service indisponible", "SERVICE_DOWN", { delai: 30 }))).toEqual({
      status: 503,
      corps: { error: "Service indisponible", code: "SERVICE_DOWN", params: { delai: 30 } },
    });
  });

  it("le message d'une panne est exactement « Erreur interne du serveur », avec son code, que la valeur levée soit une Error ou non", async () => {
    const attendu = { status: 500, corps: { error: "Erreur interne du serveur", code: "INTERNAL_ERROR" } };
    expect(await repondre(new Error("colonne users.email"))).toEqual(attendu);
    expect(await repondre("texte levé")).toEqual(attendu);
  });
});
