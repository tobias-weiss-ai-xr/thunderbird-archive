#!/usr/bin/env bash
# Gate: src/archive.ts implements the fixed age-archive contract.
set -euo pipefail
f=src/archive.ts
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
for sym in sha256Hex archiveRawMessage verifyArchive; do
  grep -qE "export (async )?function ${sym}\b|export const ${sym}\b" "$f" || { echo "missing export $sym"; exit 1; }
done
grep -qE "createHash|sha256" "$f"
grep -qE "spawn\(|execFile\(|\"\$\"" "$f"    # shells out to the age CLI
grep -qE "'age'|\"age\"|age " "$f"
grep -qE "existsSync|exists\(|already|dedup" "$f"   # dedup guard
grep -qE "state\.jsonl|\"a\"|appendFile" "$f"       # state append
grep -qiE "subject" "$f" && { echo "state must NOT store subject"; exit 1; }
echo "gate-archive OK"
