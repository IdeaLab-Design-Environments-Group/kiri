#!/bin/sh
# Compile the footprint generator and regenerate src/model/footprints.generated.ts.
# Under Rosetta cc assembles for x86 and fails on arm64 output, so re-exec under ocamlopt's arch.
set -e
cd "$(dirname "$0")"

run=""
if [ "$(uname -s)" = "Darwin" ]; then
  want=$(ocamlopt -config | awk '/^architecture:/ { print $2 }')
  [ "$want" = "amd64" ] && want=x86_64
  if [ -n "$want" ] && [ "$(arch)" != "$want" ] && command -v arch >/dev/null 2>&1; then
    run="arch -$want"
  fi
fi

$run ocamlfind ocamlopt kicad.ml footprints.ml -o footprints

# Two modules from one scan: rail parts (imported directly) and the rest (loaded by the palette).
# Write both to temp files and move only when both succeed, so the halves stay in sync.
trap 'rm -f footprints.tmp.ts footprints.rest.tmp.ts' EXIT
$run ./footprints > footprints.tmp.ts
$run ./footprints rest > footprints.rest.tmp.ts
mv footprints.tmp.ts ../src/model/footprints.generated.ts
mv footprints.rest.tmp.ts ../src/model/footprints.rest.generated.ts
