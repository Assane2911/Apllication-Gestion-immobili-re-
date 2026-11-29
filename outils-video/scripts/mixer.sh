#!/bin/bash
# Mixe une voix off et une musique en une seule bande-son, prête pour les réseaux sociaux.
#
# Usage : ./mixer.sh voix.m4a musique.mp3 duree_totale sortie.mp3 [extraits_musique]
#   duree_totale      : durée finale en secondes (= this.total de l'artboard)
#   extraits_musique  : passages énergiques de la musique à enchaîner, ex. "0:36.6,53:70"
#                       (défaut : la musique depuis le début). Raccords en fondu de 0,6 s.
#
# Ce que fait le mixage :
#   - musique à -10 dB (volume 0.32), qui baisse encore automatiquement sous la voix
#     (compression « sidechain ») et remonte dans les pauses ;
#   - voix légèrement renforcée (+3,5 dB) ;
#   - fondu de sortie de 1,4 s sur la musique ;
#   - niveau final normalisé à -14 LUFS (standard Instagram / TikTok / YouTube).
#
# Pour ajouter des respirations dans la voix (scènes trop courtes), découper la voix avec
# atrim + adelay avant ce script, comme dans le README (section « Allonger une scène »).
set -e
voix="$1"; musique="$2"; total="$3"; sortie="$4"; extraits="${5:-0:999}"
[ -n "$sortie" ] || { echo "Usage : $0 voix musique duree_totale sortie.mp3 [extraits]"; exit 1; }
fade_start=$(python3 -c "print(max(0, $total - 1.4))")

IFS=',' read -ra parts <<< "$extraits"
filt=""; labels=""; i=0
for p in "${parts[@]}"; do
  a="${p%%:*}"; b="${p##*:}"
  filt+="[1:a]aresample=48000,atrim=${a}:${b},asetpts=PTS-STARTPTS[m$i];"
  labels+="[m$i]"; i=$((i+1))
done
if [ $i -gt 1 ]; then
  chain="[m0]"; for ((k=1; k<i; k++)); do filt+="${chain}[m$k]acrossfade=d=0.6:c1=tri:c2=tri[x$k];"; chain="[x$k]"; done
else chain="[m0]"; fi

ffmpeg -loglevel error -y -i "$voix" -i "$musique" -filter_complex "\
[0:a]aresample=48000,volume=1.5,apad=whole_dur=${total},atrim=0:${total},asplit=2[v][key];\
${filt}${chain}atrim=0:${total},asetpts=PTS-STARTPTS,afade=t=out:st=${fade_start}:d=1.4,volume=0.32[m];\
[m][key]sidechaincompress=threshold=0.02:ratio=6:attack=15:release=350[md];\
[v][md]amix=inputs=2:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[out]" \
  -map "[out]" -c:a libmp3lame -b:a 192k "$sortie"
echo "Bande-son : $sortie ($(ffprobe -v error -show_entries format=duration -of csv=p=0 "$sortie") s)"
