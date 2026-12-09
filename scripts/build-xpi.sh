#!/bin/sh
# build-xpi.sh — pack extension/ into dist/thunderbird-archive.xpi
#
# A ZIP file is an XPI: we place manifest.json, background.js, and any other
# extension/ files at the ARCHIVE ROOT (no "extension/" prefix) so Thunderbird
# can load the add-on directly.
#
# Usage:
#   scripts/build-xpi.sh            build dist/thunderbird-archive.xpi
#   scripts/build-xpi.sh -c|--check verify an existing xpi (fails if
#                                  manifest.json or background.js missing at root)
set -euo pipefail

# Resolve the repo root (parent of this script) so we can run from anywhere.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
cd "$REPO_ROOT"

SRC_DIR="extension"
DIST_DIR="dist"
XPI_NAME="thunderbird-archive.xpi"
XPI_PATH="$DIST_DIR/$XPI_NAME"

# The source manifest must exist before we can package anything.
[ -f "extension/manifest.json" ] || {
    echo "error: extension/manifest.json not found" >&2
    exit 1
}

usage() {
    echo "usage: $0 [-c|--check]" >&2
}

# --- modes --------------------------------------------------------------

do_build() {
    mkdir -p "$DIST_DIR"
    rm -f "$XPI_PATH"

    if command -v zip >/dev/null 2>&1; then
        # zip is the most faithful: entries land at the archive root.
        (cd "$SRC_DIR" && zip -9 -r "$REPO_ROOT/$XPI_PATH" .)
    elif command -v python3 >/dev/null 2>&1; then
        # python3 -m zipfile -c <archive> <file...> : include every file,
        # relative to extension/, so entries are root-level.
        # shellcheck disable=SC2012
        files=$(ls -A "$SRC_DIR")
        if [ -z "$files" ]; then
            echo "error: $SRC_DIR is empty, nothing to package" >&2
            exit 1
        fi
        # shellcheck disable=SC2086
        (cd "$SRC_DIR" && python3 -m zipfile -c "$REPO_ROOT/$XPI_PATH" $files)
    elif command -v jar >/dev/null 2>&1; then
        (cd "$SRC_DIR" && jar cf "$REPO_ROOT/$XPI_PATH" .)
    else
        echo "error: no zip-capable tool found (need zip, python3, or jar)" >&2
        exit 1
    fi

    size=$(wc -c < "$XPI_PATH")
    echo "built $XPI_PATH ($size bytes)"
}

do_check() {
    if [ ! -f "$XPI_PATH" ]; then
        echo "error: $XPI_PATH not found — run '$0' (no -c) first" >&2
        exit 1
    fi

    echo "contents of $XPI_PATH:"
    if command -v unzip >/dev/null 2>&1; then
        unzip -l "$XPI_PATH"
        # -Z1 prints one bare entry name per line; -x requires an exact match.
        unzip -Z1 "$XPI_PATH" | grep -qx "manifest.json" || { \
            echo "error: manifest.json missing at archive root" >&2; exit 1; }
        unzip -Z1 "$XPI_PATH" | grep -qx "background.js" || { \
            echo "error: background.js missing at archive root" >&2; exit 1; }
    else
        python3 - "$XPI_PATH" <<'PY'
import sys, zipfile

path = sys.argv[1]
with zipfile.ZipFile(path) as z:
    names = z.namelist()
for name in names:
    print(name)
for required in ("manifest.json", "background.js"):
    if required not in names:
        print(f"error: {required} missing at archive root", file=sys.stderr)
        sys.exit(1)
PY
    fi
    echo "OK: manifest.json and background.js present at archive root"
}

# --- arg parsing --------------------------------------------------------

MODE="build"
for arg in "$@"; do
    case "$arg" in
        -c|--check) MODE="check" ;;
        -h|--help) usage; exit 0 ;;
        *) echo "error: unknown argument: $arg" >&2; usage; exit 1 ;;
    esac
done

case "$MODE" in
    build) do_build ;;
    check) do_check ;;
esac
