#!/usr/bin/env bash
#
# Déchiffre une copie produite par sauvegarder-fichiers.sh, la décompresse et PROUVE que chaque fichier est intact.
#
#   BACKUP_PASSPHRASE=...  verifier-fichiers.sh <copie.tar.gpg> [dossier-où-restaurer]
#
# Sans dossier, tout est fait dans un dossier jetable et rien ne reste : c'est la preuve que fait le workflow chaque
# nuit. Avec un dossier (qui doit être VIDE ou inexistant), les fichiers y sont déposés : ils sont à remettre ensuite dans
# les espaces de stockage d'un projet neuf (voir DEPLOYMENT.md, « Sauvegarde et restauration »).
#
# Garde-fous : l'empreinte de la copie est contrôlée avant tout déchiffrement quand le fichier `.sha256` est à côté ;
# chaque fichier est comparé à la liste d'empreintes de la copie, et aucun fichier ne peut figurer en plus ni en moins.
set -euo pipefail

echec() {
  echo "Erreur : $*" >&2
  exit 1
}

[[ -n "${BACKUP_PASSPHRASE:-}" ]] || echec "la variable BACKUP_PASSPHRASE (phrase de passe de chiffrement) est absente."
copie="${1:-}"
[[ -n "$copie" && -f "$copie" ]] || { echo "Usage : verifier-fichiers.sh <copie.tar.gpg> [dossier-où-restaurer]" >&2; exit 2; }
restauration="${2:-}"
if [[ -n "$restauration" && -d "$restauration" && -n "$(ls -A "$restauration")" ]]; then
  echec "le dossier de restauration n'est pas vide : refusé, rien ne doit être écrasé."
fi

travail="$(mktemp -d)"
trap 'rm -rf "${travail:?}"' EXIT

if [[ -f "$copie.sha256" ]]; then
  (cd "$(dirname "$copie")" && sha256sum --check --quiet "$(basename "$copie").sha256") >/dev/null 2>&1 \
    || echec "l'empreinte de la copie ne correspond pas : le fichier est abîmé ou modifié. Rien n'a été déchiffré."
fi

if ! printf '%s' "$BACKUP_PASSPHRASE" | gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 0 \
  --decrypt --output "$travail/fichiers.tar" "$copie" 2>"$travail/erreur-gpg.txt"; then
  echec "le déchiffrement a échoué (mauvaise phrase de passe, ou copie abîmée)."
fi

contenu="$travail/contenu"
mkdir -p "$contenu"
tar -xf "$travail/fichiers.tar" -C "$contenu" || echec "l'archive est illisible."
[[ -f "$contenu/MANIFEST.sha256" ]] || echec "la liste d'empreintes est absente de la copie."

# Une copie de 0 fichier a une liste vide, que sha256sum refuse de contrôler : il n'y a alors rien à comparer.
if [[ -s "$contenu/MANIFEST.sha256" ]]; then
  (cd "$contenu" && sha256sum --check --quiet MANIFEST.sha256) >/dev/null 2>&1 || echec "au moins un fichier ne correspond pas à son empreinte."
fi
attendus="$(wc -l <"$contenu/MANIFEST.sha256" | tr -d ' ')"
presents="$(cd "$contenu" && find fichiers -type f | wc -l | tr -d ' ')"
[[ "$attendus" == "$presents" ]] || echec "la copie contient $presents fichiers pour $attendus empreintes."

echo "| Espace | Fichiers | Octets |"
echo "| --- | ---: | ---: |"
for dossier in "$contenu"/fichiers/*/; do
  [[ -d "$dossier" ]] || continue
  espace="$(basename "$dossier")"
  nb="$(find "$dossier" -type f | wc -l | tr -d ' ')"
  octets="$(find "$dossier" -type f -printf '%s\n' | awk '{ s += $1 } END { printf "%d", s }')"
  echo "| $espace | $nb | $octets |"
done
echo
echo "Total : $presents fichiers, tous conformes à leur empreinte."

if [[ -n "$restauration" ]]; then
  mkdir -p "$restauration"
  cp -a "$contenu/fichiers/." "$restauration/"
  echo "Fichiers déposés dans le dossier de restauration."
fi
