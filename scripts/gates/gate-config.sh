#!/usr/bin/env bash
# Gate: src/config.ts implements the fixed AppConfig contract; example toml matches.
set -euo pipefail
f=src/config.ts
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
for sym in loadConfig AppConfig; do
  grep -qE "export (async )?(function|interface|type|const) ${sym}\b|export \{.*${sym}" "$f" || { echo "missing export $sym"; exit 1; }
done
grep -qE "archiveDir" "$f"
grep -qE "ageRecipient|age_recipient" "$f"
grep -qE "keyFile|key_file" "$f"
grep -qE "bridgePort|bridge_port|8642" "$f"
[ -f config.example.toml ] || { echo "MISSING config.example.toml"; exit 1; }
for k in archive_dir age_recipient key_file state_file bridge_port; do
  grep -q "^$k" config.example.toml || { echo "missing toml key $k"; exit 1; }
done
echo "gate-config OK"
