#!/usr/bin/env bash
# Gate: src/index.ts is the FastMCP server registering the fixed tool set.
set -euo pipefail
f=src/index.ts
[ -f "$f" ] || { echo "MISSING $f"; exit 1; }
grep -qE "fastmcp|FastMCP" "$f" || { echo "no FastMCP"; exit 1; }
grep -qE "from './(archive|config|bridge)" "$f" || { echo "no module imports"; exit 1; }
for t in list_accounts list_folders list_messages fetch_message archive_email verify_archive; do
  grep -qE "\"$t\"" "$f" || { echo "no tool $t"; exit 1; }
done
grep -qE "startHTTPServer" "$f" || { echo "no startHTTPServer"; exit 1; }
grep -qE "ENABLE_HTTP_SERVER" "$f" || { echo "no ENABLE_HTTP_SERVER gate"; exit 1; }
grep -qE "import\.meta\.main" "$f" || { echo "no import.meta.main gate"; exit 1; }
echo "gate-server OK"
