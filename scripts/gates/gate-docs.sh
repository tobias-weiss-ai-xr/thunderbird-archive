#!/usr/bin/env bash
# Gate: README.md + docs/INSTALLATION.md cover install, archiving, keys.
set -euo pipefail
r=README.md
[ -f "$r" ] || { echo "MISSING README.md"; exit 1; }
grep -qiE "thunderbird" "$r" || { echo "no thunderbird mention"; exit 1; }
grep -qiE "archiv" "$r" || { echo "no archive mention"; exit 1; }
grep -qiE "\bage\b|encrypt" "$r" || { echo "no age/encrypt mention"; exit 1; }
grep -qiE "install|setup|quick start" "$r" || { echo "no install section"; exit 1; }
grep -qiE "key" "$r" || { echo "no key mention"; exit 1; }
[ -f docs/INSTALLATION.md ] || { echo "MISSING docs/INSTALLATION.md"; exit 1; }
grep -qiE "extension|add-on|xpi" docs/INSTALLATION.md || { echo "no install path in INSTALLATION.md"; exit 1; }
grep -qiE "thunderbird-mcp" "$r" docs/INSTALLATION.md || { echo "no attribution to thunderbird-mcp"; exit 1; }
echo "gate-docs OK"
