#!/usr/bin/env bash
# Gate: scripts/build-xpi.sh packs extension/ into dist/thunderbird-archive.xpi
set -euo pipefail
f=scripts/build-xpi.sh
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
grep -qE "zip|jar|tar" "$f" || { echo "no packaging tool"; exit 1; }
grep -qE "extension/manifest\.json" "$f" || { echo "no manifest reference"; exit 1; }
grep -qE "\.xpi" "$f" || { echo "no xpi output"; exit 1; }
grep -qE "set -e|set -euo" "$f" || { echo "no set -e"; exit 1; }
echo "gate-xpi OK"
