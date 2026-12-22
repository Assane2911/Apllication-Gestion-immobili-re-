# Méthode de montage vidéo ImmoPlatform Pro

La méthode qui a servi à produire les vidéos de présentation d'ImmoPlatform Pro
(dossier [`videos/`](../videos)), gardée pour les prochains montages : nouvelles
fonctionnalités, campagnes, tutoriels, autres produits.

Le principe : **la vidéo est une page web animée**, dessinée scène par scène, calée sur une
**voix off réelle**, puis **exportée image par image** en MP4 (Full HD, 4K, carré).

## Vue d'ensemble

| Étape | Outil | Résultat |
|---|---|---|
| 1. Scénario et texte de la voix | Claude | une phrase courte par scène |
| 2. Scènes animées | Artifact « Design » (fichiers `.dc.html`) | vidéo jouable dans le navigateur |
| 3. Personnage photoréaliste | Canva (génération d'image), export via un design | photos `perplexe.jpg`, `victoire.jpg` |
| 4. Voix off | Clipchamp (Windows, gratuit) : voix **Denise**, émotion **Gaieté**, rythme ×1,1 | fichier `.m4a` |
| 5. Musique | Pixabay Music (libre de droits) | fichier `.mp3` |
| 6. Calage des scènes sur la voix | `scripts/detecter-phrases.sh` | tableau `this.bounds` |
| 7. Mixage voix + musique | `scripts/mixer.sh` | bande-son `-14 LUFS` |
| 8. Export image par image | `scripts/export-images.js` | images JPEG à 30 i/s |
| 9. Assemblage MP4 | `scripts/assembler.sh` | MP4 vertical, paysage, carré, 4K |

## 1. Scénario

- **Une phrase de voix par scène**, 3 à 5 secondes chacune, 40 à 50 secondes au total.
- Vertical (réseaux sociaux) : commencer par **le problème** en questions courtes
  (« Vos loyers, encore sur un cahier ? »), puis **la révélation** du produit, puis une
  scène par fonctionnalité, une scène **confiance**, et l'**appel à l'action** final
  (« Essai gratuit 15 jours »).
- N'utiliser que des fonctionnalités réelles (vérifier dans le README de l'application et
  dans `frontend/src/i18n/locales/zones/fr/landing.ts`). Ne jamais inventer de chiffres
  clients ni de témoignages ; les montants affichés sont des exemples.
- Écrire « Immo Platform Pro » (en deux mots) dans le texte de la voix, pour que la synthèse
  vocale prononce bien le nom. À l'écran, on garde « ImmoPlatform Pro ».

## 2. Scènes animées (artboards `.dc.html`)

Les sources sont dans [`exemple-immoplatform/sources/`](exemple-immoplatform/sources) :
`Vertical.dc.html` (720 × 1280) et `Main.dc.html` (paysage 1280 × 720), plus `canvas.json`.

- Chaque scène est un bloc `<sc-if value="{{sN}}">`, affiché quand `sN` est vrai.
- Le script en bas de fichier fixe :
  - `this.total` : la durée totale (s) ;
  - `this.bounds` : l'instant de **fin** de chaque scène (s) ;
  - `this.voiceUrl` : la bande-son hébergée dans l'artifact (voir étape 7) ;
  - `this.lines` : le texte de chaque scène (secours : voix du navigateur si la piste ne se lance pas).
- Quand le son est activé, la vidéo **suit le temps de la piste audio** (`voice.currentTime`) :
  image et voix ne peuvent pas se décaler.
- Animations en CSS (`@keyframes` dans `<helmet>`) avec un délai par élément
  (`animation: fadeUp .5s 1.2s both`). Une scène de 3 s doit avoir terminé ses animations
  importantes vers 2 s : les bulles du personnage arrivent entre 1,4 et 2 s.
- Charte : bleu nuit `#0A2538` / `#0F3D5E`, orange `#D9480F` (petits textes orange sur fond
  foncé : `#F0763F`), sable `#F7F8F5`, polices **Archivo** et **DM Mono**, fond quadrillé
  « plan d'architecte », coins presque droits.

## 3. Personnage

- Généré dans Canva (`generate-image`), en partant de la même photo de référence pour garder
  le même visage : une version **perplexe** et une version **poings levés**.
- Le serveur d'images de Canva n'autorise que des miniatures : pour la pleine résolution,
  placer la photo dans un design Canva puis l'**exporter en PNG** (domaine
  `export-download.canva.com`, à autoriser dans l'environnement réseau).
- Recadrer en carré sur le visage (et les mains), puis l'afficher en **portrait rond** avec un
  liseré blanc et bleu, un **badge** (icône de la scène) et une **bulle** courte
  (« Trouvé ! », « Facile ! », « Rassuré ! »…).
- Retirer tout élément inventé par l'IA (fausse interface sur un écran, texte mal orthographié).

## 4 et 5. Voix off et musique

- **Clipchamp → Synthèse vocale** : Français (France), **Denise**, Advanced → émotion
  **Gaieté**, rythme ×1,1. Coller tout le texte, une phrase par ligne, avec une pause
  de 0,5 s entre les phrases (bouton « Ajouter une pause ») : ajoutée au silence naturel de fin
  de phrase, elle donne les 0,7 s attendus au calage (étape 6). Exporter.
- **Musique** : Pixabay Music, rechercher « upbeat corporate » ou « advertising ». Vérifier la
  licence (usage publicitaire, sans attribution).

## 6. Caler les scènes sur la voix

```bash
./scripts/detecter-phrases.sh voix.m4a
```

Les silences de 0,7 s et plus séparent les phrases. Chaque scène commence **0,3 s avant** sa
phrase : `this.bounds` contient le début de la scène suivante, c'est-à-dire la fin de la
scène courante. La dernière valeur (= `this.total`) laisse 1,5 à 2 s après la dernière phrase.

**Allonger une scène trop courte** : découper la voix et insérer un silence (que la musique
remplit) avec `atrim` + `adelay`, par exemple 1,2 s après la phrase qui se termine vers 12,6 s :

```bash
ffmpeg -i voix.m4a -filter_complex "[0:a]asplit=2[a][b];[a]atrim=0:12.6[a0];\
[b]atrim=12.6,asetpts=PTS-STARTPTS,adelay=1200:all=1[a1];[a0][a1]concat=n=2:v=0:a=1[o]" \
-map "[o]" voix-allongee.m4a
```

Puis relancer `detecter-phrases.sh` sur la voix allongée.

## 7. Mixage

```bash
./scripts/mixer.sh voix.m4a musique.mp3 44.6 bande-son.mp3 "0:36.6,53:63"
./scripts/piste-pour-artifact.sh bande-son.mp3 piste.mp4   # pour l'héberger dans l'artifact
```

Le 5ᵉ paramètre enchaîne les **passages énergiques** de la musique (ici 0 → 36,6 s, puis
53 → 63 s, en sautant le passage calme). La musique baisse automatiquement sous la voix.
Publier `piste.mp4` comme fichier hébergé de l'artifact, puis mettre son adresse dans
`this.voiceUrl`.

## 8 et 9. Export MP4

```bash
# images intégrées en data URI (les /_blob/... ne se chargent pas hors de l'artifact)
python3 scripts/integrer-images.py Vertical.dc.html /tmp/V.dc.html <id>=perplexe.jpg <id>=victoire.jpg

# contrôle rapide : une image (état final) par scène, et signalement des textes qui débordent
node scripts/apercu-scenes.js /tmp/V.dc.html 720 1280 14 /tmp/apercu_

# export image par image : facteur 1.5 = Full HD (1080x1920), facteur 3 = 4K (2160x3840)
node scripts/export-images.js /tmp/V.dc.html 720 1280 1.5 30 /tmp/images

# assemblage
./scripts/assembler.sh /tmp/images bande-son.mp3 video-verticale.mp4
node scripts/rendre-cadre.js exemple-immoplatform/sources/cadre-carre-vertical.html /tmp/cadre.png
./scripts/assembler.sh /tmp/images bande-son.mp3 video-carree.mp4 carre-v /tmp/cadre.png

# carré 4K (2160x2160) : images exportées avec le facteur 3, cadre rendu à l'échelle 2
node scripts/rendre-cadre.js exemple-immoplatform/sources/cadre-carre-vertical.html /tmp/cadre4k.png 1080 1080 2
./scripts/assembler.sh /tmp/images4k bande-son.mp3 video-carree-4k.mp4 carre-v /tmp/cadre4k.png 2160
```

Lancer **un export à la fois** (deux navigateurs en parallèle saturent la machine). Compter
environ 3 à 4 minutes par vidéo en Full HD et une dizaine de minutes en 4K.

## Prérequis

- Node.js et **Playwright** avec Chromium (`require('playwright')`)
- **ffmpeg** et **ffprobe**
- Python 3
- Réseau : Google Fonts ; pour Canva, `media.canva.com` et `export-download.canva.com`

## Contenu de l'exemple

| Dossier | Contenu |
|---|---|
| `exemple-immoplatform/sources/` | artboards `.dc.html`, `canvas.json`, cadres des versions carrées |
| `exemple-immoplatform/images/` | personnage perplexe et poings levés (640 × 640) |
| `exemple-immoplatform/audio/` | voix Denise (verticale et paysage) et bandes-son finales mixées |

La musique Pixabay d'origine n'est pas copiée ici : la retélécharger depuis Pixabay
(« lnplusmusic — advertising music ») si besoin.
