import { and, desc, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { Request, Response } from "express";
import { z } from "zod";
import { db } from "../db/client";
import { listingLeads, listings, users } from "../db/schema";
import { assertFileContentMatchesDeclaredType } from "../middleware/upload";
import { logActivity } from "../services/activity.service";
import { prevenirDemandeVitrine } from "../services/demandeVitrine.service";
import { uploadPublicFile } from "../services/storage.service";
import { ApiError, asyncHandler } from "../utils/asyncHandler";
import { deleteStorageObjectBestEffort } from "../services/storage.service";
import { assertOwnership } from "../utils/authorization";
import { buildPaginatedResult, parsePagination } from "../utils/pagination";
import { deviseSchema } from "../utils/devises";
import { paysSchema } from "../utils/pays";
import { dateSaisieSchema } from "../utils/dates";
import { MONTANT_MAXIMUM, SURFACE_MAXIMUM } from "../utils/montant";
import { construireSitemapAnnonces, PLAFOND_URLS_SITEMAP } from "../services/sitemapAnnonces.service";
import { avecPhotos, MAX_PHOTOS_PAR_ANNONCE, photosDeLAnnonce, repartirPhotos } from "../utils/photosAnnonce";

/**
 * Module "CRM Leads & Visites" + vitrine publique : annonces (listings)
 * publiables par le gestionnaire, consultables sans authentification par
 * n'importe quel visiteur (avec filtrage par pays — "Filtrage Pays"), et
 * demandes de contact/visite (listingLeads) qu'un visiteur peut soumettre
 * sans compte, qui atterrissent ensuite dans un CRM côté gestionnaire.
 *
 * Les tables `listings`/`listingLeads` existent déjà en base (voir la note en
 * tête de schema.ts : créées directement en base en parallèle de ce
 * chantier), avec des contraintes CHECK non modélisées dans Drizzle — les
 * enums Zod ci-dessous DOIVENT rester synchronisés avec ces contraintes
 * (voir les valeurs listées dans les commentaires de schema.ts), sous peine
 * de laisser passer côté applicatif une valeur que la base rejettera.
 */
const LISTING_TYPES = ["RENT", "SALE", "PROMOTION", "LAND", "OTHER"] as const;
const LISTING_STATUSES = ["PUBLISHED", "DRAFT", "ARCHIVED"] as const;
const PRICE_PERIODS = ["MONTH", "ONE_TIME"] as const;
const LEAD_REQUEST_TYPES = ["VISIT", "INFO"] as const;
const LEAD_STATUSES = ["NEW", "CONTACTED", "VISITED", "CONVERTED", "ARCHIVED"] as const;

// Un champ booléen envoyé en multipart/form-data (upload d'image oblige,
// comme property.controller.ts) arrive toujours sous forme de chaîne
// ("true"/"false"), jamais de vrai booléen JSON — z.coerce.boolean() serait
// piégeux ici : TOUTE chaîne non vide (y compris "false") est "truthy" et
// deviendrait donc `true`.
const booleanField = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) => v === true || v === "true");

const listingSchema = z.object({
  type: z.enum(LISTING_TYPES).optional(),
  // Une annonce est lue par des visiteurs sans compte : tout est borné (et « 1e999 » devient Infinity après coercition).
  // trim() : une annonce faite d'espaces passait min(2) et s'affichait vide sur la vitrine publique.
  title: z.string().trim().min(2).max(200, "Le titre ne peut pas dépasser 200 caractères"),
  description: z.string().trim().min(2).max(5000, "La description ne peut pas dépasser 5 000 caractères"),
  price: z.coerce.number().finite().positive().max(MONTANT_MAXIMUM, "Le prix est trop élevé"),
  currency: deviseSchema.optional(),
  pricePeriod: z.enum(PRICE_PERIODS).optional(),
  surface: z.coerce.number().finite().positive().max(SURFACE_MAXIMUM, "La surface est trop élevée").optional(),
  rooms: z.coerce.number().int().positive().max(1000, "Le nombre de pièces est trop élevé").optional(),
  location: z.string().trim().min(2).max(200, "La localisation ne peut pas dépasser 200 caractères"),
  contactPhone: z.string().max(40, "Le numéro est trop long").optional(),
  contactWhatsapp: z.string().max(40, "Le numéro est trop long").optional(),
  contactEmail: z.string().max(254, "L'adresse email est trop longue").email().optional(),
  status: z.enum(LISTING_STATUSES).optional(),
  featured: booleanField,
  // Code pays ISO 3166-1 alpha-2 (ex: "SN", "FR") — c'est la clé du filtrage
  // pays côté vitrine publique (listPublicCountries/listPublicListings
  // ci-dessous) : une annonce sans pays renseigné n'apparaîtra jamais dans un
  // filtre par pays, d'où le format contraint (mais le champ reste optionnel
  // pour rester compatible avec des lignes existantes créées hors API). Limité à la zone couverte (France et UEMOA,
  // voir utils/pays.ts) ; le filtre public ci-dessous reste large : filtrer sur un autre pays ne renvoie simplement rien.
  country: paysSchema.optional(),
});

const publicFilterSchema = z.object({
  // Même normalisation que l'enregistrement : le filtre compare le code tel quel.
  country: z.string().length(2).transform((v) => v.toUpperCase()).optional(),
  type: z.enum(LISTING_TYPES).optional(),
});

const leadSchema = z.object({
  // Route publique, sans authentification : des plafonds évitent d'y stocker des textes démesurés.
  prospectName: z.string().trim().min(2).max(120),
  prospectEmail: z.string().email().max(254),
  // Un simple min(6) laissait passer n'importe quel texte ("bonjour", six
  // lettres) — un formulaire public, sans le sélecteur d'indicatif pays
  // utilisé ailleurs (ChampTelephone), ne peut pas imposer le format E.164
  // complet sans rejeter des numéros locaux légitimes. On exige au moins la
  // FORME d'un numéro (chiffres, espaces et séparateurs usuels), pour que le
  // gestionnaire ne découvre pas un prospect injoignable au moment de
  // l'appeler.
  prospectPhone: z.string().max(40, "Numéro de téléphone invalide").regex(/^[+\d][\d\s().-]{5,}$/, "Numéro de téléphone invalide"),
  requestType: z.enum(LEAD_REQUEST_TYPES).optional(),
  preferredDate: dateSaisieSchema.optional(),
  // Un message fait d'espaces n'est pas un message : il n'est pas enregistré.
  message: z.string().trim().max(2000).optional().transform((v) => v || undefined),
});

const leadUpdateSchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  notes: z.string().max(2000).optional(),
});

const leadFilterSchema = z.object({
  listingId: z.string().optional(),
  status: z.enum(LEAD_STATUSES).optional(),
});

/**
 * Retire des annonces exposées à un visiteur non authentifié les champs
 * internes : l'identifiant du gestionnaire et l'état de modération (une
 * annonce visible n'est, par définition, pas masquée).
 */
function toPublicListing(listing: typeof listings.$inferSelect) {
  const { managerId: _managerId, hiddenByAdminAt: _hidden, moderationReason: _reason, ...publicFields } = listing;
  return avecPhotos(publicFields);
}

/**
 * Le gestionnaire a-t-il encore accès à son espace ? Même règle que requireActiveSubscription (middleware/auth.ts) :
 * essai en cours, abonnement actif (sans date de fin : à vie), ou abonnement résilié jusqu'au terme de la période déjà
 * payée. Écrite en SQL pour pouvoir filtrer la vitrine sans charger les comptes, avec l'heure de la BASE (`now()`) :
 * une date calculée ici serait figée au chargement du module.
 */
export const abonnementEnCours = or(
  and(eq(users.subscriptionStatus, "TRIAL"), gt(users.trialEndsAt, sql`now()`)),
  and(eq(users.subscriptionStatus, "ACTIVE"), or(isNull(users.subscriptionEndsAt), gt(users.subscriptionEndsAt, sql`now()`))),
  and(eq(users.subscriptionStatus, "CANCELLED"), gt(users.subscriptionEndsAt, sql`now()`))
);

/**
 * Une annonce est visible de tous si le gestionnaire l'a publiée, que
 * l'administration ne l'a pas masquée, ET que le compte de son gestionnaire
 * n'est ni suspendu ni arrivé au terme de son abonnement. Condition UNIQUE pour
 * toutes les lectures publiques (et pour la visibilité « réelle » affichée à
 * l'administration) : en oublier une laisserait une annonce modérée accessible
 * par cette seule voie.
 *
 * L'état du compte est évalué À LA LECTURE (sous-requête), pas recopié dans
 * les annonces : rien n'est modifié à la suspension ni à l'expiration, et la
 * levée de la suspension ou le renouvellement rétablissent les annonces
 * d'eux-mêmes, sans qu'on ait à distinguer ce que le compte a masqué de ce que
 * le gestionnaire avait déjà dépublié ou que l'administration avait déjà modéré.
 *
 * Un abonnement terminé ferme le CRM du gestionnaire (402) : laisser sa vitrine
 * ouverte faisait répondre « demande envoyée » à des visiteurs dont personne ne
 * pouvait lire la demande.
 */
export const visibleSurLaVitrine = and(
  eq(listings.status, "PUBLISHED"),
  isNull(listings.hiddenByAdminAt),
  exists(
    db
      .select({ un: sql`1` })
      .from(users)
      .where(and(eq(users.id, listings.managerId), isNull(users.suspendedAt), abonnementEnCours))
  )
);

// --- Vitrine publique (aucune authentification) ---

export const listPublicListings = asyncHandler(async (req: Request, res: Response) => {
  const filters = publicFilterSchema.parse(req.query);
  const pagination = parsePagination(req);

  const whereClause = and(
    visibleSurLaVitrine,
    filters.country ? eq(listings.country, filters.country) : undefined,
    filters.type ? eq(listings.type, filters.type) : undefined
  );

  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(listings)
      .where(whereClause)
      .orderBy(desc(listings.featured), desc(listings.createdAt))
      .limit(pagination.pageSize)
      .offset(pagination.offset),
    db.select({ count: sql<number>`count(*)::int` }).from(listings).where(whereClause),
  ]);

  res.json(buildPaginatedResult(rows.map(toPublicListing), count, pagination));
});

/**
 * Plan du site des annonces (XML), pour les moteurs de recherche : la vitrine pagine par boutons, donc au-delà de la première page une
 * annonce n'est atteignable par un robot que par ce plan. Mêmes annonces que la vitrine (visibleSurLaVitrine), servies À LA DEMANDE :
 * le plan fait au build du site n'est refait qu'à chaque déploiement, alors qu'une annonce se publie à tout moment. Mis en cache une
 * heure par le réseau de Vercel (une requête par heure, pas une par robot).
 */
export const sitemapAnnonces = asyncHandler(async (_req: Request, res: Response) => {
  const rows = await db
    .select({ id: listings.id, updatedAt: listings.updatedAt })
    .from(listings)
    .where(visibleSurLaVitrine)
    .orderBy(desc(listings.createdAt))
    .limit(PLAFOND_URLS_SITEMAP);

  res
    .type("application/xml")
    .set("Cache-Control", "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400")
    .send(construireSitemapAnnonces(rows));
});

/**
 * Pays pour lesquels au moins une annonce est actuellement PUBLISHED — sert à
 * peupler le sélecteur de filtrage pays côté vitrine sans jamais proposer un
 * pays dont le résultat serait systématiquement vide.
 */
export const listPublicCountries = asyncHandler(async (_req: Request, res: Response) => {
  const rows = await db
    .selectDistinct({ country: listings.country })
    .from(listings)
    .where(visibleSurLaVitrine);

  const countries = rows
    .map((r: { country: string | null }) => r.country)
    .filter((c: string | null): c is string => Boolean(c))
    .sort();

  res.json({ countries });
});

export const getPublicListing = asyncHandler(async (req: Request, res: Response) => {
  const [listing] = await db
    .select()
    .from(listings)
    .where(and(eq(listings.id, req.params.id), visibleSurLaVitrine));
  // Une annonce DRAFT/ARCHIVED (ou masquée, ou d'un compte suspendu) renvoie 404 comme si elle n'existait pas —
  // jamais un 403 qui confirmerait au visiteur qu'une annonce existe mais lui
  // est cachée (même principe de non-divulgation que le 404 d'ownership côté
  // gestionnaire ailleurs dans l'app).
  if (!listing) throw new ApiError(404, "Annonce introuvable", "LISTING_NOT_FOUND");

  res.json(toPublicListing(listing));
});

/**
 * Un visiteur non authentifié soumet une demande de visite ou d'information
 * sur une annonce publiée — c'est la SEULE écriture en base de tout le
 * backend accessible sans authentification (voir listingLeadLimiter,
 * rateLimit.ts, monté sur cette route). Le lead est rattaché au gestionnaire
 * propriétaire de l'annonce (jamais choisi par l'appelant), pour qu'il
 * atterrisse dans le bon CRM.
 */
export const createPublicLead = asyncHandler(async (req: Request, res: Response) => {
  const body = leadSchema.parse(req.body);

  const [listing] = await db
    .select()
    .from(listings)
    .where(and(eq(listings.id, req.params.id), visibleSurLaVitrine));
  if (!listing) throw new ApiError(404, "Annonce introuvable", "LISTING_NOT_FOUND");

  const [lead] = await db
    .insert(listingLeads)
    .values({
      listingId: listing.id,
      managerId: listing.managerId,
      prospectName: body.prospectName,
      prospectEmail: body.prospectEmail,
      prospectPhone: body.prospectPhone,
      requestType: body.requestType,
      preferredDate: body.preferredDate,
      message: body.message,
    })
    .returning();

  await logActivity({
    managerId: listing.managerId,
    action: "listing_lead.create",
    entityType: "listing_lead",
    entityId: lead.id,
    entityLabel: body.prospectName,
    details: `Nouvelle demande (${body.requestType ?? "VISIT"}) reçue via la vitrine pour l'annonce « ${listing.title} »`,
  });

  await prevenirDemandeVitrine(lead, listing.title);

  res.status(201).json({ message: "Demande envoyée avec succès" });
});

// --- CRM gestionnaire (authentifié) ---

async function loadListingForManager(listingId: string, managerId: string) {
  const [listing] = await db.select().from(listings).where(eq(listings.id, listingId));
  assertOwnership(listing, (l) => l.managerId, managerId, "Annonce introuvable", 404, "LISTING_NOT_FOUND");
  return listing;
}

export const listListings = asyncHandler(async (req: Request, res: Response) => {
  const pagination = parsePagination(req);
  const whereClause = eq(listings.managerId, req.user!.userId);

  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(listings)
      .where(whereClause)
      .orderBy(desc(listings.createdAt))
      .limit(pagination.pageSize)
      .offset(pagination.offset),
    db.select({ count: sql<number>`count(*)::int` }).from(listings).where(whereClause),
  ]);

  res.json(buildPaginatedResult(rows.map(avecPhotos), count, pagination));
});

export const getListing = asyncHandler(async (req: Request, res: Response) => {
  const listing = await loadListingForManager(req.params.id, req.user!.userId);
  res.json(avecPhotos(listing));
});

// --- Photos d'une annonce (1 à 5, la première est l'image principale) ---

type FichiersAnnonce = { image?: Express.Multer.File[]; photos?: Express.Multer.File[] };

/**
 * Les nouvelles photos envoyées, dans l'ordre : le champ historique `image` (une seule photo, que l'ancien formulaire envoyait
 * et qui REMPLAÇAIT la photo principale) d'abord, puis `photos` (plusieurs). Le contenu de chacune est confronté au type déclaré
 * AVANT tout envoi vers le stockage.
 */
function nouvellesPhotos(req: Request): { image: Express.Multer.File[]; photos: Express.Multer.File[] } {
  const fichiers = (req.files ?? {}) as FichiersAnnonce;
  const image = fichiers.image ?? [];
  const photos = fichiers.photos ?? [];
  for (const fichier of [...image, ...photos]) assertFileContentMatchesDeclaredType(fichier);
  return { image, photos };
}

/**
 * Envoie les photos vers le stockage public. Si l'une échoue, celles déjà envoyées sont retirées (best-effort) : sans cela,
 * un envoi partiel laissait des fichiers publics qu'aucune ligne en base ne référence.
 */
async function televerserPhotos(fichiers: Express.Multer.File[]): Promise<string[]> {
  const resultats = await Promise.allSettled(fichiers.map((f) => uploadPublicFile(f, "listings")));
  const echec = resultats.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (echec) {
    const envoyees = resultats.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    await Promise.all(envoyees.map((url) => deleteStorageObjectBestEffort(url).catch(() => undefined)));
    throw echec.reason;
  }
  return resultats.map((r) => (r as PromiseFulfilledResult<string>).value);
}

function refuserTropDePhotos(total: number) {
  if (total > MAX_PHOTOS_PAR_ANNONCE) {
    throw new ApiError(400, `Une annonce accepte ${MAX_PHOTOS_PAR_ANNONCE} photos au plus`, "LISTING_PHOTO_LIMIT", { max: MAX_PHOTOS_PAR_ANNONCE });
  }
}

function refuserPublicationSansPhoto() {
  throw new ApiError(400, "Ajoutez au moins une photo pour publier l'annonce (ou enregistrez-la en brouillon)", "LISTING_PHOTO_REQUIRED");
}

/**
 * Le champ `keep` : le tableau JSON des photos EXISTANTES à conserver, dans l'ordre voulu (la première devient la principale).
 * Seules des adresses déjà portées par l'annonce sont acceptées : sinon un gestionnaire pourrait y glisser l'adresse d'un fichier
 * qui n'est pas le sien, et la faire retirer du stockage à la prochaine modification.
 */
function lirePhotosConservees(brut: unknown, existantes: string[]): string[] {
  let valeur: unknown = brut;
  if (typeof brut === "string") {
    try {
      valeur = JSON.parse(brut);
    } catch {
      throw new ApiError(400, "Liste de photos à conserver invalide", "LISTING_PHOTO_INVALID");
    }
  }
  if (!Array.isArray(valeur) || valeur.some((v) => typeof v !== "string" || !existantes.includes(v))) {
    throw new ApiError(400, "Liste de photos à conserver invalide", "LISTING_PHOTO_INVALID");
  }
  return [...new Set(valeur as string[])];
}

export const createListing = asyncHandler(async (req: Request, res: Response) => {
  const body = listingSchema.parse(req.body);
  const { image, photos } = nouvellesPhotos(req);
  const aEnvoyer = [...image, ...photos];
  refuserTropDePhotos(aEnvoyer.length);
  // Une annonce est publiée par défaut : sans photo, elle ne l'est pas (le brouillon, lui, peut en attendre).
  if ((body.status ?? "PUBLISHED") === "PUBLISHED" && aEnvoyer.length === 0) refuserPublicationSansPhoto();
  const adresses = await televerserPhotos(aEnvoyer);

  const [listing] = await db
    .insert(listings)
    .values({
      ...body,
      currency: body.currency || "EUR",
      ...repartirPhotos(adresses),
      managerId: req.user!.userId,
    })
    .returning();

  await logActivity({
    req,
    managerId: listing.managerId,
    action: "listing.create",
    entityType: "listing",
    entityId: listing.id,
    entityLabel: listing.title,
    details: `Annonce créée : ${listing.title} (${listing.location})`,
  });

  res.status(201).json(avecPhotos(listing));
});

export const updateListing = asyncHandler(async (req: Request, res: Response) => {
  const body = listingSchema.partial().parse(req.body);
  const existing = await loadListingForManager(req.params.id, req.user!.userId);

  // La vérification de propriété (loadListingForManager, ci-dessus) doit
  // précéder l'upload — même garde-fou que updateProperty
  // (property.controller.ts) : sinon un gestionnaire pouvait faire stocker un
  // fichier arbitraire sur notre infrastructure en visant l'id de l'annonce
  // d'un AUTRE gestionnaire, le 404 n'arrivant qu'après coup.
  const { image, photos } = nouvellesPhotos(req);
  const aEnvoyer = [...image, ...photos];

  const existantes = photosDeLAnnonce(existing);
  // `keep` absent : l'ancien formulaire (une seule photo, qui remplaçait la principale) ou une modification sans rapport avec les
  // photos. Les photos existantes restent, sauf la principale si une nouvelle `image` arrive.
  const conservees =
    req.body.keep === undefined ? (image.length > 0 ? existantes.slice(1) : existantes) : lirePhotosConservees(req.body.keep, existantes);
  const finalesTotal = image.length + conservees.length + photos.length;
  refuserTropDePhotos(finalesTotal);

  const retirees = existantes.filter((adresse) => !conservees.includes(adresse));
  const photosModifiees = aEnvoyer.length > 0 || retirees.length > 0 || conservees.some((adresse, i) => adresse !== existantes[i]);
  // Rien à enregistrer : un corps vide sans photo produisait « No values to set » côté base, soit une erreur 500.
  if (Object.keys(body).length === 0 && !photosModifiees) throw new ApiError(400, "Aucune modification à enregistrer.", "NOTHING_TO_UPDATE");

  // Une annonce publiée doit avoir une photo. Une annonce déjà publiée SANS photo (permise avant cette règle) reste modifiable
  // tant qu'on ne touche pas à ses photos ; la règle joue dès qu'on la publie, ou qu'on retire sa dernière photo.
  if ((body.status ?? existing.status) === "PUBLISHED" && finalesTotal === 0 && (existing.status !== "PUBLISHED" || photosModifiees)) {
    refuserPublicationSansPhoto();
  }

  const nouvelles = await televerserPhotos(aEnvoyer);
  const adressesFinales = [...nouvelles.slice(0, image.length), ...conservees, ...nouvelles.slice(image.length)];

  const [listing] = await db
    .update(listings)
    .set({ ...body, ...(photosModifiees ? repartirPhotos(adressesFinales) : {}) })
    .where(eq(listings.id, existing.id))
    .returning();

  // Les photos retirées ou remplacées partent du stockage PUBLIC : sinon elles restaient accessibles par leur adresse, sans plus
  // aucune ligne en base pour les retrouver. Après l'enregistrement, best-effort (un stockage indisponible ne doit pas faire
  // échouer la modification).
  await Promise.all(retirees.map((adresse) => deleteStorageObjectBestEffort(adresse).catch(() => undefined)));

  await logActivity({
    req,
    managerId: listing.managerId,
    action: "listing.update",
    entityType: "listing",
    entityId: listing.id,
    entityLabel: listing.title,
    details: `Annonce modifiée : ${listing.title}`,
  });

  res.json(avecPhotos(listing));
});

export const deleteListing = asyncHandler(async (req: Request, res: Response) => {
  const existing = await loadListingForManager(req.params.id, req.user!.userId);

  // Contrairement à un bien (property) rattaché à des contrats actifs, une
  // annonce n'a aucune donnée contractuelle qui en dépend : ses demandes de
  // contact (listingLeads) sont de simples enregistrements CRM, pas des
  // engagements juridiques — elles sont supprimées en cascade (onDelete
  // "cascade", voir schema.ts) sans qu'il soit nécessaire de bloquer la
  // suppression de l'annonce.
  await db.delete(listings).where(eq(listings.id, existing.id));

  // Le fichier doit partir avec la ligne qui le référence : une fois celle-ci
  // supprimée, plus rien ne permet de le retrouver pour le purger ensuite.
  // Nettoyage best-effort et APRÈS la suppression en base (voir
  // deleteStorageObjectBestEffort) : un stockage indisponible ne doit jamais
  // faire échouer une suppression demandée par l'utilisateur.
  // Le `catch` est ici, et pas seulement dans le service : best-effort
  // signifie que la suppression déjà enregistrée en base doit répondre
  // succès même si le stockage est indisponible.
  await Promise.all(photosDeLAnnonce(existing).map((adresse) => deleteStorageObjectBestEffort(adresse).catch(() => undefined)));

  await logActivity({
    req,
    managerId: existing.managerId,
    action: "listing.delete",
    entityType: "listing",
    entityId: existing.id,
    entityLabel: existing.title,
    details: `Annonce supprimée : ${existing.title}`,
  });

  res.status(204).send();
});

// --- CRM Leads (authentifié) ---

export const listListingLeads = asyncHandler(async (req: Request, res: Response) => {
  const filters = leadFilterSchema.parse(req.query);
  const pagination = parsePagination(req);

  const whereClause = and(
    eq(listingLeads.managerId, req.user!.userId),
    filters.listingId ? eq(listingLeads.listingId, filters.listingId) : undefined,
    filters.status ? eq(listingLeads.status, filters.status) : undefined
  );

  const [rows, [{ count }]] = await Promise.all([
    db
      // Seul le titre de l'annonce est lu (pas sa description de 5 000 caractères, répétée pour chaque demande).
      .select({ lead: listingLeads, listingTitle: listings.title })
      .from(listingLeads)
      .innerJoin(listings, eq(listingLeads.listingId, listings.id))
      .where(whereClause)
      .orderBy(desc(listingLeads.createdAt))
      .limit(pagination.pageSize)
      .offset(pagination.offset),
    db.select({ count: sql<number>`count(*)::int` }).from(listingLeads).where(whereClause),
  ]);

  const items = rows.map((r: { lead: typeof listingLeads.$inferSelect; listingTitle: string }) => ({
    ...r.lead,
    listingTitle: r.listingTitle,
  }));

  res.json(buildPaginatedResult(items, count, pagination));
});

export const updateListingLead = asyncHandler(async (req: Request, res: Response) => {
  const body = leadUpdateSchema.parse(req.body);

  const [existing] = await db.select().from(listingLeads).where(eq(listingLeads.id, req.params.id));
  assertOwnership(existing, (e) => e.managerId, req.user!.userId, "Demande introuvable", 404, "REQUEST_NOT_FOUND");
  if (Object.keys(body).length === 0) throw new ApiError(400, "Aucune modification à enregistrer.", "NOTHING_TO_UPDATE");

  const [lead] = await db.update(listingLeads).set(body).where(eq(listingLeads.id, existing.id)).returning();

  await logActivity({
    req,
    managerId: lead.managerId,
    action: "listing_lead.update",
    entityType: "listing_lead",
    entityId: lead.id,
    entityLabel: lead.prospectName,
    details: `Demande mise à jour : ${lead.prospectName} → ${lead.status}`,
  });

  res.json(lead);
});

/**
 * Seule voie d'effacement d'un prospect avant ce correctif : supprimer
 * l'ANNONCE entière (cascade, voir deleteListing) — un moyen bien trop
 * grossier pour honorer une simple demande d'effacement d'un prospect, ou
 * pour agir sur le signal de conservation.service.ts (donneesArriveesAEcheance,
 * `leadsAnciens`) sans supprimer au passage une annonce toujours publiée.
 */
export const deleteListingLead = asyncHandler(async (req: Request, res: Response) => {
  const [existing] = await db.select().from(listingLeads).where(eq(listingLeads.id, req.params.id));
  assertOwnership(existing, (e) => e.managerId, req.user!.userId, "Demande introuvable", 404, "REQUEST_NOT_FOUND");

  await db.delete(listingLeads).where(eq(listingLeads.id, existing.id));

  await logActivity({
    req,
    managerId: existing.managerId,
    action: "listing_lead.delete",
    entityType: "listing_lead",
    entityId: existing.id,
    entityLabel: existing.prospectName,
    details: `Demande supprimée : ${existing.prospectName}`,
  });

  res.status(204).send();
});
