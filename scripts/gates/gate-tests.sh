#!/usr/bin/env bash
# Gate: tests/ has self-contained bun tests covering archive + bridge.
set -euo pipefail
[ -d tests ] || { echo "MISSING tests/"; exit 1; }
ls tests/*.test.ts >/dev/null 2>&1 || { echo "no tests/*.test.ts"; exit 1; }
grep -rqE "\b(it|test)\(" tests || { echo "no test cases"; exit 1; }
grep -rqE "describe\(" tests || { echo "no describe blocks"; exit 1; }
grep -rqE "archiveRawMessage|verifyArchive|archive" tests || { echo "no archive coverage"; exit 1; }
grep -rqE "bridge|/api/messages|communicateWithThunderbird|startHTTPServer" tests || { echo "no bridge coverage"; exit 1; }
grep -rqE "tmpdir|mkdtemp|temp" tests || { echo "no temp-dir isolation"; exit 1; }
echo "gate-tests OK"
