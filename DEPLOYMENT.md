# Guide de déploiement et d'exploitation

Le site tourne sur **Vercel** (deux projets : `backend/` et `frontend/`) et **Supabase** (base Postgres et fichiers). Ce guide sert à réparer, à installer et à exploiter. Les fonctions et le développement local sont décrits dans le [`README`](./README.md).

| Besoin | Section |
|---|---|
| Quelque chose est en panne | [Reprise après sinistre](#reprise-après-sinistre--quoi-faire-dans-quel-ordre) |
| Ce qu'il ne faut jamais faire | [Règles à ne pas enfreindre](#règles-à-ne-pas-enfreindre) |
| Changer un réglage en production | [Appliquer une variable d'environnement](#appliquer-une-variable-denvironnement) |
| Installer depuis zéro | [Étapes 1 à 4](#étape-1--récupérer-le-projet) |
| Trouver une variable | [Référence des variables](#référence-des-variables-denvironnement-par-thème) |
| Client à rembourser, litige | [Remboursements et litiges](#remboursements-et-litiges-dun-abonnement) |
| Sondes et alertes | [Surveillance de la disponibilité](#surveillance-de-la-disponibilité) |
| Copies de la base et des fichiers | [Sauvegarde et restauration](#sauvegarde-et-restauration) |
| Retirer une colonne de la base | [Migrations destructives](#migrations-destructives-retrait-dune-colonne) |
| Clé de double authentification, administrateur bloqué | [Chiffrement](#chiffrement-du-secret-de-double-authentification), [accès administrateur](#administrateur--retrouver-laccès-après-la-perte-du-téléphone) |
| E-mails en courrier indésirable | [Délivrabilité des e-mails](#délivrabilité-des-e-mails) |
| Page qui charge sans fin | [Requêtes qui ne reviennent jamais](#dépannage--des-requêtes-qui-ne-reviennent-jamais) |

---

## Reprise après sinistre : quoi faire, dans quel ordre

### Selon la panne

| Ce qui arrive | Que faire |
|---|---|
| Un déploiement casse le site (500 partout) | Vercel → *Deployments* → le dernier déploiement sain → **Instant Rollback**, puis corriger (voir ci-dessous). Quelques minutes. |
| La base est abîmée ou vidée par erreur | Restaurer la dernière copie chiffrée ([Restaurer](#restaurer-cas-réel)). **Perte possible : jusqu'à 24 h, environ 32 h au pire** si GitHub a lancé la copie en retard. |
| Le projet Supabase est en pause ou supprimé | Plan gratuit : 7 jours sans activité mettent le projet en pause ; *Restore project* le réveille (possible plusieurs semaines après). S'il n'existe plus : nouveau projet, puis restauration. |
| Le compte Vercel est perdu | Recréer les deux projets, leurs variables, puis les domaines (voir « Reconstruire de zéro »). |
| Le compte GitHub est perdu | Le code **et** les copies disparaissent avec lui : gardez ailleurs une copie du dépôt et, une fois par trimestre, une copie chiffrée téléchargée. |

### Le site entier est en panne (500, `FUNCTION_INVOCATION_FAILED`)

**Symptôme :** toutes les routes, même `/api/health`, répondent 500 avec l'en-tête `X-Vercel-Error: FUNCTION_INVOCATION_FAILED`. La fonction ne se charge pas : la base n'est pas en cause.

**Que faire :** revenir d'abord au dernier déploiement sain (« Instant Rollback »), puis lire l'erreur de chargement (nom du module et code) dans le journal du déploiement en cause, et corriger.

**Cause déjà rencontrée deux fois :** une dépendance passée à l'ESM pur, que le chargeur de Vercel refuse (`ERR_REQUIRE_ESM`). Du 5 au 7 octobre 2026, `otplib` a ainsi arrêté le site deux jours ; les bonnes versions sont figées par `overrides` dans `backend/package.json`. Le 26 novembre 2026, c'était `pdfkit` 0.21.

**Ce que la CI vérifie :** le job « Backend — démarrage réel (Node 24) » compile le backend, retire les dépendances de développement, le démarre avec Sentry actif et exige `/api/health` = 200 (`backend/scripts/verifier-demarrage.js`). Il rejoue ensuite le **Parcours complet d'une agence** (`backend/scripts/verifier-parcours.js`), par de vraies requêtes HTTP : inscription, confirmation, connexion, bien, locataire, bail, encaissement, quittance PDF, et une seconde agence qui ne voit rien de tout cela. La base est en mémoire (`LOCAL_DB_MEMOIRE=1`, réservée à ce contrôle) et les e-mails sont interceptés. En local : `cd backend && npm run build && node scripts/verifier-parcours.js`.

**Il ne reproduit pas tout :** ces deux pannes venaient du chargeur de Vercel lui-même et la CI était verte. Après une mise à jour de dépendances, ouvrez aussi `/api/health/ready` sur l'aperçu Vercel de la PR avant de fusionner. Le paiement par carte, les e-mails réels et Supabase restent à essayer à la main.

### Les secrets qu'on ne peut PAS recréer

Perdus, ils rendent des données illisibles à jamais. Gardez-les dans un gestionnaire de mots de passe, **hors de GitHub et de Vercel** (Vercel ne réaffiche jamais une variable « sensible ») :

- `PAYMENT_KEYS_ENCRYPTION_KEY` : chiffre les identifiants de paiement de chaque agence. Sans elle, chaque agence doit ressaisir les siens.
- `TOTP_ENCRYPTION_KEY` : chiffre les secrets de double authentification. Sans elle, il faut remettre à zéro la double authentification de chaque compte ([Remplacer la clé](#remplacer-la-clé-clé-perdue-ou-soupçon-de-fuite)).
- `BACKUP_PASSPHRASE` : sans elle, **toutes les copies de la base sont illisibles**.
- Le mot de passe de la base Supabase et les clés du projet (`SUPABASE_SERVICE_ROLE_KEY`).

Se recréent sans perte de données : `JWT_SECRET` (tout le monde est simplement déconnecté), `CRON_SECRET`, les clés SMTP, le jeton WhatsApp, `SENTRY_DSN`.

### Reconstruire de zéro, dans l'ordre

1. **Base** : nouveau projet Supabase (région `eu-west-3`, PostgreSQL 17), puis restauration de la dernière copie (section « Sauvegarde et restauration »).
2. **Fichiers** : recréer les deux espaces de stockage `public-uploads` (public) et `private-uploads` (privé). Puis y remettre la dernière copie `sauvegarde-fichiers` (section « Restaurer les fichiers déposés »). Seuls les fichiers déposés depuis cette copie sont à redemander.
3. **Backend (Vercel)** : toutes les variables de `backend/.env.example`, puis `FRONTEND_URL` et `PUBLIC_BACKEND_URL`.
4. **Frontend (Vercel)** : les variables de `frontend/.env.example` (au minimum `VITE_API_URL`).
5. **Domaines et DNS** : `www.immoplatformpro.com` (frontend), `api.immoplatformpro.com` (backend), l'apex qui redirige vers `www`, et les enregistrements du courrier (SPF, DKIM, DMARC : voir « Délivrabilité des e-mails »). **Gardez une copie de la zone DNS** : sans elle, le courrier sort en courrier indésirable le temps de la reconstituer.
6. **Services à repointer vers la nouvelle adresse du backend** : notifications de paiement (PayDunya, Stripe), webhook WhatsApp (Meta), origines et redirections autorisées de la connexion Google, `SENTRY_DSN`, et les sondes UptimeRobot (site, `/api/health`, et `/api/health/ready` sur chacune des deux adresses du backend).
7. **Vérifier** : `/api/health` et `/api/health/ready` répondent 200, une connexion fonctionne (gestionnaire, locataire, administrateur), puis lancer à la main la tâche quotidienne (`/api/cron/daily`, avec `CRON_SECRET`) et lire son bilan.

---

## Règles à ne pas enfreindre

1. **Ne jamais lancer `npm run seed` sur la base de production** : il crée des comptes de démonstration. Le script refuse toute base non locale (`refusDeSeed` dans `backend/src/seed.ts`), parce que c'est arrivé.
2. **Ne jamais changer `PAYMENT_KEYS_ENCRYPTION_KEY`** une fois des comptes enregistrés, ni `TOTP_ENCRYPTION_KEY` hors perte ou fuite ([procédure](#remplacer-la-clé-clé-perdue-ou-soupçon-de-fuite)) : les données déjà chiffrées deviennent illisibles.
3. **Ne pas définir `PAYMENTS_DEMO_MODE` sur Vercel**, et laisser `RENT_ONLINE_PAYMENTS=false`.
4. **Ne pas renseigner `META_WHATSAPP_ACCESS_TOKEN` en production** tant que le canal n'est pas ouvert.
5. **`SUPABASE_SERVICE_ROLE_KEY` ouvre tout le projet** : jamais côté frontend, jamais dans un fichier ni un message.
6. **Garder la fonction à côté de la base** : `regions` de `backend/vercel.json` suit la région de Supabase.
7. **Ne pas retirer une colonne** avant d'avoir déployé le code qui ne la nomme plus.
8. **Le dépôt est public** : ses journaux et ses artefacts aussi. Toute copie de données y est chiffrée.

### Appliquer une variable d'environnement

Vercel ne lit une variable qu'au démarrage d'un **nouveau** déploiement, et « Redeploy » d'un commit déjà construit est **annulé** par l'`ignoreCommand` (« Ignored Build Step ») : l'ancienne valeur reste alors en service sans que rien ne le dise. Donc :

1. modifier la variable dans Vercel (type **« sensitive »** pour un secret, *Production* seule si les aperçus n'en ont pas besoin) ;
2. fusionner un commit qui touche le dossier du projet (`backend/` ou `frontend/`), même un commentaire de `.env.example` ;
3. vérifier que le déploiement de production est **READY**, et non CANCELED, sur ce commit.

---

## Étape 1 — Récupérer le projet

Clonez le dépôt GitHub `Apllication-Gestion-immobili-re-` (`git clone`). Il contient deux applications, `backend/` et `frontend/`, déployées comme deux projets Vercel. Il faut Node.js 22, un compte Supabase et un compte Vercel.

## Étape 2 — Créer le projet Supabase

### 2.1 Créer le projet

1. Allez sur [supabase.com](https://supabase.com) → **New Project**.
2. Choisissez une organisation, un nom (ex: `gestion-immo`), un mot de passe de base de données (notez-le précieusement), et une région proche de vos utilisateurs.
3. Attendez la fin du provisioning (~2 minutes).

### 2.2 Récupérer la chaîne de connexion à la base de données

1. **Project Settings → Database → Connection string**.
2. Sélectionnez l'onglet **Transaction pooler** (port **6543**) : il convient aux connexions courtes et nombreuses de Vercel, pas le mode direct (port 5432).
3. Copiez l'URL, remplacez `[YOUR-PASSWORD]` par le mot de passe choisi à l'étape précédente. Cette valeur ira dans `DATABASE_URL`.

### 2.3 Récupérer les clés API

**Project Settings → API** :
- `Project URL` → variable `SUPABASE_URL`
- `service_role` (⚠️ secret) → variable `SUPABASE_SERVICE_ROLE_KEY`

### 2.4 Créer les deux buckets de stockage

**Storage → New bucket**, à créer deux fois :

| Nom du bucket | Public ? | Contenu |
|---|---|---|
| `public-uploads` | ✅ Oui (cochez "Public bucket") | Photos des biens et des annonces, logo et tampon de l'agence |
| `private-uploads` | ❌ Non (laissez privé) | Pièces d'identité, photos d'incidents, documents, pièces des contrats, messages vocaux |

Aucune policy RLS supplémentaire n'est nécessaire : le backend utilise exclusivement la clé `service_role`, qui contourne les policies. Les fichiers du bucket privé ne sont jamais accessibles directement — le backend génère une URL signée à durée limitée à la demande (voir `GET /api/tenants/:id/id-document-url`).

### 2.5 Créer les tables

Dans `backend/.env` (copié depuis `.env.example`), renseignez `DATABASE_URL`, `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY`, puis :

```bash
cd backend
npm install
npm run db:push   # crée les tables dans votre base Supabase
```

⚠️ **Pas de `npm run seed` ici** (règle 1). Pour des données de démonstration, pointez `DATABASE_URL` sur une base `localhost`.

---

## Étape 3 — Déployer sur Vercel

Créez **deux projets Vercel** pointant vers le même dépôt, chacun avec son *Root Directory*.

### 3.1 Déployer le backend

1. [vercel.com](https://vercel.com) → **Add New → Project** → importez le dépôt, **Root Directory** : `backend`. Vercel détecte Express.
2. Renseignez les variables (*Project Settings → Environment Variables*) : reprenez `backend/.env.example`, expliqué dans la [référence](#référence-des-variables-denvironnement-par-thème). Au minimum :
   - `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, et les deux noms de bucket ;
   - `JWT_SECRET` : une vraie valeur aléatoire (`openssl rand -base64 48`). Trop courte, ou laissée au texte d'exemple, elle est signalée à chaque démarrage (« JWT_SECRET est faible »), car qui connaît le secret peut se fabriquer un accès administrateur. La changer déconnecte tout le monde ;
   - `CRON_SECRET` : aléatoire, 16 caractères au moins ; Vercel l'envoie dans l'en-tête `Authorization` ;
   - `ENABLE_INTERNAL_CRON=false` : ce sont les Cron Jobs de Vercel qui travaillent ;
   - les réglages SMTP ([Délivrabilité des e-mails](#délivrabilité-des-e-mails)) ;
   - `TOTP_ENCRYPTION_KEY` (`openssl rand -base64 32`) et `PAYMENT_KEYS_ENCRYPTION_KEY` (`openssl rand -hex 32`) : à générer une fois, et à garder dans un gestionnaire de mots de passe ;
   - `FRONTEND_URL` : à l'étape 3.3.
3. Déployez et notez l'adresse (ex. `https://gestion-immo-api.vercel.app`).
4. Dans *Project Settings → Cron Jobs*, vérifiez les deux tâches : `/api/cron/daily` (`0 8 * * *`, chaque jour à 08 h UTC) et `/api/cron/rent-due-reminders` (`0 8 1 * *`, le 1er du mois).

**Région.** `backend/vercel.json` fixe `"regions": ["cdg1"]` (Paris), à côté de la base Supabase (`eu-west-3`, Paris). Par défaut, Vercel utiliserait la Virginie (`iad1`) et chaque requête SQL traverserait l'Atlantique. Si la base change de région, changez `regions` (Francfort `fra1`, Londres `lhr1`, Dublin `dub1`…). Une seule région est voulue, car la base n'est qu'à Paris.

**Plans Vercel.** La production est sur le plan Pro. Le plan gratuit (Hobby) suffit aux deux tâches planifiées, mais il les limite à une exécution par jour, à une heure près, et n'accepte qu'une région.

### 3.2 Déployer le frontend

1. **Add New → Project** → même dépôt, **Root Directory** : `frontend`. Vercel détecte Vite.
2. `VITE_API_URL` = l'adresse du backend. **En production, un sous-domaine du site** (ex. `https://api.immoplatformpro.com`, à ajouter au projet backend dans *Settings → Domains*), pas l'adresse `*.vercel.app` : la session voyage dans un cookie, que Safari (donc tous les iPhone), la navigation privée, Firefox strict et Brave refusent s'il vient d'un autre domaine. La connexion semble alors réussir, puis renvoie à la page de connexion. Gardez `*.vercel.app` pour les aperçus (*Preview*).
3. Déployez et notez l'adresse.

### 3.3 Autoriser le frontend (CORS)

Dans le projet **backend**, mettez `FRONTEND_URL` à l'adresse du frontend, puis [appliquez la variable](#appliquer-une-variable-denvironnement) : un commit qui touche `backend/`, fusionné, et un déploiement **READY**. Un « Redeploy » seul est annulé (« Ignored Build Step »).

### 3.4 Quand Vercel construit, et quand il ne construit pas

Chaque `vercel.json` porte une `ignoreCommand` : si rien n'a changé dans le dossier depuis le dernier déploiement réussi de la branche, la construction est ignorée. Un commit qui ne touche que `frontend/` ne reconstruit donc pas le backend.

La première partie de la commande (`git cat-file -e …`) ne doit pas être retirée : après une fusion en squash, l'ancien commit peut manquer dans le clone, et `git diff` seul sortirait avec le code 128, que Vercel prend pour une erreur. Avec elle, la construction a lieu.

---

## Étape 4 — Vérifications après le déploiement

- `/api/health` et `/api/health/ready` répondent `{"status":"ok"}` ; la seconde interroge aussi la base.
- Une connexion fonctionne sur le frontend, avec un compte créé par l'inscription.
- **Le mode démo des paiements est absent** : connecté, `GET /api/payments/methods` ne liste pas `DEMO`. Pour essayer un paiement, utilisez le mode démo **en local**, ou les clés de test du prestataire (Stripe en mode test, `PAYDUNYA_MODE=test`).
- La tâche quotidienne se lance à la main (`interrompu: true` signale un reliquat, repris le lendemain) :
  ```bash
  curl -H "Authorization: Bearer VOTRE_CRON_SECRET" https://votre-backend.vercel.app/api/cron/daily
  ```
- Dans Supabase → Storage, l'image d'un bien arrive dans `public-uploads`, une photo d'incident dans `private-uploads`.

---

## Référence des variables d'environnement, par thème

`backend/.env.example` et `frontend/.env.example` sont la liste de référence commentée ; un test vérifie qu'elle suit le code et que ce guide cite chaque variable. Pour qu'un changement prenne effet : [Appliquer une variable](#appliquer-une-variable-denvironnement).

**Injectées par Vercel, à ne jamais définir à la main :** `VERCEL`, `VERCEL_ENV`, `VERCEL_PROJECT_PRODUCTION_URL`.

### Serveur et adresses (backend)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `PORT` | port d'écoute en local | `4000` ; sans effet sur Vercel |
| `NODE_ENV` | environnement d'exécution | `development` en local ; `production` sur un déploiement |
| `FRONTEND_URL` | adresse du frontend, autorisée par CORS | **obligatoire** en production |
| `PUBLIC_BACKEND_URL` | adresse publique du backend, pour les retours des prestataires de paiement | vide sur Vercel (`VERCEL_PROJECT_PRODUCTION_URL` fait l'affaire) |

### Base de données

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `DATABASE_URL` | chaîne de connexion Supabase, **Transaction pooler** (port 6543) | **obligatoire**, sensible |
| `DB_DELAI_REQUETE_MS` | délai au-delà duquel une requête est tenue pour bloquée | `15000` ; ne changer qu'en cas de besoin constaté |
| `DB_DELAI_TRANSACTION_MS` | idem pour une transaction entière | `120000` |
| `PREVIEW_DB_MIGRATIONS` | un aperçu Vercel met-il le schéma à jour ? | `false` ; `true` seulement si l'aperçu a **sa propre** base, jamais sur celle de production |

### Données de démonstration (local uniquement)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `SEED_ALLOW_REMOTE` | autorise `npm run seed` sur une base non locale | jamais sur la base de production (règle 1) |
| `SEED_PASSWORD` | mot de passe des comptes de démonstration | sans elle, un mot de passe aléatoire est généré et affiché une seule fois |

### Stockage de fichiers (Supabase)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `SUPABASE_URL` | adresse du projet Supabase | **obligatoire** |
| `SUPABASE_SERVICE_ROLE_KEY` | clé `service_role`, utilisée par le backend seul | **obligatoire**, sensible, jamais côté frontend |
| `SUPABASE_PUBLIC_BUCKET` | bucket public (photos de biens et d'annonces, logo et tampon de l'agence) | `public-uploads` |
| `SUPABASE_PRIVATE_BUCKET` | bucket privé (pièces d'identité, photos d'incidents, documents, messages vocaux) | `private-uploads` |

### Authentification et sécurité

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `JWT_SECRET` | signe les jetons de connexion | **obligatoire**, sensible, 32 caractères au minimum |
| `JWT_EXPIRES_IN` | durée de validité d'un jeton de connexion | `7d` |
| `TOTP_ENCRYPTION_KEY` | chiffre les secrets de double authentification | recommandée, sensible ; voir « Chiffrement du secret de double authentification » |
| `GOOGLE_CLIENT_ID` | connexion avec Google (gestionnaires) | vide : route désactivée ; doit correspondre à `VITE_GOOGLE_CLIENT_ID` |

### E-mail (SMTP)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | serveur d'envoi | voir « Délivrabilité des e-mails » ; le défaut du code (Gmail) ne convient qu'en local |
| `SMTP_USER` | boîte d'envoi | |
| `SMTP_APP_PASSWORD` | mot de passe **d'application** | sensible |
| `EMAIL_FROM` | expéditeur | même adresse que `SMTP_USER` |

### Rappels et tâches planifiées

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `CRON_SECRET` | authentifie les appels des tâches planifiées | **obligatoire**, sensible ; identique sur Vercel (que Vercel envoie en `Authorization`) |
| `ENABLE_INTERNAL_CRON` | planificateur interne `node-cron` | `false` sur Vercel (ce sont les Cron Jobs de `vercel.json` qui travaillent) |
| `REMINDER_CRON` | horaire du planificateur interne | `0 8 * * *` ; local seulement |
| `CRON_BUDGET_SECONDS` | temps qu'une tâche s'autorise avant de s'arrêter d'elle-même | `240` ; à garder sous la durée maximale de Vercel (`maxDuration`, 300 s par défaut) |
| `CRON_ENVOIS_PARALLELES` | envois (e-mail, WhatsApp) menés de front | `5` ; revenir à `1` si des envois échouent en rafale |
| `CRON_HEARTBEAT_URL` | signal envoyé quand la tâche quotidienne a tout réussi | vide : rien n'est envoyé ; voir « Alerte si la tâche quotidienne ne s'exécute plus » |
| `CONTRACT_REMINDER_DAYS` | jours avant la fin d'un bail pour prévenir le gestionnaire | `14` |
| `RENT_DUE_SOON_DAYS` | jours avant l'échéance pour le rappel « dernière minute » au locataire | `3` |
| `INSURANCE_REMINDER_DAYS` | jours avant l'échéance d'une assurance | `30` |
| `DOCUMENT_REMINDER_DAYS` | jours avant l'expiration d'un document rangé | `30` |

### Paiements

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | paiement par carte (abonnements des agences) | sensibles |
| `STRIPE_CURRENCIES` | devises que le paiement par carte accepte | `EUR` seul si absente ; n'ajouter que ce que votre compte Stripe accepte |
| `PAYDUNYA_MASTER_KEY`, `PAYDUNYA_PRIVATE_KEY`, `PAYDUNYA_PUBLIC_KEY`, `PAYDUNYA_TOKEN` | Orange Money, Wave, Free Money, MTN, carte (abonnements des agences) | sensibles |
| `PAYDUNYA_MODE` | `test` (bac à sable) ou `live` | `test` |
| `PAYDUNYA_STORE_NAME` | nom affiché sur la page PayDunya | `ImmoPlatform Pro` |
| `PAYDUNYA_CURRENCY` | devise du compte marchand PayDunya | `XOF` |
| `PAYMENTS_STORE_NAME` | nom affiché au payeur (Stripe **et** PayDunya) | prime sur `PAYDUNYA_STORE_NAME` |
| `PAYMENTS_DEMO_MODE` | paiements simulés, sans vraie transaction | **ne pas définir sur Vercel** : `true` y est ignoré et signalé |
| `RENT_ONLINE_PAYMENTS` | loyer payé en ligne par Stripe | laisser `false` |
| `PAYMENT_KEYS_ENCRYPTION_KEY` | chiffre les identifiants PayDunya de chaque agence | sensible, Production seulement ; **ne plus la changer** une fois des comptes enregistrés |

### WhatsApp (API Meta Cloud)

Sans `META_WHATSAPP_ACCESS_TOKEN` et `META_WHATSAPP_PHONE_NUMBER_ID`, l'envoi retombe sur une simulation : aucun message réel n'est envoyé.

**Canal pas encore ouvert.** L'ouverture est prévue avec les premiers clients payants (cible : environ 100) ; d'ici là, l'application le présente comme « à venir » et la règle 4 s'applique. L'ouverture se prépare avec le modèle de relance `META_WHATSAPP_TEMPLATE_OVERDUE` et l'avis d'échéance daté `META_WHATSAPP_TEMPLATE_RENT_DUE_DATED`, tous deux approuvés par Meta, puis un envoi d'essai vers un numéro de l'équipe.

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `META_WHATSAPP_ACCESS_TOKEN` | jeton permanent d'un « System User » (pas un jeton de test de 24 h) | sensible |
| `META_WHATSAPP_PHONE_NUMBER_ID` | identifiant du numéro expéditeur (pas le numéro lui-même) | |
| `META_WHATSAPP_TEMPLATE_RENT_DUE` | modèle approuvé de l'avis d'échéance (ancien, « le 5 » en dur) | obligatoire pour envoyer |
| `META_WHATSAPP_TEMPLATE_RENT_DUE_SOON` | modèle approuvé du rappel avant échéance | obligatoire pour envoyer |
| `META_WHATSAPP_TEMPLATE_RENT_DUE_DATED` | modèle de l'avis d'échéance avec la vraie date limite | remplace `META_WHATSAPP_TEMPLATE_RENT_DUE` quand il est renseigné |
| `META_WHATSAPP_TEMPLATE_OVERDUE` | modèle de relance d'un loyer impayé | vide : les relances partent par e-mail seulement |
| `META_WHATSAPP_TEMPLATE_LANGUAGE` | code langue déclaré chez Meta | `fr` |
| `META_WHATSAPP_COST_UTILITY_USD` | tarif d'un message « utility », pour estimer le coût affiché dans l'administration | `0.004` ; la facture de Meta fait foi |

### Suivi des erreurs (Sentry)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `SENTRY_DSN` | projet Sentry du backend | vide : Sentry désactivé |
| `VITE_SENTRY_DSN` | projet Sentry du frontend | vide : Sentry désactivé. Aussi désactivé pour les robots (aperçus de liens Facebook ou WhatsApp, moteurs de recherche, repérés par leur identifiant de navigateur, voir `frontend/src/utils/robots.ts`) : leurs erreurs de chargement ne sont pas celles d'un visiteur |

### Frontend (projet Vercel `frontend`)

| Variable | Rôle | Défaut / remarque |
|---|---|---|
| `VITE_API_URL` | adresse du backend | **obligatoire** ; en production, un sous-domaine du site (voir l'étape 3.2) |
| `VITE_GOOGLE_CLIENT_ID` | bouton « Se connecter avec Google » | vide : bouton masqué ; doit correspondre à `GOOGLE_CLIENT_ID` |
| `VITE_GA_MEASUREMENT_ID` | Google Analytics 4 (`G-XXXXXXXXXX`) | vide : désactivé ; chargé après consentement |
| `VITE_META_PIXEL_ID` | pixel Meta | vide : désactivé ; chargé après consentement |
| `VITE_LINKEDIN_PARTNER_ID` | LinkedIn Insight Tag | vide : désactivé ; chargé après consentement |

---

---

## Remboursements et litiges d'un abonnement

La plateforme réagit seule aux événements Stripe `charge.refunded` et `charge.dispute.created` : **gardez-les activés** sur le webhook (voir `backend/.env.example`).

| Événement | Abonnement Stripe | Accès de l'agence | Historique | Qui est prévenu |
|---|---|---|---|---|
| Remboursement **total** | résilié tout de suite | arrêté | « remboursé », retiré du total encaissé | Sentry, et le gestionnaire par e-mail |
| Remboursement **partiel** | inchangé | inchangé | inchangé | Sentry, et le gestionnaire par e-mail |
| **Litige** (contesté auprès de la banque) | résilié tout de suite | arrêté | « contesté » | Sentry **avec la date limite de réponse**, et le gestionnaire par e-mail (comment rétablir son accès) |
| Paiement qui n'est pas un abonnement (loyer) | sans objet | inchangé | inchangé | le gestionnaire par e-mail |

- **Pour rembourser et résilier** : dans Stripe, *Actions → Annuler l'abonnement → Immédiatement*, avec la case de remboursement.
- **En cas de litige, c'est à vous de répondre** dans le tableau de bord Stripe avant la date limite. Si vous gagnez, rétablissez l'accès depuis l'administration.
- Si le compte a payé plus récemment, son accès actuel est conservé et seul l'ancien paiement est marqué. Le gestionnaire ne reçoit alors pas l'e-mail d'accès suspendu.
- Un abonnement payé en une fois, sans renouvellement, suit les mêmes règles : le compte est retrouvé par la session de paiement, pas par le client Stripe.
- Si Stripe est injoignable pour la résiliation, le webhook répond en erreur et Stripe rejoue l'événement.

---

## Surveillance de la disponibilité

| Route | Ce qu'elle vérifie | Réponse |
|---|---|---|
| `/api/health` | la fonction démarre (elle ne touche pas la base) | `{"status":"ok"}` |
| `/api/health/ready` | la base répond à un `select 1` en moins de 3 s | `{"status":"ok"}` (200) ou `{"status":"degraded"}` (**503**) |

**Surveillez `/api/health/ready`** : `/api/health` resterait au vert avec une base injoignable. Le résultat est gardé 10 s par instance, donc une sonde ne peut pas mitrailler la base. La cause d'un 503 est dans les journaux Vercel (`[sante] La base ne répond pas : …`).

**Sonde UptimeRobot :** type **Keyword**, URL `https://votre-backend.vercel.app/api/health/ready`, mot-clé `"status":"ok"` (à signaler s'il est **absent**, sensible à la casse), intervalle 5 minutes, alerte par e-mail et notification Android. Les sondes partent d'Amérique du Nord : leurs temps de réponse sont plus longs que ceux d'un utilisateur à Dakar, c'est normal.

### Alerte si la tâche quotidienne ne s'exécute plus (battement de cœur)

Si la tâche quotidienne s'arrête ou échoue, le site reste au vert alors que les avis d'échéance et les relances ne partent plus. La tâche appelle donc l'adresse `CRON_HEARTBEAT_URL`, **seulement quand toutes ses étapes ont réussi** ; c'est l'absence de ce signal qui alerte. Sans la variable, rien n'est envoyé.

**Option A : Sentry (déjà en place pour les erreurs).**

1. Sentry → *Monitors* → *Cron* → créer un monitor : slug `cron-daily`, projet du backend, planification `0 8 * * *` en **UTC**, marge (*check-in margin*) de **180 minutes**, incident dès la première absence.
2. L'adresse se compose à partir de la `SENTRY_DSN` (`https://<clé>@<hôte>/<id du projet>`) : `https://<hôte>/api/<id du projet>/cron/cron-daily/<clé>/?status=ok`.
3. Le monitor reste en « Waiting for first Check-in », sans détecter d'absence, jusqu'au premier passage réussi.

**Option B : UptimeRobot (offre payante).** *Add new monitor* → type **Heartbeat**, intervalle 24 h avec 2 à 3 h de marge. UptimeRobot donne une adresse `https://heartbeat.uptimerobot.com/…`.

**Dans les deux cas**, posez l'adresse dans `CRON_HEARTBEAT_URL` (projet backend, **sensitive**, *Production* seulement, sans quoi chaque aperçu signalerait à la place de la production), puis [appliquez la variable](#appliquer-une-variable-denvironnement). Contrôle : lancez `/api/cron/daily` à la main ; le monitor passe à « OK » (Sentry) ou « Up » (UptimeRobot) dans la minute.

## Sauvegarde et restauration

Le plan gratuit de Supabase **ne fait aucune sauvegarde automatique**. Le workflow `.github/workflows/sauvegarde.yml` y supplée : chaque jour (programmé à 02 h 43 UTC, lancé en pratique plusieurs heures plus tard selon la charge de GitHub), il copie la base (schéma `public`, celui de l'application), **chiffre** la copie, **prouve qu'elle se restaure** (dans un PostgreSQL jetable, avec le nombre de lignes de chaque table dans le résumé du run), puis la dépose comme artefact du run, conservé 30 jours. Un échec ouvre un ticket.

Dans la foulée, le même workflow copie les **fichiers déposés** (espaces de stockage `public-uploads` et `private-uploads` : photos d'incident, justificatifs, pièces), les **chiffre avec la même phrase de passe**, les déchiffre à blanc pour comparer chaque fichier à son empreinte, et les dépose comme second artefact, `sauvegarde-fichiers`, conservé 30 jours. **Le dépôt est public** : les artefacts d'un dépôt public sont téléchargeables par tout utilisateur de GitHub, d'où ce chiffrement, indispensable pour les pièces privées.

> Le vrai filet est le plan **Pro** de Supabase (sauvegardes quotidiennes conservées 7 jours, retour à un instant donné en option). À prévoir dès le premier client payant ; cette sauvegarde reste utile en complément, car elle vit hors de Supabase.

### Mise en place (une seule fois)

1. **Adresse de connexion.** Dans Supabase → *Connect*, choisissez **Session pooler** (port **5432** du serveur `…pooler.supabase.com`, utilisateur `postgres.<réf-du-projet>`), copiez l'adresse et remplacez `[YOUR-PASSWORD]` par le mot de passe de la base. Ni la connexion directe (`db.<réf>.supabase.co`, en IPv6 seulement : les machines de GitHub n'y accèdent pas), ni le **Transaction pooler** (port 6543, celui du backend sur Vercel : il ne convient pas à `pg_dump`) ne marchent ici.
   **Écrivez l'adresse sans crochets** (remplacez `[YOUR-PASSWORD]` tout entier) et avec **un seul `@`**, celui qui précède le nom du serveur : un `@` dans le mot de passe s'écrit `%40` (`#` → `%23`, `/` → `%2F`, `:` → `%3A`), ou choisissez un mot de passe en lettres et chiffres. Le script vérifie cette forme avant de lancer la copie et dit quoi corriger sans jamais citer un morceau de l'adresse : le journal d'un dépôt public est lisible par tous. Pour ne pas utiliser le mot de passe du projet, créez un rôle de lecture dédié (`create role sauvegarde … bypassrls`, puis `grant select`) : les tables ont la sécurité par ligne, d'où `bypassrls`.
2. **Deux secrets** dans GitHub → *Settings → Secrets and variables → Actions → New repository secret* :
   - `SUPABASE_DB_URL` : l'adresse de l'étape 1 ;
   - `BACKUP_PASSPHRASE` : une phrase de passe longue et aléatoire (`openssl rand -base64 32`). **Gardez-la aussi dans un gestionnaire de mots de passe, hors de GitHub** : GitHub ne la réaffiche jamais, et sans elle les copies sont illisibles.
   Pour la copie des **fichiers**, deux secrets de plus (sans eux, cette partie est sautée avec un avertissement visible sur le run, la copie de la base n'en dépend pas) :
   - `SUPABASE_URL` : l'adresse du projet, de la forme `https://<référence>.supabase.co` (Supabase → *Project Settings → API*) ;
   - `SUPABASE_SERVICE_ROLE_KEY` : une clé à droits complets, sur la même page (*Project Settings → API Keys*). Deux formes sont acceptées : la clé **secrète** `sb_secret_…` (onglet principal, celle à préférer : elle n'est pas concernée par le retrait des clés « legacy » annoncé pour début 2027) ou la clé `service_role` (`eyJ…`, derrière « View legacy API keys »). **Elle ouvre tout le projet** : ne la collez que dans ce secret GitHub (masqué dans les journaux, jamais transmis aux pull requests venues d'un fork), jamais dans un fichier ni un message. Si vous la régénérez ou la supprimez dans Supabase, mettez le secret à jour ici, sinon la copie des fichiers est sautée (avertissement sur le run).
3. **Premier essai.** *Actions → Sauvegarde de la base → Run workflow* (il couvre aussi les fichiers). Le run doit être vert, avec les artefacts `sauvegarde-base` et `sauvegarde-fichiers`, et, dans le résumé, la liste des tables et de leurs lignes puis le tableau des fichiers par espace. Un run vert **sans** artefact `sauvegarde-fichiers` et avec un avertissement « secrets manquants » signifie que `SUPABASE_URL` ou `SUPABASE_SERVICE_ROLE_KEY` est absent ou vide (vérifiez qu'ils sont dans *Repository secrets*, pas dans *Environment secrets*).

### Restaurer (cas réel)

1. Téléchargez l'artefact du run voulu (*Actions →* le run *→ Artifacts*) et décompressez-le : un fichier `immoplatform-AAAAMMJJ-HHMMSS.dump.gpg` et son `.sha256`.
2. Créez un **projet Supabase neuf** (ou une base vide) ; installez les clients PostgreSQL 17 et `gpg`.
3. Lancez, depuis ce dépôt :
   ```bash
   RESTORE_DATABASE_URL="postgresql://…adresse de la base VIDE…" \
   BACKUP_PASSPHRASE="…" \
   backend/scripts/sauvegarde/verifier-sauvegarde.sh immoplatform-AAAAMMJJ-HHMMSS.dump.gpg
   ```
   Le script contrôle l'empreinte, refuse une base qui n'est pas vide (et la base sauvegardée, si vous ajoutez `DATABASE_URL`), restaure **tout ou rien**, puis affiche le nombre de lignes de chaque table.
4. Faites pointer `DATABASE_URL` du backend (Vercel) vers la nouvelle base, [appliquez la variable](#appliquer-une-variable-denvironnement), puis vérifiez `/api/health` et une connexion.

Pour simplement lire une copie : `gpg --decrypt immoplatform-….dump.gpg > base.dump`, puis `pg_restore --list base.dump`.

### Restaurer les fichiers déposés

1. Téléchargez l'artefact `sauvegarde-fichiers` du run voulu : un fichier `immoplatform-fichiers-AAAAMMJJ-HHMMSS.tar.gpg` et son `.sha256`.
2. Depuis ce dépôt, avec `gpg` et `tar` installés :
   ```bash
   BACKUP_PASSPHRASE="…" \
   backend/scripts/sauvegarde/verifier-fichiers.sh immoplatform-fichiers-AAAAMMJJ-HHMMSS.tar.gpg ./fichiers-restaures
   ```
   Le script contrôle l'empreinte, déchiffre, compare **chaque fichier à son empreinte** (aucun fichier en plus ni en moins), puis dépose les fichiers dans un dossier vide : `./fichiers-restaures/public-uploads/…` et `./fichiers-restaures/private-uploads/…`.
3. Remettez-les dans les deux espaces de stockage du projet neuf (Supabase → *Storage*, glisser-déposer du dossier, ou la commande `supabase storage cp`), en gardant les mêmes chemins : l'application retrouve un fichier par son chemin.

À la main, sans le script : `gpg --decrypt immoplatform-fichiers-….tar.gpg > fichiers.tar`, puis `tar -xf fichiers.tar`.

### Limites de cette sauvegarde

- **Plus de 10 Mo de fichiers déposés** : la copie reprend tout chaque jour ; au-dessus de **10 Mo** (réglable par `FICHIERS_TAILLE_MAX_OCTETS`), le script s'arrête et un ticket s'ouvre. Il faut alors passer à une copie incrémentale vers un stockage externe.
- **Jusqu'à 24 h de données** peuvent être perdues (une copie par jour), et **jusqu'à environ 32 h au pire**, à cause du retard variable de GitHub.
- La copie est dans **le même compte GitHub** que le code : elle protège d'une erreur sur la base, pas de la perte du compte. Téléchargez-en une de temps en temps, ailleurs.
- Le quota d'artefacts de GitHub est limité (500 Mo en plan gratuit) : à quelques Mo par copie, 30 jours tiennent largement ; à surveiller si la base grossit (sinon, réduire `retention-days`). Les copies de fichiers comptent dans le même quota.
- Le workflow rejoue à chaque copie une restauration à blanc, mais un **essai complet dans un projet Supabase neuf**, une fois par trimestre, reste la seule preuve de bout en bout (adresse du backend comprise).

## Migrations destructives (retrait d'une colonne)

Le schéma de production évolue par ajouts, au démarrage (`initDb`). Retirer une colonne ne se fait **jamais** automatiquement : le script SQL correspondant est rangé dans `backend/migrations/` et se joue à la main, dans cet ordre :

1. déployer d'abord le code qui ne nomme plus la colonne (Drizzle nomme chaque colonne déclarée : une colonne retirée trop tôt fait échouer toutes les requêtes de l'ancien code) ;
2. vérifier le déploiement (`/api/health`, aucune erreur d'exécution) ;
3. vérifier la fraîcheur de la dernière sauvegarde (voir ci-dessous) : la suppression est irréversible ;
4. jouer le script (il est idempotent et transactionnel).

Premier cas, **déjà joué en production** : `migrations/2026-11-26-supprimer-iban-bic.sql` (colonnes `iban` et `bic` des tables `owners`, `agency_settings` et `platform_settings`, inutilisées depuis le retrait du virement bancaire).

## Chiffrement du secret de double authentification

Le secret TOTP de chaque compte (`users.totp_secret`) est chiffré en base (AES-256-GCM) avec la clé `TOTP_ENCRYPTION_KEY`. Sans cela, quiconque lit la base pourrait calculer les codes à 6 chiffres du compte, dont celui de l'administrateur.

1. Générez la clé : `openssl rand -base64 32`. Sous Windows PowerShell, où `openssl` n'existe pas : `$o = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($o); [Convert]::ToBase64String($o)` (une ligne de 44 caractères terminée par `=`).
2. Ajoutez-la dans Vercel (Settings → Environment Variables), nom `TOTP_ENCRYPTION_KEY`, **type « sensitive »**, pour Production, puis [appliquez la variable](#appliquer-une-variable-denvironnement).
3. **Conservez-la dans un gestionnaire de mots de passe, hors de GitHub.** Elle est distincte de `JWT_SECRET` : changer l'un ne rend pas l'autre illisible. Sans la clé, un secret chiffré est irrécupérable : suivez « Remplacer la clé ».

### Remplacer la clé (clé perdue, ou soupçon de fuite)

À ne faire que dans ces deux cas : les secrets déjà chiffrés avec l'ancienne clé deviennent illisibles. Dans l'état actuel, un seul compte est concerné (l'administrateur) ; vérifiez avec `select role, count(*) filter (where totp_secret like 'v1:%') from users group by role`.

1. Rangez la nouvelle clé dans le gestionnaire de mots de passe, puis **remplacez la valeur** de `TOTP_ENCRYPTION_KEY` sur Vercel (Sensitive, Production).
2. **[Appliquez la variable](#appliquer-une-variable-denvironnement)** : tant que le nouveau déploiement n'est pas READY, l'ancienne clé reste en service.
3. **Alors seulement**, remettez à zéro la double authentification de l'administrateur : `npm run reset-admin-2fa` (voir plus bas), ou, depuis l'éditeur SQL de Supabase, la même requête qui efface `totp_secret`, `totp_enabled_at`, `totp_backup_codes_hash`, `totp_last_used_step` et ajoute 1 à `token_version` pour le compte `ADMIN`. Si vous la faites AVANT le déploiement, une connexion de l'administrateur entre-temps rechiffrerait son secret avec l'ancienne clé.
4. Connectez-vous : l'administration impose de réactiver la double authentification (secret chiffré avec la nouvelle clé, nouveaux codes de secours à ranger, un par ligne, dans le gestionnaire de mots de passe). Contrôle en lecture seule : le compte a `totp_secret like 'v1:%'`.

Tant que la clé est absente, les secrets restent en clair et le démarrage le signale en production (journal et Sentry : « TOTP_ENCRYPTION_KEY est absente »). Les secrets déjà en clair restent lisibles, et sont chiffrés à la première connexion réussie du compte après la pose de la clé.

## Administrateur : retrouver l'accès après la perte du téléphone

L'espace d'administration **exige la double authentification** : un compte administrateur qui ne l'a pas activée se connecte, mais voit un seul écran qui lui demande de l'activer. Sur le site, la désactiver exige un code ; un administrateur qui a perdu son téléphone **et** ses codes de secours ne peut donc pas se rattraper seul. Il n'existe volontairement **aucune route web** pour cela (elle deviendrait la porte dérobée d'une protection censée résister à un mot de passe volé) : la remise à zéro se fait en ligne de commande, avec l'accès à la base de production.

```
cd backend
DATABASE_URL="<chaîne de connexion de production>" npm run reset-admin-2fa -- admin@immoplatformpro.com
```

Elle efface le secret et les codes de secours du compte, **révoque ses sessions ouvertes**, et inscrit l'action au journal d'audit de l'administration (`admin.two_factor_reset`). Le mot de passe est conservé : à sa prochaine connexion, l'administrateur doit réactiver la double authentification, et reçoit de nouveaux codes de secours — à ranger, cette fois, dans un gestionnaire de mots de passe. La commande refuse un compte qui n'est pas administrateur (pour un gestionnaire, passez par la requête SQL décrite ci-dessus).

Si le mot de passe est lui aussi perdu, `npm run create-admin -- <email> "<nouveau mot de passe>"` le remplace, puis `reset-admin-2fa` remet la double authentification à zéro.

## Délivrabilité des e-mails

L'application envoie ses e-mails (confirmation d'adresse, mot de passe oublié, invitations, avis d'échéance, quittances, relances) par SMTP, avec l'expéditeur `EMAIL_FROM`. Pour qu'ils arrivent en boîte de réception et non en courrier indésirable, **le serveur d'envoi doit correspondre au domaine de l'expéditeur** :

| Réglage | Valeur attendue (exemple Zoho Mail, domaine `immoplatformpro.com`) |
|---|---|
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | `smtp.zoho.com` (ou `smtp.zoho.eu`) / `465` / `true` |
| `SMTP_USER` | l'adresse de la boîte, par exemple `contact@immoplatformpro.com` |
| `SMTP_APP_PASSWORD` | un **mot de passe d'application** Zoho (pas celui du compte) |
| `EMAIL_FROM` | la **même adresse** que `SMTP_USER`, par exemple `ImmoPlatform Pro <contact@immoplatformpro.com>` |
| SPF (TXT sur le domaine) | `v=spf1 include:zohomail.com ~all` |
| DKIM (TXT `zmail._domainkey`) | la clé fournie par Zoho (Mail Admin → Domaines → DKIM) |
| DMARC (TXT `_dmarc`) | `v=DMARC1; p=none; rua=mailto:<votre adresse>` pour observer, puis `p=quarantine` quand tout passe |

Le défaut du code (`smtp.gmail.com`) ne convient **pas** à un expéditeur en `@votre-domaine` : Gmail signe au nom de `gmail.com`, donc SPF et DKIM ne correspondent pas au domaine de l'expéditeur.

**Vérifier, après tout changement de ces réglages :**
1. Déclenchez un vrai « mot de passe oublié » vers une adresse Gmail ou Outlook à vous.
2. Ouvrez le message → menu ⋮ → **Afficher l'original** (Gmail). Les trois lignes doivent être : `spf=pass`, `dkim=pass`, `dmarc=pass`.
3. Le message doit arriver en boîte de réception, pas en courrier indésirable.

**Si l'envoi échoue en production**, l'application ne s'arrête pas (un SMTP en panne ne doit pas bloquer un encaissement), mais elle **émet une alerte Sentry** « Échec d'envoi d'e-mail (SMTP) : <code> », au plus une par cause et par dix minutes, avec le code d'erreur, l'hôte SMTP et le domaine de l'expéditeur (jamais le destinataire ni le sujet). Causes fréquentes : `EAUTH` (identifiant ou mot de passe d'application refusé, ou hôte qui ne correspond pas aux identifiants), `ECONNECTION` / `ETIMEDOUT` (hôte ou port faux), `EENVELOPE` avec le code 553 (expéditeur non autorisé pour ce compte).

## Dépannage : des requêtes qui ne reviennent jamais

**Symptôme :** une page affiche « Le serveur met trop de temps à répondre », les journaux Vercel montrent
`Vercel Runtime Timeout Error: Task timed out after 300 seconds`, et côté base une connexion de l'application
(`application_name = Supavisor`) reste `active` avec `wait_event = ClientRead` pendant des minutes :

```sql
select pid, state, wait_event, extract(epoch from now() - xact_start)::int as secondes, left(query, 80)
from pg_stat_activity
where application_name = 'Supavisor' and state = 'active' and wait_event = 'ClientRead';
```

**Cause :** `postgres-js` envoie en parallèle (« pipeline ») plusieurs requêtes sur une même connexion ; derrière
le pooler Supabase en mode transaction (port 6543), les octets des requêtes pipelinées au-delà de la première ne
sont jamais transmis, et toutes les requêtes en file sur cette connexion attendent à jamais. Voir
[porsager/postgres#970](https://github.com/porsager/postgres/issues/970) et la page de la documentation Supabase
« Troubleshooting CONNECT_TIMEOUT or hanging queries in Serverless Functions ».

**Ce que fait le code :** `backend/src/db/clientSerialise.ts` exécute les requêtes **une par une** (une transaction
garde la file pour toute sa durée) et, si une requête ne revient pas dans les 15 s, l'abandonne avec une erreur
claire et **recrée la connexion** ; la requête suivante repart sur une connexion neuve. Un `[db] Connexion
recréée : …` dans les journaux signale chaque recyclage.

**Réglages facultatifs :** `DB_DELAI_REQUETE_MS` et `DB_DELAI_TRANSACTION_MS` ([référence](#base-de-données)).

Ne pas régler `max_pipeline: 0` sur `postgres-js` à la place : cela casse `sql.begin`, donc toutes les transactions.

## Ce que règle la configuration du dépôt

**Tâches planifiées** (`backend/vercel.json`, protégées par `CRON_SECRET`) :

- `GET /api/cron/daily`, chaque jour à 08 h UTC, enchaîne dix étapes isolées les unes des autres : passage en retard des factures échues, purge des données périmées de la plateforme, rappels de fin de bail, rappels avant échéance, relances des impayés, facturation du mois et avis d'échéance, dépenses récurrentes, rappels d'assurance, documents arrivant à expiration, e-mails de fin d'essai ou d'abonnement.
- `GET /api/cron/rent-due-reminders`, le 1er du mois, refait la facturation du mois et l'avis d'échéance. Aucun double envoi : une facture déjà traitée porte son `reminderSentAt`. Un avis automatique ne part jamais après l'échéance du loyer : si l'envoi du 1er a échoué et que l'échéance est passée, c'est à l'agence de l'envoyer depuis ses factures.
- En local, `node-cron` les remplace (`ENABLE_INTERNAL_CRON=true`). D'autres routes, comme `/api/cron/contract-reminders`, existent pour un lancement à la main ; Vercel ne les appelle pas.

**Fichiers déposés** : tout passe par `backend/src/services/storage.service.ts`, jamais par le disque. Ceux du bucket privé sont servis par une URL signée à durée limitée. Un appel au stockage est interrompu au bout de 30 s, pour ne pas bloquer la fonction jusqu'à sa limite de 300 s.

**Frontend** (`frontend/vercel.json`) :

- réécriture vers l'application, pour qu'un lien direct ou un rechargement fonctionne ;
- `/sitemap-annonces.xml` renvoie au plan de site des annonces, servi par le backend ;
- en-têtes de sécurité : `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Content-Security-Policy` (appliquée) et `Content-Security-Policy-Report-Only` (observe et envoie les violations à `/api/csp-report`) ;
- cache d'un an, `immutable`, sur `/assets/`, dont les noms changent à chaque construction.

Si le backend change d'adresse, mettez à jour la réécriture du plan de site, ainsi que `report-uri` et `connect-src`.
