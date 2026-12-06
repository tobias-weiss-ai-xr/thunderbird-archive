#!/usr/bin/env bash
# Gate: extension/manifest.json must be a valid MV2 Thunderbird manifest with
# the permissions the extension handlers need.
set -euo pipefail
f=extension/manifest.json
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
jq -e '.manifest_version == 2' "$f" >/dev/null
jq -e '.background.scripts == ["background.js"]' "$f" >/dev/null
jq -e '.applications.gecko.id | type == "string"' "$f" >/dev/null
jq -e '.applications.gecko.strict_min_version' "$f" >/dev/null
jq -e '.version | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")' "$f" >/dev/null
for p in accountsRead messagesRead storage; do
  jq -e --arg p "$p" '.permissions | index($p) != null' "$f" >/dev/null
done
grep -q '8642' "$f"
echo "gate-manifest OK"
