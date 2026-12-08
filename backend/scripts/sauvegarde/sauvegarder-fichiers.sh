#!/usr/bin/env bash
#
# Sauvegarde chiffrée des FICHIERS déposés (espaces de stockage Supabase : public-uploads, private-uploads).
#
#   SUPABASE_URL=...  SUPABASE_SERVICE_ROLE_KEY=...  BACKUP_PASSPHRASE=...  sauvegarder-fichiers.sh <dossier-de-sortie>
#
# Écrit dans le dossier, sous un nom horodaté (UTC) :
#   immoplatform-fichiers-AAAAMMJJ-HHMMSS.tar.gpg         tous les fichiers + leur liste d'empreintes, chiffrés en AES-256
#   immoplatform-fichiers-AAAAMMJJ-HHMMSS.tar.gpg.sha256  l'empreinte de la copie, pour détecter un fichier abîmé
# et n'affiche, en dernière ligne, que le nom de la copie.
#
# Facultatif :
#   FICHIERS_BUCKETS             espaces à copier, séparés par des espaces (défaut : « public-uploads private-uploads »)
#   FICHIERS_TAILLE_MAX_OCTETS   plafond du poids total (défaut : 10 Mo = 10485760). Au-delà, le script s'ARRÊTE avec
#                                un message clair : chaque nuit recopie tout, il faut alors passer à une copie
#                                incrémentale vers un stockage externe (voir DEPLOYMENT.md).
#   FICHIERS_PAGE                nombre d'entrées demandées par page de liste (défaut : 1000)
#
# Le dépôt est PUBLIC : les fichiers privés (contrats, pièces d'identité) ne sortent jamais en clair, la copie est donc
# chiffrée avec la même phrase de passe que celle de la base. Aucune trace des commandes (pas de `set -x`), la clé de
# service passe par un fichier de configuration de curl (jamais en argument, visible dans la liste des processus) et la
# phrase de passe par un descripteur de fichier.
set -euo pipefail

echec() {
  echo "Erreur : $*" >&2
  exit 1
}

[[ -n "${SUPABASE_URL:-}" ]] || echec "la variable SUPABASE_URL (adresse du projet Supabase) est absente."
[[ -n "${SUPABASE_SERVICE_ROLE_KEY:-}" ]] || echec "la variable SUPABASE_SERVICE_ROLE_KEY (clé de service du projet) est absente."
[[ -n "${BACKUP_PASSPHRASE:-}" ]] || echec "la variable BACKUP_PASSPHRASE (phrase de passe de chiffrement) est absente."
sortie="${1:-}"
[[ -n "$sortie" && -d "$sortie" ]] || { echo "Usage : sauvegarder-fichiers.sh <dossier-de-sortie existant>" >&2; exit 2; }

url="${SUPABASE_URL%/}"
[[ "$url" =~ ^https?://[^/@[:space:]]+$ ]] || echec "SUPABASE_URL doit être de la forme https://<référence>.supabase.co (sans chemin)."
[[ "$SUPABASE_SERVICE_ROLE_KEY" =~ ^[A-Za-z0-9._-]+$ ]] || echec "la clé de service a une forme inattendue (lettres, chiffres, point, tiret et souligné seulement)."
buckets="${FICHIERS_BUCKETS:-public-uploads private-uploads}"
maximum="${FICHIERS_TAILLE_MAX_OCTETS:-10485760}"
page="${FICHIERS_PAGE:-1000}"
[[ "$maximum" =~ ^[0-9]+$ ]] || echec "FICHIERS_TAILLE_MAX_OCTETS doit être un nombre d'octets."
[[ "$page" =~ ^[1-9][0-9]*$ ]] || echec "FICHIERS_PAGE doit être un nombre entier positif."

umask 077
travail="$(mktemp -d)"
nom="immoplatform-fichiers-$(date -u +%Y%m%d-%H%M%S).tar.gpg"
termine=0
nettoyer() {
  rm -rf "${travail:?}"
  # Jamais de copie à moitié écrite laissée dans le dossier de sortie.
  if [[ "$termine" -ne 1 ]]; then rm -f "${sortie:?}/${nom:?}" "${sortie:?}/${nom:?}.sha256"; fi
}
trap nettoyer EXIT

entetes="$travail/entetes.conf"
printf 'header = "Authorization: Bearer %s"\nheader = "apikey: %s"\n' "$SUPABASE_SERVICE_ROLE_KEY" "$SUPABASE_SERVICE_ROLE_KEY" >"$entetes"

# Les entrées d'un dossier de l'espace : « chemin<TAB>taille » pour chaque fichier, en descendant dans les sous-dossiers.
# L'API renvoie un dossier avec `id` nul. Une page à la fois, jusqu'à une page incomplète.
lister() {
  local bucket="$1" prefixe="$2" decalage=0 corps reponse code recu dossiers d
  while :; do
    corps="$(jq -n --arg p "$prefixe" --argjson l "$page" --argjson o "$decalage" '{prefix: $p, limit: $l, offset: $o, sortBy: {column: "name", order: "asc"}}')"
    reponse="$(mktemp "$travail/liste.XXXXXX")"
    code="$(curl --silent --output "$reponse" --write-out '%{http_code}' --max-time 60 --config "$entetes" \
      -H 'Content-Type: application/json' -X POST --data "$corps" "$url/storage/v1/object/list/$bucket" || true)"
    [[ "$code" == "200" ]] || echec "la liste de l'espace « $bucket » a répondu HTTP ${code:-000} (clé de service ou adresse du projet incorrecte ?)."
    jq -e 'type == "array"' "$reponse" >/dev/null || echec "la liste de l'espace « $bucket » n'a pas la forme attendue."
    recu="$(jq 'length' "$reponse")"
    jq -r --arg p "$prefixe" '.[] | select(.id != null) | [(if $p == "" then .name else $p + "/" + .name end), ((.metadata.size // "") | tostring)] | @tsv' "$reponse"
    dossiers="$(jq -r --arg p "$prefixe" '.[] | select(.id == null) | (if $p == "" then .name else $p + "/" + .name end)' "$reponse")"
    rm -f "${reponse:?}"
    while IFS= read -r d; do
      if [[ -n "$d" ]]; then lister "$bucket" "$d"; fi
    done <<<"$dossiers"
    if (( recu < page )); then break; fi
    decalage=$((decalage + page))
  done
}

inventaire="$travail/inventaire.tsv"
: >"$inventaire"
for bucket in $buckets; do
  [[ "$bucket" =~ ^[A-Za-z0-9._-]+$ ]] || echec "nom d'espace de stockage invalide : « $bucket »."
  lister "$bucket" "" | while IFS=$'\t' read -r chemin taille; do
    printf '%s\t%s\t%s\n' "$bucket" "$chemin" "$taille"
  done >>"$inventaire"
done

total="$(awk -F'\t' '{ s += ($3 == "" ? 0 : $3) } END { printf "%d", s }' "$inventaire")"
nombre="$(wc -l <"$inventaire" | tr -d ' ')"
if [[ "$total" -gt "$maximum" ]]; then
  echec "les fichiers pèsent $total octets pour $nombre fichiers, au-dessus du plafond de $maximum octets : la copie quotidienne complète n'est plus raisonnable. Passez à une copie incrémentale vers un stockage externe (voir DEPLOYMENT.md, « Sauvegarde et restauration »). Rien n'a été sauvegardé."
fi

contenu="$travail/contenu"
mkdir -p "$contenu/fichiers"
while IFS=$'\t' read -r bucket chemin taille; do
  # Un nom d'objet ne doit jamais sortir du dossier de la copie.
  if [[ "$chemin" == /* || "$chemin" == *"/../"* || "$chemin" == "../"* || "$chemin" == *"/.." || "$chemin" == ".." ]]; then
    echec "chemin de fichier refusé (remonte dans l'arborescence) dans l'espace « $bucket »."
  fi
  destination="$contenu/fichiers/$bucket/$chemin"
  mkdir -p "$(dirname "$destination")"
  adresse="$url/storage/v1/object/authenticated/$bucket/$(jq -rn --arg c "$chemin" '$c | split("/") | map(@uri) | join("/")')"
  code="$(curl --silent --output "$destination" --write-out '%{http_code}' --max-time 300 --config "$entetes" "$adresse" || true)"
  [[ "$code" == "200" ]] || echec "le téléchargement d'un fichier de l'espace « $bucket » a répondu HTTP ${code:-000}. Rien n'a été sauvegardé."
  if [[ -n "$taille" && "$(stat -c %s "$destination")" != "$taille" ]]; then
    echec "un fichier de l'espace « $bucket » n'a pas la taille annoncée ($taille octets) : téléchargement incomplet. Rien n'a été sauvegardé."
  fi
done <"$inventaire"

# La liste des empreintes voyage dans la copie : c'est elle qui permet de prouver, à la restauration, que rien n'est abîmé.
(cd "$contenu" && find fichiers -type f -print0 | LC_ALL=C sort -z | xargs -r -0 sha256sum >MANIFEST.sha256)
tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -cf "$travail/fichiers.tar" -C "$contenu" .

if ! printf '%s' "$BACKUP_PASSPHRASE" | gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 0 \
  --symmetric --cipher-algo AES256 --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 \
  --compress-algo none --output "$sortie/$nom" "$travail/fichiers.tar" 2>"$travail/erreur-gpg.txt"; then
  { echo "Erreur : le chiffrement a échoué."; cat "$travail/erreur-gpg.txt"; } >&2
  exit 1
fi

(cd "$sortie" && sha256sum "$nom" >"$nom.sha256")
termine=1
echo "Sauvegarde des fichiers : $nombre fichiers, $total octets, copie chiffrée." >&2
echo "$nom"
