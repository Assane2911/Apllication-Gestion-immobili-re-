import * as Sentry from "@sentry/node";
import { and, count, eq, gt, sql } from "drizzle-orm";
import { env } from "../config/env";
import { db } from "../db/client";
import { listingLeads, users } from "../db/schema";
import { enArrierePlan } from "../utils/arrierePlan";
import { langueOuDefaut } from "../utils/langue";
import { listingLeadEmail, sendEmail } from "./email.service";

/**
 * E-mails de demande envoyés au plus par heure à un même gestionnaire. Le formulaire est public : la limite par adresse IP
 * (listingLeadLimiter) n'arrête pas un envoi réparti, qui remplirait la boîte de l'agence et userait le quota d'envoi commun
 * à toute la plateforme. Au-delà, la demande est enregistrée comme les autres ; seul l'e-mail manque.
 */
export const EMAILS_DEMANDE_PAR_HEURE = 10;

const signaler = (err: unknown) => Sentry.captureException(err, { tags: { source: "demandeVitrine.service.prevenirDemandeVitrine" } });

/**
 * Prévient par e-mail le gestionnaire qu'un visiteur a déposé une demande sur l'une de ses annonces. L'adresse est celle du
 * COMPTE, jamais `listings.contactEmail` : cette dernière est saisie librement, on enverrait à une adresse non vérifiée.
 *
 * Ne lève jamais : la demande est déjà enregistrée, et un visiteur ne doit pas lire « erreur » (puis recommencer) parce que
 * l'e-mail de l'agence n'est pas parti.
 */
export async function prevenirDemandeVitrine(lead: typeof listingLeads.$inferSelect, listingTitle: string): Promise<void> {
  try {
    const [recentes] = await db
      .select({ nombre: count() })
      .from(listingLeads)
      .where(and(eq(listingLeads.managerId, lead.managerId), gt(listingLeads.createdAt, sql`now() - interval '1 hour'`)));
    if (recentes.nombre > EMAILS_DEMANDE_PAR_HEURE) return;

    const [gestionnaire] = await db.select({ email: users.email, language: users.language }).from(users).where(eq(users.id, lead.managerId));
    if (!gestionnaire) return;

    const { subject, html } = listingLeadEmail({
      listingTitle,
      requestType: lead.requestType === "INFO" ? "INFO" : "VISIT",
      prospectName: lead.prospectName,
      prospectPhone: lead.prospectPhone,
      prospectEmail: lead.prospectEmail,
      preferredDate: lead.preferredDate,
      hasMessage: Boolean(lead.message),
      frontendUrl: env.frontendUrl,
      langue: langueOuDefaut(gestionnaire.language),
    });
    // Le visiteur n'attend pas l'envoi : la réponse part tout de suite, et la fonction reste en vie jusqu'à la fin.
    enArrierePlan(sendEmail(gestionnaire.email, subject, html).catch(signaler));
  } catch (err) {
    signaler(err);
  }
}
