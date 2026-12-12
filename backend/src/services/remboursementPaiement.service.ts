import { and, eq, like } from "drizzle-orm";
import { env } from "../config/env";
import { db } from "../db/client";
import { activityLogs, contracts, invoices, platformSubscriptions, properties, users } from "../db/schema";
import { ApiError } from "../utils/asyncHandler";
import { escapeHtml } from "../utils/html";
import { fetchAvecDelai } from "../utils/fetchAvecDelai";
import { langueOuDefaut } from "../utils/langue";
import { formaterMontant } from "../utils/montant";
import { signalerASentry } from "../utils/signalerASentry";
import { logActivity } from "./activity.service";
import { abonnementLitigeEmail, abonnementRembourseEmail, sendEmail } from "./email.service";
import { cancelStripeSubscriptionNow, depuisPlusPetiteUnite } from "./payment.service";

export type NatureEvenement = "REMBOURSEMENT" | "LITIGE";

const ACTIONS: Record<NatureEvenement, string> = {
  REMBOURSEMENT: "paiement_en_ligne.rembourse",
  LITIGE: "paiement_en_ligne.litige",
};

/**
 * Identifiant de la session de paiement (Checkout) qui a produit un paiement Stripe — celle que la facture porte
 * comme référence. Stripe n'annonce un remboursement ou un litige que par le paiement (`payment_intent`) : il faut
 * le redemander à Stripe pour retrouver la facture. `null` quand ce paiement ne vient pas d'une session de la
 * plateforme (un autre produit du même compte Stripe).
 *
 * Lève quand Stripe est injoignable ou refuse : le webhook répond alors en erreur et Stripe rejoue l'événement,
 * plutôt que de perdre le signalement.
 */
export async function retrouverSessionDuPaiement(paymentIntent: string): Promise<string | null> {
  const reponse = await fetchAvecDelai(
    `https://api.stripe.com/v1/checkout/sessions?payment_intent=${encodeURIComponent(paymentIntent)}&limit=1`,
    { headers: { Authorization: `Bearer ${env.payments.stripeSecretKey}` } }
  );
  if (!reponse.ok) throw new ApiError(502, `Stripe a refusé de retrouver la session du paiement ${paymentIntent} (HTTP ${reponse.status}).`, "STRIPE_PAYMENT_LOOKUP_FAILED", { paymentIntent, status: reponse.status });
  const corps = (await reponse.json()) as { data?: Array<{ id?: string }> };
  return corps.data?.[0]?.id ?? null;
}

export interface EvenementPaiement {
  nature: NatureEvenement;
  /** Objet Stripe concerné : le débit (remboursement) ou la contestation (litige) — sert à ne signaler qu'une fois. */
  referenceStripe: string;
  paymentIntent: string;
  /** Montant remboursé ou contesté, en plus petite unité de la devise. */
  montantBrut: number;
  devise: string;
  /** Remboursement : montant du débit, et Stripe dit lui-même que le débit est remboursé en totalité (voir RemboursementAbonnement). */
  montantDebit?: number;
  rembourseTotalement?: boolean;
  /** Litige : motif donné par la banque du locataire. */
  motif?: string | null;
  /** Litige : date limite pour répondre depuis le tableau de bord Stripe. */
  reponseAvant?: Date | null;
}

/**
 * Prévient d'un remboursement ou d'un litige sur un paiement en ligne DÉJÀ encaissé. La facture reste « payée » avec
 * sa quittance alors que l'argent est reparti (ou va l'être) : sans cela, personne ne le savait.
 *
 * Pour un LOYER, rien n'est modifié — ni la facture, ni l'abonnement. C'est au gestionnaire de décider (annuler la quittance,
 * réclamer le loyer, répondre à la banque) : il reçoit un email et une ligne au journal d'activité. Un abonnement à la plateforme réglé
 * par carte avec renouvellement automatique est traité par traiterRemboursementAbonnement / traiterLitigeAbonnement (retrouvé par son
 * client Stripe). Ce chemin-ci reçoit le reste : un abonnement payé en PAIEMENT UNIQUE (aucun client Stripe, seule la session Checkout le
 * relie à son compte) est traité comme les autres — remboursement total ou litige : accès coupé et paiement marqué ; remboursement partiel :
 * rien n'est coupé — sauf si le compte a payé plus récemment, auquel cas l'accès actuel est conservé. Un même événement rejoué ne prévient
 * qu'une fois ; un remboursement supplémentaire (autre montant remboursé) prévient de nouveau.
 */
export async function signalerRemboursementOuLitige(evenement: EvenementPaiement): Promise<void> {
  const sessionId = await retrouverSessionDuPaiement(evenement.paymentIntent);
  if (!sessionId) return;

  const devise = evenement.devise.toUpperCase();
  const montant = depuisPlusPetiteUnite(evenement.montantBrut, devise);
  const natureTexte = evenement.nature === "REMBOURSEMENT" ? "remboursement" : "litige";
  const cle = `${evenement.nature}:${evenement.referenceStripe}:${evenement.montantBrut}`;

  // Abonnement à la plateforme payé en PAIEMENT UNIQUE (aucun client Stripe : seule la session Checkout le relie à son compte). Hors du
  // try : si Stripe échoue à résilier, l'erreur remonte, le webhook répond en erreur et Stripe rejoue l'événement.
  const [abonnement] = await db.select().from(platformSubscriptions).where(eq(platformSubscriptions.paymentRef, sessionId));
  if (abonnement) {
    const [compte] = abonnement.userId ? await db.select().from(users).where(eq(users.id, abonnement.userId)) : [];
    if (!compte) {
      await signalerASentry(`Abonnement à la plateforme : ${natureTexte} d'un paiement Stripe (à examiner)`, {
        level: "error",
        tags: { source: "abonnement.remboursement_ou_litige", nature: evenement.nature },
        extra: { session: sessionId, reference: evenement.referenceStripe, montant, devise },
      });
      return;
    }
    if (evenement.nature === "REMBOURSEMENT") {
      await appliquerRemboursementAbonnement(
        compte,
        {
          referenceStripe: evenement.referenceStripe,
          montantRembourse: evenement.montantBrut,
          montantDebit: evenement.montantDebit,
          rembourseTotalement: evenement.rembourseTotalement,
          devise: evenement.devise,
        },
        abonnement
      );
    } else {
      await appliquerLitigeAbonnement(
        compte,
        { referenceStripe: evenement.referenceStripe, montantBrut: evenement.montantBrut, devise: evenement.devise, motif: evenement.motif, reponseAvant: evenement.reponseAvant },
        abonnement
      );
    }
    return;
  }

  try {
    const [ligne] = await db
      .select({ invoice: invoices, property: properties })
      .from(invoices)
      .innerJoin(contracts, eq(invoices.contractId, contracts.id))
      .innerJoin(properties, eq(contracts.propertyId, properties.id))
      .where(and(eq(invoices.paymentRef, sessionId), eq(invoices.paymentMethod, "STRIPE")));
    if (!ligne) return;

    const managerId = ligne.property.managerId;
    const action = ACTIONS[evenement.nature];
    const [dejaSignale] = await db
      .select({ id: activityLogs.id })
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.managerId, managerId),
          eq(activityLogs.action, action),
          eq(activityLogs.entityId, ligne.invoice.id),
          like(activityLogs.details, `%[${cle}]%`)
        )
      );
    if (dejaSignale) return;

    const facture = ligne.invoice;
    const periode = `${String(facture.periodMonth).padStart(2, "0")}/${facture.periodYear}`;
    const somme = formaterMontant(montant, devise || facture.currency);
    const date = evenement.reponseAvant?.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

    await logActivity({
      managerId,
      action,
      entityType: "invoice",
      entityId: facture.id,
      entityLabel: `${ligne.property.title} — ${periode}`,
      details:
        evenement.nature === "REMBOURSEMENT"
          ? `Paiement Stripe du loyer ${periode} remboursé à hauteur de ${somme}. La facture reste enregistrée comme payée : à vérifier. [${cle}]`
          : `Litige ouvert sur le paiement Stripe du loyer ${periode} (${somme}${evenement.motif ? `, motif : ${evenement.motif}` : ""}${date ? `, réponse avant le ${date}` : ""}). La facture reste enregistrée comme payée : à vérifier. [${cle}]`,
    });

    const [gestionnaire] = await db.select({ email: users.email }).from(users).where(eq(users.id, managerId));
    if (!gestionnaire?.email) return;

    const intro =
      evenement.nature === "REMBOURSEMENT"
        ? `Un paiement en ligne du loyer <strong>${escapeHtml(periode)}</strong> de <strong>${escapeHtml(ligne.property.title)}</strong> a été <strong>remboursé</strong> à hauteur de <strong>${escapeHtml(somme)}</strong> (depuis votre tableau de bord Stripe).`
        : `Le locataire a <strong>contesté</strong> auprès de sa banque le paiement en ligne du loyer <strong>${escapeHtml(periode)}</strong> de <strong>${escapeHtml(ligne.property.title)}</strong> (<strong>${escapeHtml(somme)}</strong>${evenement.motif ? `, motif : <code>${escapeHtml(evenement.motif)}</code>` : ""}). Stripe a retiré ce montant en attendant l'issue du litige.${date ? ` <strong>Vous avez jusqu'au ${escapeHtml(date)}</strong> pour répondre depuis votre tableau de bord Stripe.` : ""}`;

    await sendEmail(
      gestionnaire.email,
      evenement.nature === "REMBOURSEMENT"
        ? `Paiement en ligne remboursé — ${ligne.property.title}, loyer ${periode}`
        : `Litige sur un paiement en ligne — ${ligne.property.title}, loyer ${periode}`,
      `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: auto;">
        <h2 style="color:#0f172a;">${evenement.nature === "REMBOURSEMENT" ? "Un paiement a été remboursé" : "Un paiement est contesté"}</h2>
        <p>${intro}</p>
        <p>
          <strong>Nous n'avons rien modifié</strong> : la facture reste enregistrée comme payée, avec sa quittance. C'est à
          vous de décider de la suite (annuler la quittance, réclamer de nouveau le loyer, répondre à la banque).
        </p>
        <p style="color:#475569; font-size:13px;">Référence Stripe à retrouver : <code>${escapeHtml(evenement.referenceStripe)}</code></p>
      </div>
      `
    );
  } catch (err) {
    console.error(`[stripe] Échec du signalement d'un ${natureTexte} (${evenement.referenceStripe}):`, err);
  }
}

export interface RemboursementAbonnement {
  /** Le débit Stripe (`ch_…`) : sert à ne traiter qu'une fois le même remboursement, que Stripe rejoue au moindre doute. */
  referenceStripe: string;
  /** Le client Stripe du débit : seul lien fiable vers un compte, qui ne dépend ni de la session Checkout ni de la version de l'API. */
  client: string;
  /** Total remboursé jusqu'ici, en plus petite unité de la devise. */
  montantRembourse: number;
  /** Montant du débit, en plus petite unité de la devise (absent : on ne conclut pas à un remboursement total par le montant). */
  montantDebit?: number;
  /** Stripe dit lui-même que le débit est remboursé en totalité. */
  rembourseTotalement?: boolean;
  devise: string;
}

/**
 * Remboursement d'un paiement d'ABONNEMENT à la plateforme (le compte est retrouvé par son client Stripe).
 *
 * Rembourser un paiement ne résilie pas l'abonnement chez Stripe : il se renouvelle et reprélève la carte à l'échéance suivante.
 * Et l'accès à la plateforme reste ouvert jusqu'à la fin de la période, alors que l'argent est reparti. Avant ce traitement, seul
 * Sentry en était informé (et, faute de lien avec la session Checkout, souvent pas même lui).
 *
 *  - Remboursement TOTAL : l'abonnement Stripe est résilié tout de suite (plus aucun prélèvement), l'accès prend fin et Sentry est
 *    prévenu. La résiliation est faite AVANT de toucher au compte et lève si Stripe échoue : le webhook répond alors en erreur et
 *    Stripe rejoue l'événement, plutôt que de laisser un abonnement vivant derrière un accès coupé.
 *  - Remboursement PARTIEL (un geste commercial) : rien n'est coupé, Sentry est seulement prévenu.
 *
 * Un même remboursement rejoué n'agit qu'une fois (journal d'activité), pour ne pas couper l'accès d'un compte qui se serait
 * réabonné entre-temps. Renvoie `false` quand ce client Stripe n'est celui d'aucun compte (autre produit du même compte Stripe,
 * paiement d'un loyer) : l'appelant suit alors le chemin des loyers.
 */
export async function traiterRemboursementAbonnement(evenement: RemboursementAbonnement): Promise<boolean> {
  const [compte] = await db.select().from(users).where(eq(users.stripeCustomerId, evenement.client));
  if (!compte) return false;
  await appliquerRemboursementAbonnement(compte, evenement);
  return true;
}

type SousAbonnement = typeof platformSubscriptions.$inferSelect;

/**
 * Cœur du traitement d'un remboursement d'abonnement, une fois le compte retrouvé : par son client Stripe (abonnement par carte), ou par la
 * ligne d'historique que la session Checkout désigne (`ligne`, paiement UNIQUE sans client Stripe).
 */
async function appliquerRemboursementAbonnement(compte: typeof users.$inferSelect, evenement: Omit<RemboursementAbonnement, "client">, ligne?: SousAbonnement): Promise<void> {
  const devise = evenement.devise.toUpperCase();
  const montant = depuisPlusPetiteUnite(evenement.montantRembourse, devise);
  const total =
    evenement.rembourseTotalement === true ||
    (typeof evenement.montantDebit === "number" && evenement.montantDebit > 0 && evenement.montantRembourse >= evenement.montantDebit);
  const cle = `ABONNEMENT_REMBOURSE:${evenement.referenceStripe}:${evenement.montantRembourse}`;

  const [dejaTraite] = await db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, compte.id), eq(activityLogs.action, "abonnement.rembourse"), like(activityLogs.details, `%[${cle}]%`)));
  if (dejaTraite) return;

  // Un paiement unique ancien, alors que le compte en a payé un plus récent depuis : l'accès actuel repose sur celui-là, on n'y touche pas.
  const accesConserve = total && ligne !== undefined && (await existePaiementPlusRecent(compte.id, ligne));
  const coupe = total && !accesConserve;

  await signalerASentry(
    coupe
      ? "Abonnement à la plateforme : paiement Stripe remboursé en totalité, abonnement résilié et accès coupé"
      : accesConserve
        ? "Abonnement à la plateforme : ancien paiement remboursé en totalité, accès conservé (un paiement plus récent existe)"
        : "Abonnement à la plateforme : paiement Stripe remboursé en partie (rien n'a été coupé)",
    {
      level: total ? "warning" : "error",
      tags: { source: "abonnement.remboursement_ou_litige", nature: "REMBOURSEMENT", total: String(total) },
      extra: { reference: evenement.referenceStripe, montant, devise, compte: compte.id },
    }
  );

  if (coupe) await couperAbonnement(compte, devise, montant, "REFUNDED", ligne);
  else if (accesConserve && ligne) await db.update(platformSubscriptions).set({ status: "REFUNDED" }).where(eq(platformSubscriptions.id, ligne.id));

  await logActivity({
    managerId: compte.id,
    action: "abonnement.rembourse",
    entityType: "subscription",
    entityId: compte.id,
    entityLabel: "Abonnement à la plateforme",
    details: coupe
      ? `Paiement d'abonnement remboursé en totalité (${formaterMontant(montant, devise)}) : abonnement résilié et accès arrêté. [${cle}]`
      : accesConserve
        ? `Ancien paiement d'abonnement remboursé en totalité (${formaterMontant(montant, devise)}) : accès inchangé, un paiement plus récent existe. [${cle}]`
        : `Paiement d'abonnement remboursé en partie (${formaterMontant(montant, devise)}) : abonnement et accès inchangés. [${cle}]`,
  });

  // Le gestionnaire est prévenu dans sa langue. Au mieux : le compte est déjà traité, un e-mail qui ne part pas ne doit pas faire rejouer
  // l'événement (il resterait sans effet, le journal ci-dessus ayant déjà noté le remboursement).
  try {
    const { subject, html } = abonnementRembourseEmail({
      montant: formaterMontant(montant, devise || "EUR", langueOuDefaut(compte.language)),
      total: coupe,
      frontendUrl: env.frontendUrl,
      langue: langueOuDefaut(compte.language),
    });
    await sendEmail(compte.email, subject, html);
  } catch (err) {
    console.error(`[stripe] E-mail de remboursement d'abonnement non envoyé (${evenement.referenceStripe}) :`, err);
  }
}

/** Le compte a-t-il réglé un paiement d'abonnement PLUS RÉCENT que celui-ci ? (l'accès repose alors sur lui, pas sur le paiement visé) */
async function existePaiementPlusRecent(userId: string, ligne: SousAbonnement): Promise<boolean> {
  const reglees = await db
    .select({ id: platformSubscriptions.id, createdAt: platformSubscriptions.createdAt })
    .from(platformSubscriptions)
    .where(and(eq(platformSubscriptions.userId, userId), eq(platformSubscriptions.status, "PAID")));
  return reglees.some((l) => l.id !== ligne.id && l.createdAt.getTime() > ligne.createdAt.getTime());
}

/**
 * Coupe l'abonnement d'un compte dont un paiement vient d'être rendu au client (remboursement total) ou retiré par sa banque (litige) :
 * résiliation IMMÉDIATE chez Stripe (plus aucun prélèvement), accès arrêté, et le paiement concerné sort de l'historique « réglé ».
 *
 * La résiliation passe AVANT de toucher au compte et lève si Stripe échoue : l'événement est alors rejoué, plutôt que de laisser un
 * abonnement vivant derrière un accès coupé.
 *
 * Le paiement n'est plus un paiement réglé : il sort du total encaissé du compte (écran d'administration) et ne sert plus de base au
 * calcul d'une période ou d'un crédit lors d'une réinscription. On retrouve la ligne par son montant et sa devise (la plus récente
 * d'abord) : le débit Stripe ne porte pas notre référence.
 */
async function couperAbonnement(compte: typeof users.$inferSelect, devise: string, montant: number, statutDuPaiement: "REFUNDED" | "DISPUTED", ligne?: SousAbonnement): Promise<void> {
  if (compte.stripeSubscriptionId) await cancelStripeSubscriptionNow(compte.stripeSubscriptionId);
  const maintenant = new Date();
  await db
    .update(users)
    .set({
      subscriptionStatus: "EXPIRED",
      // Jamais repoussée : une fin déjà passée reste celle d'origine.
      subscriptionEndsAt: compte.subscriptionEndsAt && compte.subscriptionEndsAt < maintenant ? compte.subscriptionEndsAt : maintenant,
      stripeSubscriptionId: null,
    })
    .where(eq(users.id, compte.id));

  // Paiement unique : la session Checkout désigne la ligne exacte, pas besoin de la deviner par son montant.
  if (ligne) {
    await db.update(platformSubscriptions).set({ status: statutDuPaiement }).where(eq(platformSubscriptions.id, ligne.id));
    return;
  }

  const lignesReglees = await db
    .select()
    .from(platformSubscriptions)
    .where(and(eq(platformSubscriptions.userId, compte.id), eq(platformSubscriptions.status, "PAID")));
  const concernee = lignesReglees
    .filter((l) => l.currency.toUpperCase() === (devise || l.currency.toUpperCase()) && Math.abs(l.amount - montant) < 0.01)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (concernee) await db.update(platformSubscriptions).set({ status: statutDuPaiement }).where(eq(platformSubscriptions.id, concernee.id));
}

/**
 * Client Stripe d'un débit (`ch_…`), ou `null` s'il n'en a pas. Un litige n'annonce que le débit contesté : c'est par son client qu'on
 * retrouve le compte d'abonnement, sans passer par la session Checkout. Lève quand Stripe est injoignable ou refuse : le webhook répond
 * alors en erreur et Stripe rejoue l'événement.
 */
export async function retrouverClientDuDebit(debit: string): Promise<string | null> {
  const reponse = await fetchAvecDelai(`https://api.stripe.com/v1/charges/${encodeURIComponent(debit)}`, {
    headers: { Authorization: `Bearer ${env.payments.stripeSecretKey}` },
  });
  if (!reponse.ok) throw new ApiError(502, `Stripe a refusé de retrouver le débit ${debit} (HTTP ${reponse.status}).`, "STRIPE_CHARGE_LOOKUP_FAILED", { debit, status: reponse.status });
  const corps = (await reponse.json()) as { customer?: string | null };
  return typeof corps.customer === "string" && corps.customer ? corps.customer : null;
}

export interface LitigeAbonnement {
  /** La contestation (`dp_…`) : sert à ne traiter qu'une fois le même litige, que Stripe rejoue au moindre doute. */
  referenceStripe: string;
  /** Le débit contesté (`ch_…`). */
  debit: string;
  /** Montant contesté, en plus petite unité de la devise. */
  montantBrut: number;
  devise: string;
  motif?: string | null;
  /** Date limite pour répondre depuis le tableau de bord Stripe. */
  reponseAvant?: Date | null;
}

/**
 * Litige (contestation auprès de sa banque) sur un paiement d'ABONNEMENT à la plateforme : Stripe retire le montant en attendant
 * l'issue. Le compte est retrouvé par le client du débit contesté.
 *
 * Même traitement qu'un remboursement total : l'abonnement Stripe est résilié tout de suite (un prélèvement de plus serait un litige
 * de plus, et Stripe en surveille le taux), l'accès est arrêté et le paiement sort de l'historique « réglé » (il passe à « contesté »).
 * Sentry est prévenu avec la date limite de réponse : pour l'abonnement à la plateforme, personne d'autre n'est là pour répondre à la
 * banque depuis le tableau de bord Stripe. Si le litige est gagné, l'accès se rétablit depuis l'administration.
 *
 * Un même litige rejoué n'agit qu'une fois. Renvoie `false` quand ce débit n'est celui d'aucun compte (paiement d'un loyer) :
 * l'appelant suit alors le chemin des loyers.
 */
export async function traiterLitigeAbonnement(litige: LitigeAbonnement): Promise<boolean> {
  const client = await retrouverClientDuDebit(litige.debit);
  if (!client) return false;
  const [compte] = await db.select().from(users).where(eq(users.stripeCustomerId, client));
  if (!compte) return false;
  await appliquerLitigeAbonnement(compte, litige);
  return true;
}

/** Cœur du traitement d'un litige d'abonnement, une fois le compte retrouvé (par client Stripe, ou par la ligne du paiement unique). */
async function appliquerLitigeAbonnement(compte: typeof users.$inferSelect, litige: Omit<LitigeAbonnement, "debit"> & { debit?: string }, ligne?: SousAbonnement): Promise<void> {
  const devise = litige.devise.toUpperCase();
  const montant = depuisPlusPetiteUnite(litige.montantBrut, devise);
  const cle = `ABONNEMENT_LITIGE:${litige.referenceStripe}:${litige.montantBrut}`;

  const [dejaTraite] = await db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(and(eq(activityLogs.managerId, compte.id), eq(activityLogs.action, "abonnement.litige"), like(activityLogs.details, `%[${cle}]%`)));
  if (dejaTraite) return;

  const accesConserve = ligne !== undefined && (await existePaiementPlusRecent(compte.id, ligne));

  await signalerASentry(
    accesConserve
      ? "Abonnement à la plateforme : ancien paiement Stripe contesté (litige), accès conservé (un paiement plus récent existe) : à répondre depuis Stripe"
      : "Abonnement à la plateforme : paiement Stripe contesté (litige), abonnement résilié et accès coupé : à répondre depuis Stripe",
    {
      level: "error",
      tags: { source: "abonnement.remboursement_ou_litige", nature: "LITIGE" },
      extra: {
        reference: litige.referenceStripe,
        debit: litige.debit ?? null,
        montant,
        devise,
        motif: litige.motif ?? null,
        reponseAvant: litige.reponseAvant ? litige.reponseAvant.toISOString() : null,
        compte: compte.id,
      },
    }
  );

  if (accesConserve && ligne) await db.update(platformSubscriptions).set({ status: "DISPUTED" }).where(eq(platformSubscriptions.id, ligne.id));
  else await couperAbonnement(compte, devise, montant, "DISPUTED", ligne);

  const date = litige.reponseAvant?.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const consequence = accesConserve ? "accès inchangé, un paiement plus récent existe" : "abonnement résilié et accès arrêté";
  await logActivity({
    managerId: compte.id,
    action: "abonnement.litige",
    entityType: "subscription",
    entityId: compte.id,
    entityLabel: "Abonnement à la plateforme",
    details: `Paiement d'abonnement contesté auprès de la banque (${formaterMontant(montant, devise)}${litige.motif ? `, motif : ${litige.motif}` : ""}${date ? `, réponse avant le ${date}` : ""}) : ${consequence}. [${cle}]`,
  });
  // Le gestionnaire qui a contesté le prélèvement doit savoir pourquoi son accès est suspendu et comment le rétablir. Pas d'e-mail quand
  // l'accès est conservé (rien n'a changé pour lui). Au mieux : le compte est déjà traité, un e-mail qui ne part pas ne doit pas faire
  // rejouer l'événement. La date limite de réponse à Stripe, elle, va à Sentry (alerte par e-mail à l'exploitant) : pas au gestionnaire.
  if (accesConserve) return;
  try {
    const langue = langueOuDefaut(compte.language);
    const { subject, html } = abonnementLitigeEmail({ montant: formaterMontant(montant, devise || "EUR", langue), frontendUrl: env.frontendUrl, langue });
    await sendEmail(compte.email, subject, html);
  } catch (err) {
    console.error(`[stripe] E-mail de litige d'abonnement non envoyé (${litige.referenceStripe}) :`, err);
  }
}
