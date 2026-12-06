#!/usr/bin/env bash
# Gate: extension/background.js implements the polling bridge client + handlers.
set -euo pipefail
f=extension/background.js
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
grep -qE "getHandlerForAction" "$f" || { echo "no getHandlerForAction"; exit 1; }
grep -qE "handleMessageFromMCP" "$f" || { echo "no handleMessageFromMCP"; exit 1; }
grep -qE "setInterval" "$f" || { echo "no poll loop"; exit 1; }
grep -qE "2000" "$f" || { echo "no 2000ms poll"; exit 1; }
grep -qE "extension-status" "$f" || { echo "no status announce"; exit 1; }
grep -qE "browser\.accounts" "$f" || { echo "no browser.accounts"; exit 1; }
grep -qE "browser\.folders" "$f" || { echo "no browser.folders"; exit 1; }
grep -qE "browser\.messages" "$f" || { echo "no browser.messages"; exit 1; }
grep -qE "\"success\": false|'success': false|success:\s*false" "$f" || { echo "no error contract"; exit 1; }
for a in listAccounts listFolders listMessages fetchRaw; do
  grep -qE "\"${a}\"|'${a}'" "$f" || { echo "no action $a"; exit 1; }
done
grep -qE "\/api\/messages" "$f" || { echo "no /api/messages"; exit 1; }
echo "gate-extension OK"
