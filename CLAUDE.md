# ImmoPlatform Pro : consignes du projet

Gestion immobilière en ligne : `backend/` (Express, TypeScript, Drizzle, Postgres Supabase) et `frontend/` (React, Vite,
TypeScript), déployés comme deux projets Vercel. Le dépôt est **public** : rien de confidentiel dans un fichier, un commit ou
une PR.

## Règles essentielles

1. **Répondre en français**, en vouvoyant. Textes de l'application, commits et PR sont aussi en français.
2. **Aucun secret** : ne jamais demander, afficher ni committer une clé, un mot de passe ou un jeton. Dire où le poser
   (Vercel, GitHub), pas le faire passer par la conversation.
3. **Production en lecture seule** : toute écriture en base, tout changement de DNS, de variable Vercel ou de service externe
   demande un accord explicite. Des lectures en base, ne rapporter que des chiffres, jamais de noms ni d'e-mails.
4. **Petites PR, un sujet chacune.** Fusion en « squash » quand les 8 contrôles sont verts, sans conflit ni commentaire en
   attente. Suivre `.claude/skills/steward/SKILL.md`, surtout pour une mise à jour de dépendances.
5. **WhatsApp n'est pas ouvert aux clients** : le présenter comme « à venir », jamais comme disponible.

## Vérifier avant de pousser

`.github/workflows/ci.yml` fait foi. Lancer ce que la modification touche, et se fier au **code de sortie**, pas à la ligne de
résumé (`commande | head` renvoie le code de `head`).

| Dossier | Commandes |
|---|---|
| `backend/` | `npx tsc --noEmit -p tsconfig.json`, `npx vitest run <fichiers>`, `npm test` (long : trois tranches avec `--shard=1/3`…) |
| `backend/`, démarrage ou dépendances | `npm run build`, `node scripts/verifier-demarrage.js`, `node scripts/verifier-parcours.js` |
| `frontend/` | `npx tsc -b` (jamais `tsc --noEmit`, qui n'y vérifie rien), `npm test`, `npm run build`, `npm run lint` |

- Les tests du backend tournent sur une base en mémoire : ils ne touchent aucune vraie base et n'envoient rien.
- Un test ajouté pour un correctif doit échouer sans ce correctif.
- Dans la PR, dire ce qui a été vérifié et ce qui ne l'a pas été.

## Pièges connus

- **Schéma de la base** : `backend/src/db/schema.ts` et `backend/src/db/init.ts` se modifient ensemble (un test compare les
  deux). La production évolue par ajouts ; retirer une colonne suit `DEPLOYMENT.md`, « Migrations destructives ».
- **Traductions** : tout texte affiché existe en français, anglais, espagnol et portugais (`frontend/src/i18n/locales/`).
- **Variables d'environnement** : une nouvelle variable va dans `.env.example` et dans `DEPLOYMENT.md` (un test le vérifie).
  Sur Vercel, elle ne s'applique qu'à un nouveau déploiement ; « Redeploy » d'un commit inchangé est annulé.
- **Documentation** : des tests vérifient des passages de `README.md` et de `DEPLOYMENT.md`. Après une modification, lancer
  `npx vitest run src/config` (backend) et `npx vitest run src/depot-sauvegarde.test.ts` (frontend).

## Où trouver quoi

| Besoin | Fichier |
|---|---|
| Fonctions, démarrage en local, structure du code | `README.md` |
| Panne, déploiement, variables, sauvegarde, restauration | `DEPLOYMENT.md` |
| Mener une PR jusqu'à la fusion | `.claude/skills/steward/SKILL.md` |
| Produire une vidéo | `.claude/skills/montage-video/SKILL.md`, puis `outils-video/README.md` |
| Simuler la charge (jamais contre la production) | `backend/scripts/charge/README.md` |
