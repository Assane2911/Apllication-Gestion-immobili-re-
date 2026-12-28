import type { Langue } from "../utils/langue";

/**
 * Textes des e-mails du lot 2B : statut d'un signalement, nouveau message de l'agence, révision de loyer (au locataire),
 * avis d'impayé au garant (dans la langue du locataire qu'il garantit), reversement (au propriétaire), fin de contrat,
 * échéance d'assurance et récompense de parrainage (au gestionnaire). La mise en page est dans email.service.ts.
 *
 * Les fonctions reçoivent des valeurs DÉJÀ prêtes pour le HTML (noms échappés, dates et montants mis en forme dans la
 * langue du destinataire), sauf les sujets, en texte brut. Le français est le texte d'origine, repris tel quel.
 *
 * Ton : « vous », « usted », « você » pour l'agence qui écrit à un locataire, à un propriétaire ou à un garant ; « tu »
 * en espagnol pour les messages de l'application au gestionnaire (comme les e-mails de compte).
 */
export interface TextesSuite {
  guillemets: [ouvrant: string, fermant: string];
  signalement: {
    statuts: Record<"OPEN" | "IN_PROGRESS" | "RESOLVED" | "REJECTED", string>;
    sujet: (emoji: string, titre: string) => string;
    titre: (emoji: string) => string;
    bonjour: (nom: string) => string;
    intro: (titre: string, bien: string) => string;
    intervention: (date: string) => string;
    note: string;
    bouton: string;
  };
  message: {
    sujet: (bien: string) => string;
    titre: string;
    bonjour: (nom: string) => string;
    intro: (bien: string) => string;
    bouton: string;
  };
  /** Nouveau message de l'agence à un propriétaire (sans logement : la discussion est celle de l'ensemble de son patrimoine). */
  messageProprietaire: {
    sujet: string;
    titre: string;
    bonjour: (nom: string) => string;
    intro: string;
    bouton: string;
  };
  /** Demande de visite ou d'information reçue par la vitrine, au gestionnaire de l'annonce. */
  demandeVitrine: {
    sujet: (type: "VISIT" | "INFO", annonce: string) => string;
    titre: Record<"VISIT" | "INFO", string>;
    intro: (annonce: string) => string;
    nom: string;
    telephone: string;
    email: string;
    dateSouhaitee: string;
    avecMessage: string;
    conseil: string;
    bouton: string;
  };
  /** Annonce d'une maintenance planifiée aux gestionnaires (dates déjà mises en forme, en UTC). */
  maintenance: {
    sujet: (debut: string) => string;
    titre: string;
    intro: (debut: string, fin: string) => string;
    pendant: string;
    conseil: string;
    messageEquipe: string;
  };
  revision: {
    sujet: (date: string) => string;
    bandeau: string;
    bonjour: (nom: string) => string;
    intro: (bien: string, date: string) => string;
    loyerActuel: string;
    nouveauLoyer: string;
    base: string;
    suite: string;
    /** Mots du motif (« +3 % », « IRL : 142,06 → 145,47 »). */
    motif: { indice: string; separateurDecimal: "," | "."; pourcent: string; deuxPoints: string };
  };
  reversement: {
    sujet: (periode: string) => string;
    bandeau: string;
    bonjour: (nom: string) => string;
    intro: (date: string, moyen: string, periode: string) => string;
    reference: (reference: string) => string;
    detail: string;
    moyens: Record<"BANK_TRANSFER" | "CASH" | "CHEQUE" | "MOBILE_MONEY" | "OTHER", string>;
  };
  garant: {
    sujet: (locataire: string, periode: string) => string;
    bonjour: (nom: string) => string;
    corps: (locataire: string, bien: string, periode: string, montant: string) => string;
    plafond: (montant: string) => string;
    contact: (agence: string) => string;
  };
  finDeContrat: {
    sujet: (bien: string, jours: number) => string;
    titre: string;
    intro: (locataire: string, bien: string, date: string, jours: number) => string;
    conseil: string;
  };
  assurance: {
    sujet: (bien: string, jours: number) => string;
    titre: string;
    intro: (police: string, assureur: string, bien: string, date: string, jours: number) => string;
    conseil: string;
  };
  /** Résumé adressé au gestionnaire : un seul e-mail pour tous les documents qui arrivent à échéance. */
  documents: {
    sujet: (nombre: number) => string;
    titre: string;
    intro: (nombre: number, jours: number) => string;
    /** « aujourd'hui », « demain », « dans 12 jours » */
    delai: (jours: number) => string;
    /** Une ligne de la liste : titre du document, bien ou locataire concerné, date et délai (déjà échappés). */
    ligne: (titre: string, rattachement: string, date: string, delai: string) => string;
    conseil: string;
  };
  parrainage: {
    sujet: (jours: number) => string;
    titre: string;
    intro: (jours: number) => string;
    nouvelleEcheance: string;
    suite: string;
    bouton: string;
  };  /**
   * Remboursement d'un paiement d'abonnement, au gestionnaire : « total » (abonnement résilié, accès arrêté) ou « partiel » (rien
   * n'est coupé). `montant` est déjà mis en forme dans sa langue.
   */
  abonnementRembourse: {
    total: { sujet: string; titre: string; intro: (montant: string) => string; suite: string };
    partiel: { sujet: string; titre: string; intro: (montant: string) => string; suite: string };
    bouton: string;
  };
  /**
   * Litige sur un paiement d'abonnement, au gestionnaire qui l'a contesté auprès de sa banque : accès suspendu, et comment le rétablir.
   * `montant` est déjà mis en forme dans sa langue.
   */
  abonnementLitige: { sujet: string; titre: string; intro: (montant: string) => string; suite: string; bouton: string };
  /**
   * Fin de l'essai gratuit ou de l'abonnement, au gestionnaire : prévenu quelques jours avant (« bientôt »), puis le jour où l'accès
   * s'arrête (« terminé »). `date` est déjà mise en forme dans sa langue, `delai` est « demain » / « dans 3 jours ».
   */
  finAcces: Record<
    "essaiBientot" | "essaiTermine" | "abonnementBientot" | "abonnementTermine",
    { sujet: (jours: number) => string; titre: string; intro: (date: string, delai: string) => string; suite: string; bouton: string }
  >;
}

const fr: TextesSuite = {
  guillemets: ["« ", " »"],
  signalement: {
    statuts: { OPEN: "Ouvert", IN_PROGRESS: "En cours de traitement", RESOLVED: "Résolu", REJECTED: "Rejeté" },
    sujet: (emoji, titre) => `${emoji} Mise à jour de votre signalement — ${titre}`,
    titre: (emoji) => `${emoji} Mise à jour de votre incident signalé`,
    bonjour: (nom) => `Bonjour ${nom},`,
    intro: (titre, bien) =>
      `Le statut de votre signalement <strong>« ${titre} »</strong> concernant le logement <strong>${bien}</strong> a été mis à jour :`,
    intervention: (date) =>
      `<strong>📅 Intervention prévue le ${date}</strong><br/>Merci de vous assurer d'être présent ou de prévoir un accès au logement.`,
    note: "Message de votre agence :",
    bouton: "Voir mes signalements →",
  },
  messageProprietaire: {
    sujet: "💬 Nouveau message de votre agence",
    titre: "💬 Nouveau message de votre agence",
    bonjour: (nom) => `Bonjour ${nom},`,
    intro: "Votre agence vous a écrit :",
    bouton: "Ouvrir la discussion →",
  },
  message: {
    sujet: (bien) => `💬 Nouveau message de votre agence — ${bien}`,
    titre: "💬 Nouveau message de votre agence",
    bonjour: (nom) => `Bonjour ${nom},`,
    intro: (bien) => `Vous avez reçu un nouveau message concernant le logement <strong>${bien}</strong> :`,
    bouton: "Répondre au message →",
  },
  demandeVitrine: {
    sujet: (type, annonce) => `${type === "INFO" ? "Demande d'information" : "Demande de visite"} — ${annonce}`,
    titre: { VISIT: "Nouvelle demande de visite", INFO: "Nouvelle demande d'information" },
    intro: (annonce) => `Une personne s'intéresse à votre annonce <strong>${annonce}</strong> et attend votre réponse.`,
    nom: "Nom",
    telephone: "Téléphone",
    email: "E-mail",
    dateSouhaitee: "Date souhaitée",
    avecMessage: "Un message accompagne cette demande : vous le lirez dans l'application.",
    conseil: "Vous pouvez lui répondre directement par téléphone ou par e-mail.",
    bouton: "Voir la demande →",
  },
  maintenance: {
    sujet: (debut) => `🛠️ Maintenance prévue le ${debut}`,
    titre: "🛠️ Maintenance planifiée",
    intro: (debut, fin) => `Une maintenance de la plateforme est prévue du <strong>${debut}</strong> au <strong>${fin}</strong>.`,
    pendant:
      "Pendant ce temps, l'application sera indisponible pour vous, vos locataires et vos propriétaires : ils verront un écran d'attente, et l'application reviendra d'elle-même à la fin.",
    conseil: "Vos données ne sont pas touchées. Pensez à enregistrer vos saisies en cours avant l'heure de début.",
    messageEquipe: "Message de l'équipe :",
  },
  revision: {
    sujet: (date) => `Révision de votre loyer à compter du ${date}`,
    bandeau: "Révision du loyer",
    bonjour: (nom) => `Bonjour <strong>${nom}</strong>,`,
    intro: (bien, date) => `Votre loyer pour le bien <strong>${bien}</strong> est révisé à compter du <strong>${date}</strong>.`,
    loyerActuel: "Loyer actuel :",
    nouveauLoyer: "Nouveau loyer mensuel",
    base: "Base de calcul :",
    suite:
      "Les avis d'échéance émis à partir de cette date porteront ce nouveau montant. Pour toute question, répondez à votre gestionnaire.",
    motif: { indice: "indice", separateurDecimal: ",", pourcent: " %", deuxPoints: " : " },
  },
  reversement: {
    sujet: (periode) => `Reversement de vos loyers — ${periode}`,
    bandeau: "Reversement effectué",
    bonjour: (nom) => `Bonjour <strong>${nom}</strong>,`,
    intro: (date, moyen, periode) =>
      `Votre agence vous a versé le ${date} (${moyen}) la somme suivante, au titre de la gestion de <strong>${periode}</strong> :`,
    reference: (reference) => `Référence : ${reference}`,
    detail:
      "Le détail (loyers encaissés, charges, commission) figure dans votre compte-rendu de gestion, disponible dans votre espace propriétaire.",
    moyens: { BANK_TRANSFER: "virement", CASH: "espèces", CHEQUE: "chèque", MOBILE_MONEY: "mobile money", OTHER: "autre moyen" },
  },
  garant: {
    sujet: (locataire, periode) => `Information : loyer impayé de ${locataire} — ${periode}`,
    bonjour: (nom) => `Bonjour <strong>${nom}</strong>,`,
    corps: (locataire, bien, periode, montant) =>
      `Vous êtes garant du bail de <strong>${locataire}</strong> pour le logement <strong>${bien}</strong>. Nous vous informons que le loyer de <strong>${periode}</strong> reste impayé malgré nos relances, pour un montant de <strong>${montant}</strong>.`,
    plafond: (montant) => `Pour mémoire, le montant maximal que vous avez garanti est de <strong>${montant}</strong>.`,
    contact: (agence) => `Pour toute question, vous pouvez contacter ${agence}.`,
  },
  finDeContrat: {
    sujet: (bien, jours) => `Rappel : fin de contrat dans ${jours} jours — ${bien}`,
    titre: "Rappel de fin de contrat de location",
    intro: (locataire, bien, date, jours) =>
      `Le contrat de location de <strong>${locataire}</strong> pour le bien <strong>${bien}</strong> arrive à échéance le <strong>${date}</strong> (dans ${jours} jours).`,
    conseil:
      "Pensez à contacter le locataire pour discuter d'un renouvellement, d'un état des lieux de sortie ou de la libération du bien.",
  },
  assurance: {
    sujet: (bien, jours) => `Rappel : police d'assurance à renouveler dans ${jours} jours — ${bien}`,
    titre: "Rappel d'échéance d'assurance",
    intro: (police, assureur, bien, date, jours) =>
      `La police d'assurance <strong>${police}</strong> souscrite auprès de <strong>${assureur}</strong> pour le bien <strong>${bien}</strong> arrive à échéance le <strong>${date}</strong> (dans ${jours} jours).`,
    conseil: "Pensez à contacter votre assureur pour renouveler le contrat ou en souscrire un nouveau avant cette date.",
  },
  documents: {
    sujet: (n) => (n === 1 ? "Rappel : un document arrive à échéance" : `Rappel : ${n} documents arrivent à échéance`),
    titre: "Documents à renouveler",
    intro: (n, jours) =>
      n === 1
        ? `Un document rangé dans votre espace arrive à échéance dans les ${jours} prochains jours :`
        : `<strong>${n} documents</strong> rangés dans votre espace arrivent à échéance dans les ${jours} prochains jours :`,
    delai: (j) => (j <= 0 ? "aujourd'hui" : j === 1 ? "demain" : `dans ${j} jours`),
    ligne: (titre, rattachement, date, delai) => `<strong>${titre}</strong> — ${rattachement} — échéance le ${date} (${delai})`,
    conseil: "Demandez le document à jour, déposez-le dans « Documents » et indiquez sa nouvelle date d'expiration : le suivi repart alors de zéro.",
  },
  parrainage: {
    sujet: (jours) => `🎁 +${jours} jours offerts — votre filleul a rejoint ImmoPlatform Pro`,
    titre: "🎁 Merci pour votre parrainage !",
    intro: (jours) =>
      `La personne que vous avez parrainée vient de confirmer son compte. En remerciement, <strong>${jours} jours</strong> ont été ajoutés à votre accès.`,
    nouvelleEcheance: "Nouvelle échéance",
    suite: "Continuez à partager votre code de parrainage pour prolonger votre accès à chaque nouveau filleul confirmé.",
    bouton: "Voir mon programme de parrainage →",
  },
  abonnementRembourse: {
    total: {
      sujet: "Votre paiement d'abonnement a été remboursé : abonnement arrêté",
      titre: "Votre abonnement est arrêté",
      intro: (montant) => `Votre paiement d'abonnement à ImmoPlatform Pro a été <strong>remboursé en totalité</strong> (<strong>${montant}</strong>). Votre abonnement par carte est résilié : <strong>plus aucun prélèvement</strong> n'aura lieu.`,
      suite: "L'accès à la gestion est suspendu. Rien n'est perdu : vos biens, locataires et documents sont conservés. Choisissez une formule quand vous le souhaitez et vous retrouvez tout immédiatement.",
    },
    partiel: {
      sujet: "Un remboursement partiel de votre abonnement a été effectué",
      titre: "Remboursement partiel de votre abonnement",
      intro: (montant) => `Un remboursement de <strong>${montant}</strong> a été effectué sur votre paiement d'abonnement à ImmoPlatform Pro.`,
      suite: "Votre abonnement et votre accès sont inchangés. Si ce remboursement ne correspond pas à ce que vous attendiez, répondez à cet e-mail.",
    },
    bouton: "Voir mon abonnement →",
  },
  abonnementLitige: {
    sujet: "Votre paiement d'abonnement est contesté : accès suspendu",
    titre: "Votre accès est suspendu",
    intro: (montant) => `Le paiement de votre abonnement à ImmoPlatform Pro (<strong>${montant}</strong>) a été <strong>contesté auprès de votre banque</strong>. Aucun nouveau prélèvement n'aura lieu.`,
    suite: "Par précaution, l'accès à la gestion est suspendu. Rien n'est perdu : vos biens, locataires et documents sont conservés. Si cette contestation est une erreur, retirez-la auprès de votre banque ou répondez à cet e-mail : nous rétablirons votre accès. Vous pouvez aussi choisir une formule pour reprendre tout de suite.",
    bouton: "Voir mon abonnement →",
  },
  finAcces: {
    essaiBientot: {
      sujet: (j) => `Votre essai gratuit se termine ${j <= 1 ? "demain" : `dans ${j} jours`}`,
      titre: "Votre essai gratuit touche à sa fin",
      intro: (date, delai) => `Votre période d'essai d'ImmoPlatform Pro se termine le <strong>${date}</strong> (${delai}). Jusqu'à cette date, tout reste accessible.`,
      suite: "Pour continuer sans interruption à gérer vos biens, vos quittances et vos relances, choisissez une formule : toutes vos données sont conservées telles quelles.",
      bouton: "Choisir une formule →",
    },
    essaiTermine: {
      sujet: () => "Votre essai gratuit est terminé",
      titre: "Votre essai gratuit est terminé",
      intro: (date) => `Votre période d'essai s'est terminée le <strong>${date}</strong> : l'accès à la gestion est suspendu.`,
      suite: "Rien n'est perdu : vos biens, locataires et documents sont conservés. Choisissez une formule et vous retrouvez tout immédiatement.",
      bouton: "Choisir une formule →",
    },
    abonnementBientot: {
      sujet: (j) => `Votre abonnement se termine ${j <= 1 ? "demain" : `dans ${j} jours`}`,
      titre: "Votre abonnement arrive à échéance",
      intro: (date, delai) => `Votre abonnement ImmoPlatform Pro se termine le <strong>${date}</strong> (${delai}).`,
      suite: "Renouvelez-le avant cette date pour ne pas interrompre votre accès à la gestion de vos biens.",
      bouton: "Renouveler mon abonnement →",
    },
    abonnementTermine: {
      sujet: () => "Votre abonnement est arrivé à échéance",
      titre: "Votre abonnement est arrivé à échéance",
      intro: (date) => `Votre abonnement s'est terminé le <strong>${date}</strong> : l'accès à la gestion est suspendu.`,
      suite: "Vos biens, locataires et documents sont conservés. Renouvelez votre abonnement et vous retrouvez tout immédiatement.",
      bouton: "Renouveler mon abonnement →",
    },
  },
};

const en: TextesSuite = {
  guillemets: ["“", "”"],
  signalement: {
    statuts: { OPEN: "Open", IN_PROGRESS: "In progress", RESOLVED: "Resolved", REJECTED: "Rejected" },
    sujet: (emoji, titre) => `${emoji} Update on your report — ${titre}`,
    titre: (emoji) => `${emoji} Update on the incident you reported`,
    bonjour: (nom) => `Hello ${nom},`,
    intro: (titre, bien) => `The status of your report <strong>“${titre}”</strong> for the property <strong>${bien}</strong> has been updated:`,
    intervention: (date) =>
      `<strong>📅 Intervention scheduled on ${date}</strong><br/>Please make sure you are present or arrange access to the property.`,
    note: "Message from your agency:",
    bouton: "View my reports →",
  },
  messageProprietaire: {
    sujet: "💬 New message from your agency",
    titre: "💬 New message from your agency",
    bonjour: (nom) => `Hello ${nom},`,
    intro: "Your agency has written to you:",
    bouton: "Open the conversation →",
  },
  message: {
    sujet: (bien) => `💬 New message from your agency — ${bien}`,
    titre: "💬 New message from your agency",
    bonjour: (nom) => `Hello ${nom},`,
    intro: (bien) => `You have received a new message about the property <strong>${bien}</strong>:`,
    bouton: "Reply to the message →",
  },
  demandeVitrine: {
    sujet: (type, annonce) => `${type === "INFO" ? "Information request" : "Viewing request"} — ${annonce}`,
    titre: { VISIT: "New viewing request", INFO: "New information request" },
    intro: (annonce) => `Someone is interested in your listing <strong>${annonce}</strong> and is waiting for your reply.`,
    nom: "Name",
    telephone: "Phone",
    email: "Email",
    dateSouhaitee: "Preferred date",
    avecMessage: "A message came with this request: you can read it in the application.",
    conseil: "You can reply directly by phone or by email.",
    bouton: "View the request →",
  },
  maintenance: {
    sujet: (debut) => `🛠️ Scheduled maintenance on ${debut}`,
    titre: "🛠️ Scheduled maintenance",
    intro: (debut, fin) => `A platform maintenance is scheduled from <strong>${debut}</strong> to <strong>${fin}</strong>.`,
    pendant:
      "During this time the application will be unavailable to you, your tenants and your owners: they will see a waiting screen, and the application will come back on its own once it is over.",
    conseil: "Your data is not affected. Please save any work in progress before the start time.",
    messageEquipe: "Message from the team:",
  },
  revision: {
    sujet: (date) => `Your rent is being revised as of ${date}`,
    bandeau: "Rent Revision",
    bonjour: (nom) => `Hello <strong>${nom}</strong>,`,
    intro: (bien, date) => `Your rent for the property <strong>${bien}</strong> is being revised as of <strong>${date}</strong>.`,
    loyerActuel: "Current rent:",
    nouveauLoyer: "New monthly rent",
    base: "Basis of calculation:",
    suite:
      "Rent notices issued from that date will show the new amount. If you have any questions, please reply to your manager.",
    motif: { indice: "index", separateurDecimal: ".", pourcent: "%", deuxPoints: ": " },
  },
  reversement: {
    sujet: (periode) => `Payment of your rents — ${periode}`,
    bandeau: "Payment made",
    bonjour: (nom) => `Hello <strong>${nom}</strong>,`,
    intro: (date, moyen, periode) =>
      `Your agency paid you on ${date} (${moyen}) the following amount, for the management of <strong>${periode}</strong>:`,
    reference: (reference) => `Reference: ${reference}`,
    detail:
      "The details (rent collected, charges, commission) are in your management report, available in your owner portal.",
    moyens: { BANK_TRANSFER: "bank transfer", CASH: "cash", CHEQUE: "cheque", MOBILE_MONEY: "mobile money", OTHER: "other method" },
  },
  garant: {
    sujet: (locataire, periode) => `Notice: unpaid rent of ${locataire} — ${periode}`,
    bonjour: (nom) => `Hello <strong>${nom}</strong>,`,
    corps: (locataire, bien, periode, montant) =>
      `You are the guarantor of the lease of <strong>${locataire}</strong> for the property <strong>${bien}</strong>. We inform you that the rent for <strong>${periode}</strong> remains unpaid despite our reminders, in the amount of <strong>${montant}</strong>.`,
    plafond: (montant) => `As a reminder, the maximum amount you have guaranteed is <strong>${montant}</strong>.`,
    contact: (agence) => `If you have any questions, you can contact ${agence}.`,
  },
  finDeContrat: {
    sujet: (bien, jours) => `Reminder: contract ends in ${jours} days — ${bien}`,
    titre: "Rental contract end reminder",
    intro: (locataire, bien, date, jours) =>
      `The rental contract of <strong>${locataire}</strong> for the property <strong>${bien}</strong> ends on <strong>${date}</strong> (in ${jours} days).`,
    conseil: "Remember to contact the tenant to discuss a renewal, an exit inspection or vacating the property.",
  },
  assurance: {
    sujet: (bien, jours) => `Reminder: insurance policy to renew in ${jours} days — ${bien}`,
    titre: "Insurance expiry reminder",
    intro: (police, assureur, bien, date, jours) =>
      `The insurance policy <strong>${police}</strong> taken out with <strong>${assureur}</strong> for the property <strong>${bien}</strong> expires on <strong>${date}</strong> (in ${jours} days).`,
    conseil: "Remember to contact your insurer to renew the contract or take out a new one before that date.",
  },
  documents: {
    sujet: (n) => (n === 1 ? "Reminder: a document is about to expire" : `Reminder: ${n} documents are about to expire`),
    titre: "Documents to renew",
    intro: (n, jours) =>
      n === 1
        ? `A document stored in your workspace expires within the next ${jours} days:`
        : `<strong>${n} documents</strong> stored in your workspace expire within the next ${jours} days:`,
    delai: (j) => (j <= 0 ? "today" : j === 1 ? "tomorrow" : `in ${j} days`),
    ligne: (titre, rattachement, date, delai) => `<strong>${titre}</strong> — ${rattachement} — expires on ${date} (${delai})`,
    conseil: "Ask for the up-to-date document, upload it under “Documents” and enter its new expiry date: tracking then starts afresh.",
  },
  parrainage: {
    sujet: (jours) => `🎁 +${jours} free days — your referral has joined ImmoPlatform Pro`,
    titre: "🎁 Thank you for your referral!",
    intro: (jours) =>
      `The person you referred has just confirmed their account. As a thank-you, <strong>${jours} days</strong> have been added to your access.`,
    nouvelleEcheance: "New expiry date",
    suite: "Keep sharing your referral code to extend your access with every new confirmed referral.",
    bouton: "View my referral program →",
  },
  abonnementRembourse: {
    total: {
      sujet: "Your subscription payment was refunded: subscription stopped",
      titre: "Your subscription is stopped",
      intro: (montant) => `Your ImmoPlatform Pro subscription payment was <strong>fully refunded</strong> (<strong>${montant}</strong>). Your card subscription is cancelled: <strong>no further charge</strong> will be made.`,
      suite: "Access to management is suspended. Nothing is lost: your properties, tenants and documents are kept. Choose a plan whenever you like and everything is back right away.",
    },
    partiel: {
      sujet: "A partial refund of your subscription was made",
      titre: "Partial refund of your subscription",
      intro: (montant) => `A refund of <strong>${montant}</strong> was made on your ImmoPlatform Pro subscription payment.`,
      suite: "Your subscription and access are unchanged. If this refund is not what you expected, reply to this email.",
    },
    bouton: "View my subscription →",
  },
  abonnementLitige: {
    sujet: "Your subscription payment is disputed: access suspended",
    titre: "Your access is suspended",
    intro: (montant) => `Your ImmoPlatform Pro subscription payment (<strong>${montant}</strong>) was <strong>disputed with your bank</strong>. No further charge will be made.`,
    suite: "As a precaution, access to management is suspended. Nothing is lost: your properties, tenants and documents are kept. If this dispute is a mistake, withdraw it with your bank or reply to this email and we will restore your access. You can also choose a plan to resume right away.",
    bouton: "View my subscription →",
  },
  finAcces: {
    essaiBientot: {
      sujet: (j) => `Your free trial ends ${j <= 1 ? "tomorrow" : `in ${j} days`}`,
      titre: "Your free trial is about to end",
      intro: (date, delai) => `Your ImmoPlatform Pro trial ends on <strong>${date}</strong> (${delai}). Until then, everything stays available.`,
      suite: "To keep managing your properties, receipts and reminders without interruption, choose a plan: all your data is kept exactly as it is.",
      bouton: "Choose a plan →",
    },
    essaiTermine: {
      sujet: () => "Your free trial has ended",
      titre: "Your free trial has ended",
      intro: (date) => `Your trial ended on <strong>${date}</strong>: access to management is suspended.`,
      suite: "Nothing is lost: your properties, tenants and documents are kept. Choose a plan and everything is back right away.",
      bouton: "Choose a plan →",
    },
    abonnementBientot: {
      sujet: (j) => `Your subscription ends ${j <= 1 ? "tomorrow" : `in ${j} days`}`,
      titre: "Your subscription is about to expire",
      intro: (date, delai) => `Your ImmoPlatform Pro subscription ends on <strong>${date}</strong> (${delai}).`,
      suite: "Renew it before that date so your access to property management is not interrupted.",
      bouton: "Renew my subscription →",
    },
    abonnementTermine: {
      sujet: () => "Your subscription has expired",
      titre: "Your subscription has expired",
      intro: (date) => `Your subscription ended on <strong>${date}</strong>: access to management is suspended.`,
      suite: "Your properties, tenants and documents are kept. Renew your subscription and everything is back right away.",
      bouton: "Renew my subscription →",
    },
  },
};

const es: TextesSuite = {
  guillemets: ["«", "»"],
  signalement: {
    statuts: { OPEN: "Abierto", IN_PROGRESS: "En tramitación", RESOLVED: "Resuelto", REJECTED: "Rechazado" },
    sujet: (emoji, titre) => `${emoji} Actualización de su incidencia — ${titre}`,
    titre: (emoji) => `${emoji} Actualización de la incidencia que comunicó`,
    bonjour: (nom) => `Hola ${nom},`,
    intro: (titre, bien) => `El estado de su incidencia <strong>«${titre}»</strong> del inmueble <strong>${bien}</strong> se ha actualizado:`,
    intervention: (date) =>
      `<strong>📅 Intervención prevista el ${date}</strong><br/>Le rogamos que esté presente o que facilite el acceso al inmueble.`,
    note: "Mensaje de su agencia:",
    bouton: "Ver mis incidencias →",
  },
  messageProprietaire: {
    sujet: "💬 Nuevo mensaje de su agencia",
    titre: "💬 Nuevo mensaje de su agencia",
    bonjour: (nom) => `Hola ${nom},`,
    intro: "Su agencia le ha escrito:",
    bouton: "Abrir la conversación →",
  },
  message: {
    sujet: (bien) => `💬 Nuevo mensaje de su agencia — ${bien}`,
    titre: "💬 Nuevo mensaje de su agencia",
    bonjour: (nom) => `Hola ${nom},`,
    intro: (bien) => `Ha recibido un nuevo mensaje sobre el inmueble <strong>${bien}</strong>:`,
    bouton: "Responder al mensaje →",
  },
  demandeVitrine: {
    sujet: (type, annonce) => `${type === "INFO" ? "Solicitud de información" : "Solicitud de visita"} — ${annonce}`,
    titre: { VISIT: "Nueva solicitud de visita", INFO: "Nueva solicitud de información" },
    intro: (annonce) => `Una persona se interesa por tu anuncio <strong>${annonce}</strong> y espera tu respuesta.`,
    nom: "Nombre",
    telephone: "Teléfono",
    email: "Correo electrónico",
    dateSouhaitee: "Fecha deseada",
    avecMessage: "Esta solicitud incluye un mensaje: puedes leerlo en la aplicación.",
    conseil: "Puedes responderle directamente por teléfono o por correo electrónico.",
    bouton: "Ver la solicitud →",
  },
  maintenance: {
    sujet: (debut) => `🛠️ Mantenimiento previsto el ${debut}`,
    titre: "🛠️ Mantenimiento programado",
    intro: (debut, fin) => `Está previsto un mantenimiento de la plataforma del <strong>${debut}</strong> al <strong>${fin}</strong>.`,
    pendant:
      "Durante ese tiempo la aplicación no estará disponible para ti, tus inquilinos ni tus propietarios: verán una pantalla de espera y la aplicación volverá por sí sola al terminar.",
    conseil: "Tus datos no se ven afectados. Guarda lo que tengas en curso antes de la hora de inicio.",
    messageEquipe: "Mensaje del equipo:",
  },
  revision: {
    sujet: (date) => `Revisión de su alquiler a partir del ${date}`,
    bandeau: "Revisión del alquiler",
    bonjour: (nom) => `Hola <strong>${nom}</strong>,`,
    intro: (bien, date) => `Su alquiler del inmueble <strong>${bien}</strong> se revisa a partir del <strong>${date}</strong>.`,
    loyerActuel: "Alquiler actual:",
    nouveauLoyer: "Nuevo alquiler mensual",
    base: "Base de cálculo:",
    suite:
      "Los avisos de vencimiento emitidos a partir de esa fecha reflejarán el nuevo importe. Si tiene alguna pregunta, responda a su gestor.",
    motif: { indice: "índice", separateurDecimal: ",", pourcent: " %", deuxPoints: ": " },
  },
  reversement: {
    sujet: (periode) => `Liquidación de sus alquileres — ${periode}`,
    bandeau: "Liquidación realizada",
    bonjour: (nom) => `Hola <strong>${nom}</strong>,`,
    intro: (date, moyen, periode) =>
      `Su agencia le abonó el ${date} (${moyen}) la siguiente cantidad, por la gestión de <strong>${periode}</strong>:`,
    reference: (reference) => `Referencia: ${reference}`,
    detail:
      "El detalle (alquileres cobrados, gastos, comisión) figura en su informe de gestión, disponible en su espacio de propietario.",
    moyens: { BANK_TRANSFER: "transferencia", CASH: "efectivo", CHEQUE: "cheque", MOBILE_MONEY: "mobile money", OTHER: "otro medio" },
  },
  garant: {
    sujet: (locataire, periode) => `Aviso: alquiler impagado de ${locataire} — ${periode}`,
    bonjour: (nom) => `Hola <strong>${nom}</strong>,`,
    corps: (locataire, bien, periode, montant) =>
      `Usted es avalista del contrato de <strong>${locataire}</strong> del inmueble <strong>${bien}</strong>. Le informamos de que el alquiler de <strong>${periode}</strong> sigue sin pagarse a pesar de nuestros recordatorios, por un importe de <strong>${montant}</strong>.`,
    plafond: (montant) => `Le recordamos que el importe máximo que usted ha avalado es de <strong>${montant}</strong>.`,
    contact: (agence) => `Para cualquier consulta, puede ponerse en contacto con ${agence}.`,
  },
  finDeContrat: {
    sujet: (bien, jours) => `Recordatorio: el contrato termina en ${jours} días — ${bien}`,
    titre: "Recordatorio de fin de contrato de alquiler",
    intro: (locataire, bien, date, jours) =>
      `El contrato de alquiler de <strong>${locataire}</strong> del inmueble <strong>${bien}</strong> vence el <strong>${date}</strong> (dentro de ${jours} días).`,
    conseil: "Recuerda ponerte en contacto con el inquilino para hablar de una renovación, de un acta de salida o de la entrega del inmueble.",
  },
  assurance: {
    sujet: (bien, jours) => `Recordatorio: póliza de seguro por renovar en ${jours} días — ${bien}`,
    titre: "Recordatorio de vencimiento del seguro",
    intro: (police, assureur, bien, date, jours) =>
      `La póliza de seguro <strong>${police}</strong> contratada con <strong>${assureur}</strong> para el inmueble <strong>${bien}</strong> vence el <strong>${date}</strong> (dentro de ${jours} días).`,
    conseil: "Recuerda ponerte en contacto con tu aseguradora para renovar el contrato o contratar uno nuevo antes de esa fecha.",
  },
  documents: {
    sujet: (n) => (n === 1 ? "Recordatorio: un documento está a punto de caducar" : `Recordatorio: ${n} documentos están a punto de caducar`),
    titre: "Documentos por renovar",
    intro: (n, jours) =>
      n === 1
        ? `Un documento guardado en tu espacio caduca en los próximos ${jours} días:`
        : `<strong>${n} documentos</strong> guardados en tu espacio caducan en los próximos ${jours} días:`,
    delai: (j) => (j <= 0 ? "hoy" : j === 1 ? "mañana" : `dentro de ${j} días`),
    ligne: (titre, rattachement, date, delai) => `<strong>${titre}</strong> — ${rattachement} — caduca el ${date} (${delai})`,
    conseil: "Pide el documento actualizado, súbelo en «Documentos» e indica su nueva fecha de caducidad: el seguimiento empieza de nuevo.",
  },
  parrainage: {
    sujet: (jours) => `🎁 +${jours} días de regalo — tu referido se ha unido a ImmoPlatform Pro`,
    titre: "🎁 ¡Gracias por recomendarnos!",
    intro: (jours) =>
      `La persona a la que has recomendado acaba de confirmar su cuenta. Como agradecimiento, se han añadido <strong>${jours} días</strong> a tu acceso.`,
    nouvelleEcheance: "Nueva fecha de vencimiento",
    suite: "Sigue compartiendo tu código de recomendación para prolongar tu acceso con cada nuevo referido confirmado.",
    bouton: "Ver mi programa de recomendación →",
  },
  abonnementRembourse: {
    total: {
      sujet: "El pago de tu suscripción ha sido reembolsado: suscripción detenida",
      titre: "Tu suscripción está detenida",
      intro: (montant) => `El pago de tu suscripción a ImmoPlatform Pro ha sido <strong>reembolsado por completo</strong> (<strong>${montant}</strong>). Tu suscripción con tarjeta está cancelada: <strong>no se realizará ningún cargo más</strong>.`,
      suite: "El acceso a la gestión está suspendido. No se pierde nada: tus inmuebles, inquilinos y documentos se conservan. Elige un plan cuando quieras y lo recuperas todo de inmediato.",
    },
    partiel: {
      sujet: "Se ha realizado un reembolso parcial de tu suscripción",
      titre: "Reembolso parcial de tu suscripción",
      intro: (montant) => `Se ha realizado un reembolso de <strong>${montant}</strong> sobre el pago de tu suscripción a ImmoPlatform Pro.`,
      suite: "Tu suscripción y tu acceso no cambian. Si este reembolso no es lo que esperabas, responde a este correo.",
    },
    bouton: "Ver mi suscripción →",
  },
  abonnementLitige: {
    sujet: "El pago de tu suscripción está disputado: acceso suspendido",
    titre: "Tu acceso está suspendido",
    intro: (montant) => `El pago de tu suscripción a ImmoPlatform Pro (<strong>${montant}</strong>) ha sido <strong>disputado ante tu banco</strong>. No se realizará ningún cargo más.`,
    suite: "Por precaución, el acceso a la gestión está suspendido. No se pierde nada: tus inmuebles, inquilinos y documentos se conservan. Si esta disputa es un error, retírala ante tu banco o responde a este correo y restableceremos tu acceso. También puedes elegir un plan para retomar de inmediato.",
    bouton: "Ver mi suscripción →",
  },
  finAcces: {
    essaiBientot: {
      sujet: (j) => `Tu prueba gratuita termina ${j <= 1 ? "mañana" : `dentro de ${j} días`}`,
      titre: "Tu prueba gratuita está a punto de terminar",
      intro: (date, delai) => `Tu período de prueba de ImmoPlatform Pro termina el <strong>${date}</strong> (${delai}). Hasta esa fecha, todo sigue disponible.`,
      suite: "Para seguir gestionando tus inmuebles, recibos y recordatorios sin interrupción, elige un plan: todos tus datos se conservan tal cual.",
      bouton: "Elegir un plan →",
    },
    essaiTermine: {
      sujet: () => "Tu prueba gratuita ha terminado",
      titre: "Tu prueba gratuita ha terminado",
      intro: (date) => `Tu período de prueba terminó el <strong>${date}</strong>: el acceso a la gestión está suspendido.`,
      suite: "No se pierde nada: tus inmuebles, inquilinos y documentos se conservan. Elige un plan y lo recuperas todo al instante.",
      bouton: "Elegir un plan →",
    },
    abonnementBientot: {
      sujet: (j) => `Tu suscripción termina ${j <= 1 ? "mañana" : `dentro de ${j} días`}`,
      titre: "Tu suscripción está a punto de vencer",
      intro: (date, delai) => `Tu suscripción a ImmoPlatform Pro termina el <strong>${date}</strong> (${delai}).`,
      suite: "Renuévala antes de esa fecha para no interrumpir tu acceso a la gestión de tus inmuebles.",
      bouton: "Renovar mi suscripción →",
    },
    abonnementTermine: {
      sujet: () => "Tu suscripción ha vencido",
      titre: "Tu suscripción ha vencido",
      intro: (date) => `Tu suscripción terminó el <strong>${date}</strong>: el acceso a la gestión está suspendido.`,
      suite: "Tus inmuebles, inquilinos y documentos se conservan. Renueva tu suscripción y lo recuperas todo al instante.",
      bouton: "Renovar mi suscripción →",
    },
  },
};

const pt: TextesSuite = {
  guillemets: ["“", "”"],
  signalement: {
    statuts: { OPEN: "Aberta", IN_PROGRESS: "Em curso", RESOLVED: "Resolvida", REJECTED: "Rejeitada" },
    sujet: (emoji, titre) => `${emoji} Atualização da sua ocorrência — ${titre}`,
    titre: (emoji) => `${emoji} Atualização da ocorrência que registou`,
    bonjour: (nom) => `Olá ${nom},`,
    intro: (titre, bien) => `O estado da sua ocorrência <strong>“${titre}”</strong> relativa ao imóvel <strong>${bien}</strong> foi atualizado:`,
    intervention: (date) =>
      `<strong>📅 Intervenção prevista para ${date}</strong><br/>Certifique-se de que estará presente ou de que o acesso ao imóvel está assegurado.`,
    note: "Mensagem da sua imobiliária:",
    bouton: "Ver as minhas ocorrências →",
  },
  messageProprietaire: {
    sujet: "💬 Nova mensagem da sua imobiliária",
    titre: "💬 Nova mensagem da sua imobiliária",
    bonjour: (nom) => `Olá ${nom},`,
    intro: "A sua imobiliária escreveu-lhe:",
    bouton: "Abrir a conversa →",
  },
  message: {
    sujet: (bien) => `💬 Nova mensagem da sua imobiliária — ${bien}`,
    titre: "💬 Nova mensagem da sua imobiliária",
    bonjour: (nom) => `Olá ${nom},`,
    intro: (bien) => `Recebeu uma nova mensagem sobre o imóvel <strong>${bien}</strong>:`,
    bouton: "Responder à mensagem →",
  },
  demandeVitrine: {
    sujet: (type, annonce) => `${type === "INFO" ? "Pedido de informação" : "Pedido de visita"} — ${annonce}`,
    titre: { VISIT: "Novo pedido de visita", INFO: "Novo pedido de informação" },
    intro: (annonce) => `Uma pessoa está interessada no seu anúncio <strong>${annonce}</strong> e aguarda a sua resposta.`,
    nom: "Nome",
    telephone: "Telefone",
    email: "Endereço de e-mail",
    dateSouhaitee: "Data pretendida",
    avecMessage: "Este pedido inclui uma mensagem: pode lê-la na aplicação.",
    conseil: "Pode responder-lhe diretamente por telefone ou por e-mail.",
    bouton: "Ver o pedido →",
  },
  maintenance: {
    sujet: (debut) => `🛠️ Manutenção prevista em ${debut}`,
    titre: "🛠️ Manutenção programada",
    intro: (debut, fin) => `Está prevista uma manutenção da plataforma de <strong>${debut}</strong> a <strong>${fin}</strong>.`,
    pendant:
      "Durante este período, a aplicação ficará indisponível para si, para os seus inquilinos e para os seus proprietários: verão um ecrã de espera, e a aplicação voltará sozinha ao fim da manutenção.",
    conseil: "Os seus dados não são afetados. Guarde o que estiver em curso antes da hora de início.",
    messageEquipe: "Mensagem da equipa:",
  },
  revision: {
    sujet: (date) => `Revisão da sua renda a partir de ${date}`,
    bandeau: "Revisão da renda",
    bonjour: (nom) => `Olá <strong>${nom}</strong>,`,
    intro: (bien, date) => `A sua renda do imóvel <strong>${bien}</strong> será revista a partir de <strong>${date}</strong>.`,
    loyerActuel: "Renda atual:",
    nouveauLoyer: "Nova renda mensal",
    base: "Base de cálculo:",
    suite:
      "Os avisos de vencimento emitidos a partir dessa data apresentarão o novo montante. Em caso de dúvida, responda ao seu gestor.",
    motif: { indice: "índice", separateurDecimal: ",", pourcent: "%", deuxPoints: ": " },
  },
  reversement: {
    sujet: (periode) => `Pagamento das suas rendas — ${periode}`,
    bandeau: "Pagamento efetuado",
    bonjour: (nom) => `Olá <strong>${nom}</strong>,`,
    intro: (date, moyen, periode) =>
      `A sua imobiliária pagou-lhe em ${date} (${moyen}) o seguinte montante, relativo à gestão de <strong>${periode}</strong>:`,
    reference: (reference) => `Referência: ${reference}`,
    detail:
      "O detalhe (rendas recebidas, despesas, comissão) consta do seu relatório de gestão, disponível no seu espaço de proprietário.",
    moyens: { BANK_TRANSFER: "transferência", CASH: "dinheiro", CHEQUE: "cheque", MOBILE_MONEY: "mobile money", OTHER: "outro meio" },
  },
  garant: {
    sujet: (locataire, periode) => `Informação: renda em atraso de ${locataire} — ${periode}`,
    bonjour: (nom) => `Olá <strong>${nom}</strong>,`,
    corps: (locataire, bien, periode, montant) =>
      `É fiador do contrato de arrendamento de <strong>${locataire}</strong> relativo ao imóvel <strong>${bien}</strong>. Informamos que a renda de <strong>${periode}</strong> continua em atraso apesar dos nossos lembretes, no montante de <strong>${montant}</strong>.`,
    plafond: (montant) => `Recordamos que o montante máximo que garantiu é de <strong>${montant}</strong>.`,
    contact: (agence) => `Em caso de dúvida, pode contactar ${agence}.`,
  },
  finDeContrat: {
    sujet: (bien, jours) => `Lembrete: o contrato termina em ${jours} dias — ${bien}`,
    titre: "Lembrete de fim de contrato de arrendamento",
    intro: (locataire, bien, date, jours) =>
      `O contrato de arrendamento de <strong>${locataire}</strong> relativo ao imóvel <strong>${bien}</strong> termina em <strong>${date}</strong> (dentro de ${jours} dias).`,
    conseil: "Lembre-se de contactar o inquilino para falar de uma renovação, de uma vistoria de saída ou da desocupação do imóvel.",
  },
  assurance: {
    sujet: (bien, jours) => `Lembrete: apólice de seguro a renovar em ${jours} dias — ${bien}`,
    titre: "Lembrete de vencimento do seguro",
    intro: (police, assureur, bien, date, jours) =>
      `A apólice de seguro <strong>${police}</strong> contratada com <strong>${assureur}</strong> para o imóvel <strong>${bien}</strong> vence em <strong>${date}</strong> (dentro de ${jours} dias).`,
    conseil: "Lembre-se de contactar a sua seguradora para renovar o contrato ou subscrever um novo antes dessa data.",
  },
  documents: {
    sujet: (n) => (n === 1 ? "Lembrete: um documento está prestes a vencer" : `Lembrete: ${n} documentos estão prestes a vencer`),
    titre: "Documentos a renovar",
    intro: (n, jours) =>
      n === 1
        ? `Um documento guardado no seu espaço vence nos próximos ${jours} dias:`
        : `<strong>${n} documentos</strong> guardados no seu espaço vencem nos próximos ${jours} dias:`,
    delai: (j) => (j <= 0 ? "hoje" : j === 1 ? "amanhã" : `em ${j} dias`),
    ligne: (titre, rattachement, date, delai) => `<strong>${titre}</strong> — ${rattachement} — vence em ${date} (${delai})`,
    conseil: "Peça o documento atualizado, envie-o em «Documentos» e indique a nova data de validade: o acompanhamento recomeça do zero.",
  },
  parrainage: {
    sujet: (jours) => `🎁 +${jours} dias de oferta — a pessoa que indicou entrou no ImmoPlatform Pro`,
    titre: "🎁 Obrigado pela sua indicação!",
    intro: (jours) =>
      `A pessoa que indicou acabou de confirmar a conta. Em agradecimento, foram adicionados <strong>${jours} dias</strong> ao seu acesso.`,
    nouvelleEcheance: "Nova data de vencimento",
    suite: "Continue a partilhar o seu código de indicação para prolongar o seu acesso a cada nova indicação confirmada.",
    bouton: "Ver o meu programa de indicação →",
  },
  abonnementRembourse: {
    total: {
      sujet: "O pagamento da sua assinatura foi reembolsado: assinatura interrompida",
      titre: "A sua assinatura está interrompida",
      intro: (montant) => `O pagamento da sua assinatura do ImmoPlatform Pro foi <strong>totalmente reembolsado</strong> (<strong>${montant}</strong>). A sua assinatura por cartão está cancelada: <strong>não será feita mais nenhuma cobrança</strong>.`,
      suite: "O acesso à gestão está suspenso. Nada se perde: os seus imóveis, inquilinos e documentos são conservados. Escolha um plano quando quiser e recupera tudo de imediato.",
    },
    partiel: {
      sujet: "Foi feito um reembolso parcial da sua assinatura",
      titre: "Reembolso parcial da sua assinatura",
      intro: (montant) => `Foi feito um reembolso de <strong>${montant}</strong> sobre o pagamento da sua assinatura do ImmoPlatform Pro.`,
      suite: "A sua assinatura e o seu acesso não mudam. Se este reembolso não é o que esperava, responda a este e-mail.",
    },
    bouton: "Ver a minha assinatura →",
  },
  abonnementLitige: {
    sujet: "O pagamento da sua assinatura foi contestado: acesso suspenso",
    titre: "O seu acesso está suspenso",
    intro: (montant) => `O pagamento da sua assinatura do ImmoPlatform Pro (<strong>${montant}</strong>) foi <strong>contestado junto do seu banco</strong>. Não será feita mais nenhuma cobrança.`,
    suite: "Por precaução, o acesso à gestão está suspenso. Nada se perde: os seus imóveis, inquilinos e documentos são conservados. Se esta contestação for um engano, retire-a junto do seu banco ou responda a este e-mail e restabeleceremos o seu acesso. Pode também escolher um plano para retomar de imediato.",
    bouton: "Ver a minha assinatura →",
  },
  finAcces: {
    essaiBientot: {
      sujet: (j) => `O seu período de teste gratuito termina ${j <= 1 ? "amanhã" : `em ${j} dias`}`,
      titre: "O seu período de teste gratuito está a terminar",
      intro: (date, delai) => `O seu período de teste do ImmoPlatform Pro termina em <strong>${date}</strong> (${delai}). Até lá, tudo continua disponível.`,
      suite: "Para continuar a gerir os seus imóveis, recibos e lembretes sem interrupção, escolha um plano: todos os seus dados são mantidos tal como estão.",
      bouton: "Escolher um plano →",
    },
    essaiTermine: {
      sujet: () => "O seu período de teste gratuito terminou",
      titre: "O seu período de teste gratuito terminou",
      intro: (date) => `O seu período de teste terminou em <strong>${date}</strong>: o acesso à gestão está suspenso.`,
      suite: "Nada se perde: os seus imóveis, inquilinos e documentos são mantidos. Escolha um plano e recupere tudo de imediato.",
      bouton: "Escolher um plano →",
    },
    abonnementBientot: {
      sujet: (j) => `A sua assinatura termina ${j <= 1 ? "amanhã" : `em ${j} dias`}`,
      titre: "A sua assinatura está a vencer",
      intro: (date, delai) => `A sua assinatura do ImmoPlatform Pro termina em <strong>${date}</strong> (${delai}).`,
      suite: "Renove-a antes dessa data para não interromper o seu acesso à gestão dos seus imóveis.",
      bouton: "Renovar a minha assinatura →",
    },
    abonnementTermine: {
      sujet: () => "A sua assinatura venceu",
      titre: "A sua assinatura venceu",
      intro: (date) => `A sua assinatura terminou em <strong>${date}</strong>: o acesso à gestão está suspenso.`,
      suite: "Os seus imóveis, inquilinos e documentos são mantidos. Renove a sua assinatura e recupere tudo de imediato.",
      bouton: "Renovar a minha assinatura →",
    },
  },
};

export const TEXTES_SUITE: Record<Langue, TextesSuite> = { fr, en, es, pt };
