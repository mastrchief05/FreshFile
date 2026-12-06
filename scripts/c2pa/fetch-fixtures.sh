#!/usr/bin/env bash
# Downloads pinned public C2PA fixtures from contentauth/c2pa-rs plus c2patool,
# verifies checksums, and signs extra formats with the c2pa-rs TEST cert
# (es256, not trusted - only used to embed a real manifest store).
# Output: $OUT/{real,signed}/ . Nothing is committed to the repo (size/licence hygiene).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-${TMPDIR:-/tmp}/freshfile-c2pa-fixtures}"
C2PA_RS_SHA=f2d94bd6c210fc820152930acc4516b282c20328
C2PATOOL_VERSION="${C2PATOOL_VERSION:-0.27.23}"
BASE="https://raw.githubusercontent.com/contentauth/c2pa-rs/${C2PA_RS_SHA}/sdk/tests/fixtures"
mkdir -p "$OUT/src/certs" "$OUT/real" "$OUT/signed" "$OUT/bin"
cd "$OUT/src"
while read -r sum name; do
  [ -f "$name" ] || curl -fsSL "$BASE/$name" -o "$name"
done < "$HERE/fixtures.sha256"
sha256sum -c --quiet "$HERE/fixtures.sha256"
# C2PATOOL may point at a prebuilt binary/wrapper (the Docker c2pa stage does,
# because c2patool needs a newer glibc than the bookworm runtime image).
if [ -z "${C2PATOOL:-}" ] && [ ! -x "$OUT/bin/c2patool" ]; then
  C2PATOOL_VERSION="$C2PATOOL_VERSION" "$HERE/install-c2patool.sh" "$OUT/bin"
fi
C2PATOOL="${C2PATOOL:-$OUT/bin/c2patool}"
cp C.jpg CACA.jpg cloud.jpg exp-test1.png legacy.mp4 express-signed.pdf "$OUT/real/"
sed "s#__CERTS__#$OUT/src/certs#g" "$HERE/test-manifest.template.json" > "$OUT/manifest.json"
python3 - "$OUT" <<'PY'
import json, sys
o = sys.argv[1]; m = json.load(open(f"{o}/manifest.json"))
m["assertions"].append({"label": "org.freshfile.bigdata", "kind": "Json", "data": {"blob": "SECRET-BIG-" + "x" * 200000}})
json.dump(m, open(f"{o}/manifest-big.json", "w"))
PY
for f in sample1.webp mars.webp sample1.heic sample1.heif sample1.avif libpng-test.png TUSCANY.TIF c.mov sample1.m4a sample1.mp3 sample1.wav sample1.flac sample1.gif IMG_0003.jpg; do
  "$C2PATOOL" "$f" -m "$OUT/manifest.json" -o "$OUT/signed/signed-$f" -f >/dev/null
done
"$C2PATOOL" earth_apollo17.jpg -m "$OUT/manifest-big.json" -o "$OUT/signed/signed-big-multiapp11.jpg" -f >/dev/null   # 6x APP11
"$C2PATOOL" sample1.svg -m "$OUT/manifest.json" -o "$OUT/signed/tmp.svg" -f >/dev/null && grep -v '<!DOCTYPE' "$OUT/signed/tmp.svg" > "$OUT/signed/signed-nodoctype.svg" && rm "$OUT/signed/tmp.svg"
python3 - "$OUT" <<'PY'
import sys
o = sys.argv[1]
b = open(f"{o}/real/C.jpg", "rb").read(); j = open(f"{o}/signed/signed-big-multiapp11.jpg", "rb").read()
i = j.find(b"jumb") - 4
open(f"{o}/signed/signed-trailer-jumbf.jpg", "wb").write(b + b"SECRET-TRAILER" + j[i:i + 5000])  # JUMBF after EOI
PY
echo "fixtures ready in $OUT (c2patool: $C2PATOOL)"
