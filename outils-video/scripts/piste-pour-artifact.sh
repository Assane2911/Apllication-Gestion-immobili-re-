#!/bin/bash
# Emballe une bande-son (mp3) dans un MP4 minuscule (image noire 16x16), seul format audio
# accepté comme fichier hébergé par l'artifact. La page la lit ensuite avec new Audio(url).
# Usage : ./piste-pour-artifact.sh bande-son.mp3 sortie.mp4
set -e
[ -n "$2" ] || { echo "Usage : $0 bande-son.mp3 sortie.mp4"; exit 1; }
ffmpeg -loglevel error -y -f lavfi -i color=c=black:s=16x16:r=1 -i "$1" -map 0:v -map 1:a \
  -c:v libx264 -tune stillimage -pix_fmt yuv420p -c:a aac -b:a 192k -shortest -movflags +faststart "$2"
echo "Piste prête : $2"
