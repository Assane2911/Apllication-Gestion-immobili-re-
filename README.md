# ImmoPlatform Pro

Application complète de gestion immobilière : biens, locataires, baux, loyers, relances, comptes-rendus aux propriétaires, et un espace pour chaque locataire et chaque propriétaire. Interface et e-mails en français, anglais, espagnol et portugais (fr, en, es, pt).

| Besoin | Où |
|---|---|
| Lancer le projet sur son ordinateur | [Démarrage rapide](#démarrage-rapide-développement-local) |
| Déployer, réparer, sauvegarder, trouver une variable | [`DEPLOYMENT.md`](./DEPLOYMENT.md) |
| Travailler sur le dépôt avec Claude | [`CLAUDE.md`](./CLAUDE.md) |
| Simuler la charge | [`backend/scripts/charge/`](./backend/scripts/charge/README.md) |
| Produire une vidéo | [`outils-video/`](./outils-video/README.md) |

## Stack technique

- **Backend** : Node.js, Express, TypeScript, [Drizzle ORM](https://orm.drizzle.team/), PostgreSQL et Storage (Supabase), JWT, Nodemailer, WhatsApp (API Meta Cloud), Sentry, Vitest (base PostgreSQL en mémoire).
- **Frontend** : React, Vite, TypeScript, React Router, Tailwind CSS, Recharts, Axios, i18next, Sentry, Vitest.
- **Hébergement** : Vercel (deux projets : `backend` et `frontend`), Supabase, UptimeRobot et Sentry pour la surveillance.

## Fonctionnalités

### Espace gestionnaire

- **Tableau de bord** : biens, disponibilité, revenus du mois et des 6 derniers mois, taux d'occupation, factures en retard, incidents ouverts.
- **Biens et locataires** : fiches, images, statut, pièces d'identité, accès au portail locataire.
- **Baux** : échéances mensuelles créées automatiquement, colocation, garants, révision de loyer, avenants, état des lieux d'entrée et de sortie (avec **comparaison** rappelée à la restitution du dépôt), congé et solde de tout compte.
- **Loyers et impayés** : suivi des mensualités, règlement enregistré à la main, paiements partiels, quittances et reçus, relances graduées par e-mail (WhatsApp à venir), mise en demeure, garants et colocataires prévenus.
- **Propriétaires** : fiche, espace dédié, **compte-rendu de gestion** (CRG) mensuel dans la langue du propriétaire, reversements annoncés par e-mail, bilan fiscal.
- **Dépenses, assurances, prestataires**, dont les dépenses récurrentes.
- **Incidents** : signalements des locataires avec photo, statut, note interne.
- **Agenda** : toutes les échéances à traiter, le retard en tête. Un lien iCal secret et révocable les affiche aussi dans Google Agenda, Outlook ou l'iPhone.
- **Documents** : rangés par bien et par locataire dans un stockage privé, avec une alerte 30 jours avant l'expiration (`DOCUMENT_REMINDER_DAYS`) ; effacés avec le bien, le locataire ou le compte.
- **Vitrine** : annonces publiques et demandes de visite reçues dans un CRM, avec un e-mail à l'agence.
- **Compte et sécurité** : double authentification (TOTP), connexion avec Google, collaborateurs avec rôles, journal d'activité, export et suppression de ses données (RGPD), abonnement (Stripe, PayDunya).
- **Prise en main** : guide de démarrage, import de données, **parrainage** (jours offerts au parrain, dans la limite de 10 filleuls).

### Tâche quotidienne

Chaque jour à 08 h UTC : factures passées en retard, relances, rappels avant échéance, avis d'échéance et facturation du mois, fins de bail (14 jours avant, `CONTRACT_REMINDER_DAYS`), dépenses récurrentes, assurances, documents, fins d'essai ou d'abonnement. Chaque envoi est protégé contre les doublons, et la tâche s'arrête avant la limite de durée de Vercel pour reprendre le lendemain (`CRON_BUDGET_SECONDS`).

### Portail locataire

- Logement, contrat en cours, quittances, messagerie.
- **Paiement du loyer en ligne** par PayDunya (Orange Money, Wave, Free Money, MTN, carte…), sur le compte de l'agence si elle en a enregistré un.
- **Signalement d'un problème** avec photo et description.

### Espace propriétaire

Comptes-rendus de ses biens, messagerie avec l'agence, et un agenda en lecture seule de leurs échéances (fins de bail, départs annoncés, assurances), sans aucune donnée des locataires.

### Administration de la plateforme

Rôle `ADMIN`, double authentification obligatoire : gestionnaires, abonnements, annonces, suggestions, **maintenance** programmée, journal d'audit.

### Site public

Page d'accueil, **vitrine** des annonces avec leur plan de site, inscription, connexion, mot de passe oublié, **pages légales**.

## Démarrage rapide (développement local)

Prérequis : Node.js 22 (la version testée par la CI), et un projet [Supabase](https://supabase.com) (gratuit) déjà créé — voir [`DEPLOYMENT.md`](./DEPLOYMENT.md#étape-2--créer-le-projet-supabase) pour la création du projet, la récupération de `DATABASE_URL` / `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`, et la création des deux buckets de stockage.

### 1. Backend

```bash
cd backend
cp .env.example .env   # puis renseignez DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
npm install
npm run db:push     # crée les tables dans votre base Supabase à partir du schéma
npm run seed         # (optionnel) données de démonstration — voir ci-dessous
npm run dev           # démarre l'API sur http://localhost:4000
npm test              # la suite de tests (base en mémoire : ne touche à aucune vraie base)
```

**Données de démonstration (`npm run seed`).** Le seed ne tourne jamais en production, et **refuse toute base qui n'est pas locale** — donc un projet Supabase — tant que `SEED_ALLOW_REMOTE=true` n'est pas donné. Avec un projet Supabase **de développement** (jamais celui de production) :

```bash
SEED_ALLOW_REMOTE=true npm run seed
```

Le mot de passe des comptes de démonstration est **généré au hasard et affiché une seule fois** à la fin du seed (ou fixé par `SEED_PASSWORD` pour un usage local répétable). Comptes créés :

- Gestionnaire : `gestionnaire@demo.com`
- Locataire (portail) : `amine.silva@demo.com`

### 2. Frontend

```bash
cd frontend
cp .env.example .env
npm install
npm run dev   # démarre l'app sur http://localhost:5173
```

Ouvrez http://localhost:5173 et connectez-vous avec l'un des comptes ci-dessus (mot de passe affiché par le seed). `npm test` lance les tests du frontend, `npm run lint` l'analyse du code (oxlint) et `npm run build` produit la version de production.

## Configuration

Toutes les variables, rangées par thème, sont dans [`DEPLOYMENT.md`](./DEPLOYMENT.md#référence-des-variables-denvironnement-par-thème) ; `backend/.env.example` et `frontend/.env.example` en sont la référence commentée.

### E-mails (SMTP)

Sans `SMTP_USER` ni `SMTP_APP_PASSWORD`, les e-mails sont seulement écrits dans la console : l'application reste utilisable. Pour envoyer depuis Gmail **en local**, dans `backend/.env` :

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=votre-adresse@gmail.com
SMTP_APP_PASSWORD=xxxxxxxxxxxxxxxx
EMAIL_FROM="Gestion Immobilière <votre-adresse@gmail.com>"
```

`SMTP_APP_PASSWORD` est un mot de passe d'application (https://myaccount.google.com/apppasswords, validation en 2 étapes activée), sans espaces. **En production**, utilisez le SMTP de votre domaine : voir [Délivrabilité des e-mails](./DEPLOYMENT.md#délivrabilité-des-e-mails).

### Paiements

Le code est dans `backend/src/services/payment.service.ts`. Deux circuits, jamais mélangés :

| Circuit | Moyens | Compte qui reçoit l'argent |
|---|---|---|
| **Abonnement** de l'agence | Stripe (carte) ; PayDunya annoncé « bientôt disponible », tant que le compte marchand n'est pas approuvé | la plateforme |
| **Loyer** payé en ligne | PayDunya (Mobile Money, carte) | l'agence, avec ses propres identifiants |

- **Stripe** : `STRIPE_SECRET_KEY` et `STRIPE_WEBHOOK_SECRET`. Appels à l'API REST, sans SDK ; confirmation sur `POST /api/payments/stripe/webhook`, signature et horodatage vérifiés. `STRIPE_CURRENCIES` liste les devises acceptées (EUR par défaut).
- **PayDunya** : `PAYDUNYA_MASTER_KEY`, `PAYDUNYA_PRIVATE_KEY`, `PAYDUNYA_PUBLIC_KEY`, `PAYDUNYA_TOKEN`, puis `PAYDUNYA_MODE=live` (par défaut `test`, sans vrai paiement). Confirmation sur `POST /api/payments/paydunya/ipn`, **revérifiée auprès de PayDunya** ; il faut donc une adresse publique (`PUBLIC_BACKEND_URL`, ou celle de Vercel).
- **Loyers** : chaque agence saisit ses identifiants PayDunya dans *Paramètres de l'agence → Paiement du loyer en ligne*. Ils sont chiffrés avec `PAYMENT_KEYS_ENCRYPTION_KEY` (`openssl rand -hex 32`, **à ne plus changer ensuite**) ; sans cette variable, la fonction reste fermée. Confirmation sur `POST /api/payments/paydunya/ipn/agence/:managerId`, limitée aux factures de l'agence. `RENT_ONLINE_PAYMENTS` ne concerne que Stripe : laissez `false`.
- **Règlement à la main** : espèces, chèque ou Mobile Money, onglet « Paiements » → « Marquer réglée ». Le virement bancaire n'est plus proposé ; la valeur `BANK_TRANSFER` ne reste en base que pour les anciens enregistrements.
- **Mode démo** (`PAYMENTS_DEMO_MODE`) : paiements simulés, sans aucune vraie transaction, même si les clés Stripe ou PayDunya sont posées. Actif par défaut en local ; en production, `true` est ignoré et signalé au démarrage.

### WhatsApp, connexion avec Google, suivi des erreurs

- **WhatsApp** : **pas encore ouvert aux clients**, présenté partout comme « à venir ». Sans `META_WHATSAPP_ACCESS_TOKEN` et `META_WHATSAPP_PHONE_NUMBER_ID`, l'envoi est simulé et rien ne part.
- **Connexion avec Google** (gestionnaires) : `GOOGLE_CLIENT_ID` (backend) et `VITE_GOOGLE_CLIENT_ID` (frontend), identiques ; vides, le bouton est masqué.
- **Sentry** : `SENTRY_DSN` (backend) et `VITE_SENTRY_DSN` (frontend) ; vides, rien n'est envoyé.

## Production

Tout est dans [`DEPLOYMENT.md`](./DEPLOYMENT.md). L'essentiel :

- **Deux projets Vercel** (`backend` et `frontend`) et une base Supabase, atteinte par le **Transaction pooler** (port 6543).
- **Deux tâches planifiées** (`backend/vercel.json`) : `/api/cron/daily` chaque jour, `/api/cron/rent-due-reminders` le 1er du mois. `CRON_HEARTBEAT_URL` prévient si la tâche quotidienne s'arrête.
- **Surveillance** : UptimeRobot sur `/api/health/ready`, erreurs dans Sentry.
- **Sauvegarde** : `sauvegarde.yml` copie chaque jour la base et les fichiers, chiffrés, et vérifie que la copie se restaure. Le plan gratuit de Supabase ne sauvegarde rien.
- **CI** (`ci.yml`), à chaque pull request : types, tests, démarrage réel sous Node 24, construction et analyse. `avis-securite.yml` contrôle chaque semaine les dépendances de production ; `dependabot.yml` propose chaque lundi les mises à jour mineures et correctifs, jamais une version majeure.

## Sécurité

- Mots de passe hachés avec bcrypt ; routes protégées par JWT et contrôle de rôle (`MANAGER`, `TENANT`, `OWNER`, `ADMIN`).
- Double authentification (TOTP) au choix pour les gestionnaires, **obligatoire** pour l'administration ([perte du téléphone](./DEPLOYMENT.md#administrateur--retrouver-laccès-après-la-perte-du-téléphone)).
- Un locataire ne voit que ses propres factures et contrats ; une agence ne voit que ses données.
- Secrets de double authentification et identifiants de paiement des agences **chiffrés en base** (AES-256-GCM).
- Pièces d'identité, photos d'incidents et documents dans un bucket privé, ouverts par une URL signée à durée limitée.
- Limiteurs de débit sur la connexion, la double authentification et les webhooks ; politique de sécurité de contenu (`frontend/vercel.json`).

## Performances

Les écrans relus en boucle (menu, tableau de bord, agenda, notifications) ne lisent que les colonnes utiles : une ligne entière de contrat porte des textes qui pèsent des mégaoctets sur un grand portefeuille. Deux tests de garde (`agenda.colonnes.test.ts`, `dashboard.colonnes.test.ts`) échouent si une de ces requêtes relit une ligne entière ; pour ajouter un champ à un écran, ajoutez-le à la sélection.

## Structure du projet

```
.
├── README.md, DEPLOYMENT.md  # ce guide, et le guide de déploiement et d'exploitation
├── CLAUDE.md, .claude/skills/  # consignes du dépôt pour Claude (PR, vidéos)
├── .github/workflows/      # ci.yml (types, tests, construction), avis-securite.yml (hebdomadaire), sauvegarde.yml (nocturne)
├── .github/dependabot.yml  # mises à jour mineures et correctifs, chaque lundi (jamais de version majeure)
├── outils-video/, videos/  # méthode et scripts de montage, vidéos produites
├── backend/
│   ├── scripts/            # sauvegarde/ (sauvegarde chiffrée et restauration de la base), verifier-demarrage.js (démarrage réel pour la CI), verifier-parcours.js (parcours d'une agence, de l'inscription à la quittance, pour la CI), charge/ (simulation de charge)
│   ├── vercel.json         # deux Cron Jobs (/api/cron/daily, /api/cron/rent-due-reminders), région d'exécution, ignoreCommand
│   └── src/
│       ├── config/         # variables d'environnement, client Supabase (stockage), mode démo des paiements, clés de chiffrement
│       ├── db/             # schéma et client Drizzle (Postgres/Supabase)
│       ├── middleware/     # auth JWT, limiteurs de débit, upload de fichiers (mémoire), maintenance, gestion d'erreurs
│       ├── controllers/    # logique métier par ressource
│       ├── routes/         # routes Express
│       ├── services/       # e-mails, WhatsApp, paiements, factures, PDF, stockage, rappels et tâches planifiées
│       ├── utils/          # fonctions partagées (cookies d'authentification, budget de temps, battement de cœur…)
│       ├── scripts/        # create-admin, reset-admin-2fa, contrôle du schéma
│       ├── test/           # aides des tests : base en mémoire, comptes et jetons de test
│       ├── instrument.ts   # Sentry
│       └── seed.ts         # données de démonstration
└── frontend/
    ├── vercel.json         # réécriture SPA pour React Router, plan de site des annonces, politique de sécurité, cache des fichiers
    ├── scripts/            # génération du plan de site (sitemap.xml)
    └── src/
        ├── pages/          # manager/ (espace gestionnaire), owner/ (propriétaire), tenant/ (portail locataire), admin/, legal/, pages publiques
        ├── components/     # mise en page, éléments réutilisables
        ├── context/        # authentification, devise et autres états partagés
        ├── hooks/          # fils de discussion, boîtes de dialogue, enregistreur vocal…
        ├── api/            # client HTTP
        ├── i18n/           # traductions fr, en, es, pt
        ├── utils/          # fonctions partagées (agenda, consentement aux cookies, pays…)
        ├── data/           # tables de référence (pays, règles par pays, clauses)
        ├── legal/          # informations légales de l'éditeur
        ├── types/          # types partagés
        ├── test/           # aides des tests
        └── accessibilite/, deploiement/, rgpd/   # tests de garde (titres et tableaux accessibles, déploiement, polices et RGPD)
```
