#!/bin/bash
# Repère les phrases d'une voix off en détectant les silences entre elles.
# Usage : ./detecter-phrases.sh voix.m4a [seuil_dB] [duree_min_silence]
#   seuil_dB            : niveau sous lequel on considère un silence (défaut -38)
#   duree_min_silence   : durée minimale d'un silence en secondes (défaut 0.25)
# Affiche la durée totale, puis chaque silence « début-fin ».
# Les longs silences (~0,7 s et plus) séparent les phrases ; les courts sont des virgules.
# Chaque scène de la vidéo doit commencer environ 0,3 s avant le début de sa phrase.
set -e
f="$1"; seuil="${2:--38}"; duree="${3:-0.25}"
[ -f "$f" ] || { echo "Usage : $0 voix.m4a [seuil_dB] [duree_min]"; exit 1; }
echo "Durée totale : $(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f") s"
echo "Silences (début-fin, en secondes) :"
ffmpeg -i "$f" -af "silencedetect=noise=${seuil}dB:d=${duree}" -f null - 2>&1 \
  | grep -oE "silence_(start|end): [0-9.]+" | paste - - | awk '{printf "  %s-%s\n", $2, $4}'
