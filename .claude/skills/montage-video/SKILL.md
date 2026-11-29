---
name: montage-video
description: Créer une vidéo de présentation ou promotionnelle animée (ImmoPlatform Pro ou autre produit) avec voix off et musique, puis l'exporter en MP4 vertical, paysage, carré ou 4K. Utiliser quand on demande une vidéo, un spot, une pub, une démo animée, un Reel ou une vidéo pour les réseaux sociaux.
---

# Montage vidéo animée avec voix off

Suivre la méthode documentée dans `outils-video/README.md` (à lire en entier avant de
commencer) et réutiliser les scripts de `outils-video/scripts/` plutôt que d'en réécrire.

## Déroulé

1. **Scénario** : une phrase de voix courte par scène (3 à 5 s), 40 à 50 s au total.
   Vertical : problème → révélation → fonctionnalités → confiance → appel à l'action.
   Uniquement des fonctionnalités réelles de l'application ; aucun chiffre ni témoignage inventé.
2. **Scènes** : artifact de type Design, un artboard par format. Partir des sources de
   `outils-video/exemple-immoplatform/sources/` (charte, animations, personnage, bulles,
   logique de lecture calée sur la piste audio).
3. **Voix** : l'utilisateur la génère dans Clipchamp (Denise, Gaieté, ×1,1) et l'envoie.
   Ne pas réutiliser la voix ou la musique d'une publicité tierce (droits d'auteur).
4. **Calage** : `detecter-phrases.sh`, scènes 0,3 s avant chaque phrase ; allonger avec des
   silences les scènes trop courtes pour leurs animations.
5. **Mixage** : `mixer.sh` (musique Pixabay, passages énergiques, -14 LUFS), puis
   `piste-pour-artifact.sh` et `this.voiceUrl`.
6. **Vérification** : `integrer-images.py` puis `apercu-scenes.js` ; regarder chaque scène,
   corriger tout texte qui déborde ou se chevauche.
7. **Export** : `export-images.js` (facteur 1.5 Full HD, 3 pour la 4K), un export à la fois,
   en arrière-plan ; puis `assembler.sh` (`natif`, `carre-v`, `carre-p`).
8. Envoyer les MP4 à l'utilisateur et les ranger dans `videos/`.

## Points d'attention

- Répondre et écrire les textes à l'écran en français, sauf demande contraire.
- Monnaies : euros pour la France, francs CFA pour l'Afrique de l'Ouest.
- WhatsApp n'est pas encore disponible dans l'application : ne pas le mentionner.
- Images IA : retirer les fausses interfaces et les textes mal orthographiés (recadrage).
