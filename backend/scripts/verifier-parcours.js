#!/usr/bin/env node
/*
 * Parcours complet d'une agence sur le backend COMPILÉ, par de vraies requêtes HTTP, comme en production (Node 24,
 * dépendances de production seulement, instrumentation Sentry active) :
 *
 *   inscription → lien de confirmation reçu par e-mail → connexion → bien → locataire → bail (la 1re facture naît)
 *   → encaissement du loyer → quittance PDF envoyée au locataire → une autre agence ne voit rien de tout cela.
 *
 *   npm run build && node scripts/verifier-parcours.js
 *
 * Pourquoi : les tests unitaires vérifient chaque règle isolément ; ils ne disent pas que l'enchaînement fonctionne quand
 * tout est branché (routes, validation, base, e-mails, PDF). Si ce parcours casse, un client ne peut plus louer ni encaisser.
 *
 * Aucune donnée réelle n'est touchée : la base est la base locale embarquée (PGlite), vide au départ et jetée à la fin. Aucun
 * e-mail ne part : l'envoi est remplacé par un enregistreur qui garde les messages pour les lire (c'est ainsi que le script
 * obtient le lien de confirmation, comme le ferait la personne dans sa boîte aux lettres).
 */
process.env.NODE_ENV = process.env.NODE_ENV || "production";
process.env.DATABASE_URL = "";
// Base locale en mémoire : vide à chaque lancement, rien n'est écrit sur le disque.
process.env.LOCAL_DB_MEMOIRE = "1";
process.env.JWT_SECRET = process.env.JWT_SECRET || "verification-parcours-ne-pas-utiliser-en-production-0123456789";
process.env.SENTRY_DSN = process.env.SENTRY_DSN || "https://publique@o0.ingest.sentry.io/0";
process.env.FRONTEND_URL = process.env.FRONTEND_URL || "https://parcours.exemple.test";

const delaiMs = 180_000;
const minuteur = setTimeout(() => {
  console.error(`Échec : le parcours n'est pas terminé en ${delaiMs / 1000} s.`);
  process.exit(1);
}, delaiMs);

const etapes = [];
function echec(message) {
  console.error(`\nÉchec à l'étape « ${etapes[etapes.length - 1] || "démarrage"} » : ${message}`);
  process.exit(1);
}
function etape(nom) {
  etapes.push(nom);
  console.log(`- ${nom}`);
}
/** Les listes de l'API sont rendues sous la forme { items: [...] } (ou, par le passé, un tableau nu). */
function elements(json) {
  if (Array.isArray(json)) return json;
  return (json && Array.isArray(json.items) && json.items) || [];
}
function exiger(condition, message) {
  if (!condition) echec(message);
}

async function main() {
  // Enregistreur d'e-mails : posé AVANT le chargement de l'application, qui appelle `email_service.sendEmail(...)`
  // (propriété de l'objet exporté) à chaque envoi.
  const courriels = [];
  const emailService = require("../dist/services/email.service.js");
  emailService.sendEmail = async (to, subject, html, attachments) => {
    courriels.push({ to, subject, html, attachments: attachments || [] });
    return { simulated: true };
  };

  const app = require("../dist/app.js").default;
  const serveur = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => serveur.once("listening", resolve));
  const base = `http://127.0.0.1:${serveur.address().port}`;

  async function appel(methode, chemin, { corps, jeton } = {}) {
    const reponse = await fetch(base + chemin, {
      method: methode,
      headers: { "Content-Type": "application/json", ...(jeton ? { Authorization: `Bearer ${jeton}` } : {}) },
      body: corps === undefined ? undefined : JSON.stringify(corps),
    });
    const texte = await reponse.text();
    let json = null;
    try {
      json = texte ? JSON.parse(texte) : null;
    } catch {
      /* corps non JSON : laissé à null */
    }
    return { statut: reponse.status, json, texte };
  }

  async function ouvrirAgence(courriel, motDePasse) {
    const inscription = await appel("POST", "/api/auth/register", { corps: { email: courriel, password: motDePasse, country: "FR" } });
    exiger(inscription.statut === 201, `l'inscription a répondu ${inscription.statut} : ${inscription.texte.slice(0, 200)}`);
    const message = courriels.find((c) => c.to === courriel && /verifier-email\?token=/.test(c.html));
    exiger(message, "aucun e-mail de confirmation n'a été envoyé à la personne inscrite");
    const jetonLien = /verifier-email\?token=([0-9a-f]+)/.exec(message.html)[1];
    return jetonLien;
  }

  const motDePasse = "Parcours-Verification-2026!";
  const adresse = "agence.parcours@exemple.test";

  etape("Inscription et e-mail de confirmation");
  const jetonLien = await ouvrirAgence(adresse, motDePasse);

  etape("La connexion est refusée tant que l'adresse n'est pas confirmée");
  const tropTot = await appel("POST", "/api/auth/login", { corps: { email: adresse, password: motDePasse } });
  exiger(tropTot.statut >= 400 && tropTot.statut < 500, `la connexion d'un compte non confirmé a répondu ${tropTot.statut}`);

  etape("Confirmation de l'adresse par le lien reçu");
  const confirmation = await appel("POST", "/api/auth/verify-email", { corps: { token: jetonLien } });
  exiger(confirmation.statut === 200 && confirmation.json && confirmation.json.token, `la confirmation a répondu ${confirmation.statut}`);

  etape("Connexion");
  const connexion = await appel("POST", "/api/auth/login", { corps: { email: adresse, password: motDePasse } });
  exiger(connexion.statut === 200 && connexion.json && connexion.json.token, `la connexion a répondu ${connexion.statut} : ${connexion.texte.slice(0, 200)}`);
  const jeton = connexion.json.token;
  const moi = await appel("GET", "/api/auth/me", { jeton });
  exiger(moi.statut === 200, `/api/auth/me a répondu ${moi.statut}`);

  etape("Création d'un bien");
  const bien = await appel("POST", "/api/properties", { jeton, corps: { title: "Villa des Almadies", address: "12 rue des Palmiers, Dakar", surface: 85, rent: 450000, currency: "XOF" } });
  exiger(bien.statut === 201 && bien.json && bien.json.id, `la création du bien a répondu ${bien.statut} : ${bien.texte.slice(0, 200)}`);

  etape("Création d'un locataire");
  const adresseLocataire = "locataire.parcours@exemple.test";
  const locataire = await appel("POST", "/api/tenants", { jeton, corps: { firstName: "Awa", lastName: "Diop", phone: "+221771234567", email: adresseLocataire } });
  exiger(locataire.statut === 201 && locataire.json && locataire.json.id, `la création du locataire a répondu ${locataire.statut} : ${locataire.texte.slice(0, 200)}`);

  etape("Création du bail : la première facture est émise");
  const maintenant = new Date();
  const debut = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const fin = new Date(Date.UTC(maintenant.getUTCFullYear() + 1, maintenant.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const bail = await appel("POST", "/api/contracts", { jeton, corps: { propertyId: bien.json.id, tenantId: locataire.json.id, rent: 450000, deposit: 900000, currency: "XOF", startDate: debut, endDate: fin } });
  exiger(bail.statut === 201 && bail.json && bail.json.id, `la création du bail a répondu ${bail.statut} : ${bail.texte.slice(0, 200)}`);

  const factures = await appel("GET", "/api/invoices", { jeton });
  exiger(factures.statut === 200, `la liste des factures a répondu ${factures.statut}`);
  const liste = elements(factures.json);
  const facture = liste.find((f) => f.contractId === bail.json.id && f.status !== "PAID");
  exiger(facture, `aucune facture à payer n'a été émise pour le nouveau bail (réponse : ${factures.texte.slice(0, 400)})`);

  etape("Encaissement du loyer (espèces) : la facture est soldée");
  const avant = courriels.length;
  const paiement = await appel("POST", `/api/invoices/${facture.id}/mark-paid`, { jeton, corps: { paymentMethod: "CASH" } });
  exiger(paiement.statut === 200, `l'encaissement a répondu ${paiement.statut} : ${paiement.texte.slice(0, 200)}`);
  const apres = await appel("GET", "/api/invoices", { jeton });
  const listeApres = elements(apres.json);
  const payee = listeApres.find((f) => f.id === facture.id);
  exiger(payee && payee.status === "PAID", `la facture n'est pas passée à « payée » (état : ${payee && payee.status})`);

  etape("La quittance PDF part chez le locataire");
  const quittance = courriels.slice(avant).find((c) => c.to === adresseLocataire && c.attachments.length > 0);
  exiger(quittance, "aucun e-mail de quittance avec pièce jointe n'est parti pour le locataire");
  const piece = quittance.attachments[0];
  const contenu = Buffer.isBuffer(piece.content) ? piece.content : Buffer.from(piece.content || "");
  exiger(contenu.subarray(0, 5).toString("latin1") === "%PDF-", "la pièce jointe de la quittance n'est pas un PDF");
  exiger(contenu.length > 1000, `la quittance PDF est anormalement petite (${contenu.length} octets)`);

  etape("Une autre agence ne voit ni le bien ni le locataire");
  const autreAdresse = "autre.agence@exemple.test";
  const autreLien = await ouvrirAgence(autreAdresse, motDePasse);
  const autreConfirmation = await appel("POST", "/api/auth/verify-email", { corps: { token: autreLien } });
  exiger(autreConfirmation.statut === 200 && autreConfirmation.json.token, "la seconde agence n'a pas pu confirmer son adresse");
  const jetonAutre = autreConfirmation.json.token;
  const lecteurBien = await appel("GET", `/api/properties/${bien.json.id}`, { jeton: jetonAutre });
  exiger(lecteurBien.statut === 404 || lecteurBien.statut === 403, `une autre agence lit le bien de la première (statut ${lecteurBien.statut})`);
  const lecteurLocataire = await appel("GET", `/api/tenants/${locataire.json.id}`, { jeton: jetonAutre });
  exiger(lecteurLocataire.statut === 404 || lecteurLocataire.statut === 403, `une autre agence lit le locataire de la première (statut ${lecteurLocataire.statut})`);
  const sesBiens = await appel("GET", "/api/properties", { jeton: jetonAutre });
  const sesBiensListe = elements(sesBiens.json);
  exiger(sesBiens.statut === 200 && sesBiensListe.length === 0, "la liste des biens de la seconde agence n'est pas vide");

  serveur.close();
  console.log(`\nParcours complet vérifié en ${etapes.length} étapes (Node ${process.versions.node}).`);
}

main().then(
  () => {
    clearTimeout(minuteur);
    process.exit(0);
  },
  (erreur) => {
    console.error(`\nÉchec à l'étape « ${etapes[etapes.length - 1] || "démarrage"} » :`, erreur);
    process.exit(1);
  },
);
