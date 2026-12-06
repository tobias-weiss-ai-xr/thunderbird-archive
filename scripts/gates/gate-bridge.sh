#!/usr/bin/env bash
# Gate: src/bridge/http.ts + src/types/bridge.ts implement the polling bridge.
set -euo pipefail
h=src/bridge/http.ts
t=src/types/bridge.ts
[ -f "$h" ] || { echo "MISSING $h"; exit 1; }
[ -f "$t" ] || { echo "MISSING $t"; exit 1; }
grep -qE "class Bridge" "$h" || { echo "no Bridge class"; exit 1; }
grep -qE "export const (startHTTPServer|stopHTTPServer|communicateWithThunderbird|NOT_CONNECTED_ERROR)" "$h" || { echo "missing bridge exports"; exit 1; }
grep -qE "8642" "$h" || { echo "no port 8642"; exit 1; }
grep -qE "127\.0\.0\.1|localhost" "$h" || { echo "no loopback bind"; exit 1; }
grep -qE "/api/messages" "$h" || { echo "no /api/messages"; exit 1; }
grep -qE "extension-status" "$h" || { echo "no /api/extension-status"; exit 1; }
grep -qE "msg-\$\{Date\.now" "$h" || grep -qE "msg-" "$h" || { echo "no MessageId format"; exit 1; }
grep -qE "export interface (BridgeRequest|BridgeResponse|ToolDefinition)" "$t" || { echo "missing bridge types"; exit 1; }
echo "gate-bridge OK"
