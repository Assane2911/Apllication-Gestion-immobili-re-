#!/usr/bin/env python3
"""Remplace les images hébergées (/_blob/<id>) d'un artboard par les fichiers locaux, en data URI.

Hors de l'artifact, les adresses /_blob/... ne se chargent pas : ce script produit une copie
autonome de l'artboard, utilisable par apercu-scenes.js et export-images.js.

Usage :
  python3 integrer-images.py source.dc.html sortie.dc.html <id_blob>=<fichier.jpg> [...]

Exemple :
  python3 integrer-images.py Vertical.dc.html /tmp/Vtest.dc.html \
      f4b9e37496aee3c17bbdc7d4367127a5=../exemple-immoplatform/images/perplexe.jpg \
      0d47c113f5a83a96deaa91b4a56aafc0=../exemple-immoplatform/images/victoire.jpg
"""
import base64
import mimetypes
import sys

if len(sys.argv) < 3:
    sys.exit(__doc__)

src, dst, *pairs = sys.argv[1:]
html = open(src, encoding="utf-8").read()
for pair in pairs:
    blob_id, path = pair.split("=", 1)
    mime = mimetypes.guess_type(path)[0] or "image/jpeg"
    data = base64.b64encode(open(path, "rb").read()).decode()
    count = html.count(f"/_blob/{blob_id}")
    html = html.replace(f"/_blob/{blob_id}", f"data:{mime};base64,{data}")
    print(f"{blob_id} → {path} ({count} occurrence(s))")
open(dst, "w", encoding="utf-8").write(html)
print("écrit :", dst)
