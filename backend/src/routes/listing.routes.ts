import { Router } from "express";
import {
  createListing,
  createPublicLead,
  deleteListing,
  deleteListingLead,
  getListing,
  getPublicListing,
  listListingLeads,
  listListings,
  listPublicCountries,
  listPublicListings,
  sitemapAnnonces,
  updateListing,
  updateListingLead,
} from "../controllers/listing.controller";
import { authenticate, requireActiveSubscription, requireRole } from "../middleware/auth";
import { uploadListingImage } from "../middleware/upload";
import { listingLeadLimiter } from "../middleware/rateLimit";

const router = Router();

// `image` : le champ historique (une photo) ; `photos` : jusqu'à 5. Le plafond réel (5 au total, avec les photos conservées)
// est vérifié par le contrôleur, avec un message précis : 10 ici ne sert qu'à borner ce que multer garde en mémoire.
const uploadPhotosAnnonce = uploadListingImage.fields([
  { name: "image", maxCount: 1 },
  { name: "photos", maxCount: 10 },
]);

// Vitrine publique : aucune authentification, comme GET /api/subscription/plans
// (voir subscription.routes.ts) — pas un `router.use(authenticate...)` global
// suivi d'une exception, puisqu'ici c'est l'inverse qui domine (la majorité
// de ce qui suit est public, seul le CRM gestionnaire est protégé).
router.get("/public", listPublicListings);
router.get("/public/countries", listPublicCountries);
// Avant "/public/:id" : sinon « sitemap.xml » serait pris pour l'identifiant d'une annonce.
router.get("/public/sitemap.xml", sitemapAnnonces);
router.get("/public/:id", getPublicListing);
router.post("/public/:id/leads", listingLeadLimiter, createPublicLead);

// CRM gestionnaire : "/leads" et "/leads/:id" sont enregistrées AVANT "/:id"
// ci-dessous, sans quoi Express ferait matcher "/leads" par la route
// dynamique "/:id" (id="leads") — jamais atteinte, la route CRM Leads.
router.get("/leads", authenticate, requireRole("MANAGER"), requireActiveSubscription, listListingLeads);
router.patch("/leads/:id", authenticate, requireRole("MANAGER"), requireActiveSubscription, updateListingLead);
router.delete("/leads/:id", authenticate, requireRole("MANAGER"), requireActiveSubscription, deleteListingLead);

router.get("/", authenticate, requireRole("MANAGER"), requireActiveSubscription, listListings);
router.get("/:id", authenticate, requireRole("MANAGER"), requireActiveSubscription, getListing);
router.post(
  "/",
  authenticate,
  requireRole("MANAGER"),
  requireActiveSubscription,
  uploadPhotosAnnonce,
  createListing
);
router.put(
  "/:id",
  authenticate,
  requireRole("MANAGER"),
  requireActiveSubscription,
  uploadPhotosAnnonce,
  updateListing
);
router.delete("/:id", authenticate, requireRole("MANAGER"), requireActiveSubscription, deleteListing);

export default router;
