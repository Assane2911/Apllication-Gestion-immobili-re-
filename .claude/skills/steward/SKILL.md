---
name: steward
description: Conventions du dépôt pour mener une pull request jusqu'à la fusion, en particulier les PR de dépendances (Dependabot) : vérifications à faire avant de fusionner, dont l'aperçu Vercel du backend.
---

# Mener une pull request jusqu'à la fusion

Dit quoi vérifier avant de fusionner. L'autorisation de fusionner vient du propriétaire du dépôt (`CLAUDE.md`), pas d'ici.

## Toute PR

1. Les 8 contrôles sont verts sur le dernier commit : Backend (types, types et tests, démarrage réel, trois tranches de
   tests), Frontend (construction et tests), Vercel Preview Comments.
2. Aucun conflit, aucun commentaire de relecture en attente.
3. Le texte de la PR dit ce qui a été vérifié et ce qui ne l'a pas été.

## PR de dépendances

**Une CI verte ne suffit pas** : elle démarre le serveur avec Node, pas avec le chargeur de Vercel. `pdfkit` 0.21 (PR 534)
passait la CI et faisait planter l'API au démarrage (`ERR_REQUIRE_ESM`).

**Si `backend/` change**, sur l'aperçu Vercel de la PR (projet `prj_mc2Fc7yAAZjCkf2cd4zI3mToWnkq`, équipe
`team_y8ydHqxYj62oWBkMgkhx86Xi`) :

1. l'aperçu est `READY` : en échec, ou « Ignored » alors que `backend/` change, il bloque la fusion ;
2. `/api/health/ready` de l'aperçu (pas de la production) répond 200 ;
3. aucune erreur d'exécution n'est signalée ;
4. si le chargement d'un module change (module ES, pilote de base, moteur de PDF), la route qui s'en sert répond aussi.

**Si seul `frontend/` change** : l'aperçu est `READY` et sa page d'accueil se charge.

**En cas d'échec** : ne pas fusionner, dire quelle vérification a échoué et, si la version est en cause, l'ajouter avec la
raison à `ignore` dans `.github/dependabot.yml`. Une version majeure est toujours une migration à part.

## Après la fusion

1. Le déploiement de production du commit est `READY`, sans erreur d'exécution.
2. Backend modifié : `https://api.immoplatformpro.com/api/health/ready` répond 200. Sinon, Vercel annule la construction du
   backend, et c'est normal.
3. Frontend modifié : la page d'accueil se charge.
4. Réaligner la branche de travail sur `main`.
