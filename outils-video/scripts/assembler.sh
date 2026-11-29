#!/bin/bash
# Assemble les images exportées (export-images.js) et la bande-son en MP4.
#
# Usage : ./assembler.sh dossier_images bande-son.mp3 sortie.mp4 [mode] [cadre.png] [taille_carre]
#   taille_carre : 1080 (défaut) ou 2160 pour un carré 4K (cadre rendu avec echelle 2)
#   mode :
#     natif      (défaut) garde la taille des images (ex. 1080x1920 avec un facteur 1.5,
#                2160x3840 en 4K avec un facteur 3)
#     carre-v    vidéo verticale centrée dans un carré 1080x1080, colonnes de marque
#                sur les côtés (cadre.png = rendu de cadre-carre-vertical.html)
#     carre-p    vidéo paysage centrée dans un carré 1080x1080, bandeaux en haut et en bas
#                (cadre.png = rendu de cadre-carre-paysage.html)
set -e
imgs="$1"; son="$2"; out="$3"; mode="${4:-natif}"; cadre="$5"; C="${6:-1080}"
# zone vidéo : 608/1080 du côté du carré, centrée (bandes de 236/1080 de chaque côté)
V=$(( C * 608 / 1080 )); M=$(( (C - V) / 2 ))
[ -n "$out" ] || { echo "Usage : $0 dossier_images bande-son.mp3 sortie.mp4 [natif|carre-v|carre-p] [cadre.png]"; exit 1; }
enc=(-c:v libx264 -preset medium -crf 18 -c:a aac -b:a 192k -shortest -movflags +faststart)
case "$mode" in
  natif)
    ffmpeg -loglevel error -y -framerate 30 -i "$imgs/f%05d.jpg" -i "$son" -pix_fmt yuv420p "${enc[@]}" "$out" ;;
  carre-v)
    ffmpeg -loglevel error -y -framerate 30 -i "$imgs/f%05d.jpg" -i "$cadre" -i "$son" -filter_complex \
      "color=c=#0A2538:s=${C}x${C}:r=30[bg];[0]scale=${V}:${C}:flags=lanczos[v];[bg][v]overlay=${M}:0:shortest=1[b];[b][1]overlay=0:0,format=yuv420p[o]" \
      -map "[o]" -map 2:a "${enc[@]}" "$out" ;;
  carre-p)
    ffmpeg -loglevel error -y -framerate 30 -i "$imgs/f%05d.jpg" -i "$cadre" -i "$son" -filter_complex \
      "color=c=#0A2538:s=${C}x${C}:r=30[bg];[0]scale=${C}:${V}:flags=lanczos[v];[bg][v]overlay=0:${M}:shortest=1[b];[b][1]overlay=0:0,format=yuv420p[o]" \
      -map "[o]" -map 2:a "${enc[@]}" "$out" ;;
  *) echo "Mode inconnu : $mode"; exit 1 ;;
esac
echo "$out : $(ffprobe -v error -show_entries format=duration,size -of csv=p=0 "$out") | $(ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 "$out")"
