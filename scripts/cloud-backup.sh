#!/usr/bin/env bash
# Upload the sharded archive as ONE tarball via Nextcloud WebDAV.
# Avoids a flat folder with 18k+ files (which broke the sync client).
#
# Requires NC_USER and NC_PASS (app password). The Nextcloud sync client is
# intentionally not used for this directory: the archive is the local source
# of truth and this script is the explicit cloud backup.
set -euo pipefail

CONFIG="${TB_ARCHIVE_CONFIG:-$HOME/.config/thunderbird-archive/config.toml}"
ARCHIVE_DIR=$(sed -n 's/^archive_dir *= *"\(.*\)"/\1/p' "$CONFIG" | sed "s|~|$HOME|")
NC_URL="${NC_URL:-https://next.hessenbox.de}"
FOLDER="${NC_FOLDER:-email-archive-backups}"

: "${NC_USER:?NC_USER required}"
: "${NC_PASS:?NC_PASS required}"

stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
tarfile="/tmp/email-archive-$stamp.tar.gz"
# Remove the local temp copy even on failure — it contains the whole archive.
trap 'rm -f "$tarfile"' EXIT
tar czf "$tarfile" -C "$ARCHIVE_DIR" .

base="$NC_URL/remote.php/dav/files/$NC_USER"
curl -sf -u "$NC_USER:$NC_PASS" -X MKCOL "$base/$FOLDER" || true
name="email-archive-$stamp.tar.gz"
curl -sf -u "$NC_USER:$NC_PASS" -T "$tarfile" "$base/$FOLDER/$name"
echo "uploaded $name ($(stat -c%s "$tarfile") bytes)"
rm -f "$tarfile"
