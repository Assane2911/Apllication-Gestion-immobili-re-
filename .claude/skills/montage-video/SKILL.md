---
name: montage-video
description: Créer une vidéo de présentation ou promotionnelle animée (ImmoPlatform Pro ou autre produit) avec voix off et musique, puis l'exporter en MP4 vertical, paysage, carré ou 4K. Utiliser quand on demande une vidéo, un spot, une pub, une démo animée, un Reel ou une vidéo pour les réseaux sociaux.
---

# Montage vidéo animée avec voix off

Lire d'abord `outils-video/README.md` : il contient la méthode, les réglages et les commandes. Réutiliser les scripts de
`outils-video/scripts/` et les sources de `outils-video/exemple-immoplatform/`.

## À respecter

- **Rien d'inventé** : seulement des fonctions réelles, aucun chiffre client ni témoignage.
- **Droits d'auteur** : ne pas reprendre la voix ou la musique d'une publicité tierce.
- **WhatsApp** n'est pas encore disponible dans l'application : ne pas le mentionner.
- Textes en français sauf demande contraire. Euros pour la France, francs CFA pour l'Afrique de l'Ouest.
- Images générées : retirer les fausses interfaces et les textes mal orthographiés.

## Déroulé

1. Écrire le scénario : une phrase de voix par scène.
2. Monter les scènes dans un artifact de type Design, un artboard par format.
3. Donner le texte à l'utilisateur, qui génère la voix dans Clipchamp et l'envoie.
4. Caler les scènes sur la voix, puis mixer avec la musique.
5. Regarder chaque scène avec `apercu-scenes.js` ; corriger tout texte qui déborde ou se chevauche.
6. Exporter en arrière-plan, un export à la fois, puis assembler.
7. Envoyer les MP4 à l'utilisateur et les ranger dans `videos/`.
