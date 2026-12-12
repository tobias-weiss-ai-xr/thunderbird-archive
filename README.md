# thunderbird-archive

A **Thunderbird WebExtension + FastMCP server** that archives your email as
**age-encrypted, content-addressed blobs**. It fetches raw RFC822 messages from
Thunderbird over a local HTTP polling bridge and writes each one to
`<archive_dir>/<first-2-chars-of-sha256>/<sha256>.age` (blobs are sharded into
256 subfolders so no single directory grows large enough to stress the sync
client or shell globbing), decryptable only with your age secret key.

The toolset is exposed to any MCP client (Claude Desktop, VS Code, ...) as an
MCP server: the six core tools (`list_accounts`, `list_folders`,
`list_messages`, `fetch_message`, `archive_email`, `verify_archive`) plus
`archive_sweep`, `search_archive`, `get_archived_message`, and
`restore_email`.

![Extension popup — search-first: type to search the archive, pick a hit to preview its body, archive controls in the collapsible section below](docs/screenshots/extension-popup.png)

> **Bridge architecture modeled after [thunderbird-mcp](https://github.com/tobias-weiss-ai-xr/thunderbird-mcp) (MIT).**

## Why / threat model

The point of an archive is that it survives a broken laptop or an emptied
inbox. The simplest way to make it survive is to put it in a cloud-synced
folder (Nextcloud, Syncthing, Dropbox, Google Drive, ...) — but you **never
want mail plaintext in a folder that a third party can read**.

thunderbird-archive solves that:

- Every message is encrypted **before** it is written anywhere, using your
  [`age`](https://age-encryption.org/) public key.
- The sync folder holds **only opaque `.age` files** plus a small `state.jsonl`
  index (per message: an internal id, account, folder, Thunderbird message id,
  blob hash and path — **never** subject, sender, or body).
- Your cloud provider, the filesystem, or anyone who steals the sync folder
  sees only ciphertext; they cannot read a single email.

```
Thunderbird ──(local loopback bridge)──▶ FastMCP server ──▶ age -r <recipient>
                                                                    │
                                              cloud-synced folder   ▼
                                         ┌─────────────────────────────────┐
                                         │  .../<xx>/<sha256>.age (opaque)│
                                         └─────────────────────────────────┘
```

Keep the age **secret key outside** the synced folder. The blobs are encrypted
with your public key; the secret key is the **only** recovery path (see
[Backups](#backups)).

## Quick start

### 1. Generate an age identity

```sh
age-keygen -o ~/.config/thunderbird-archive/age.key
```

`age-keygen` prints the matching **public key** (`age1...`) on stdout — copy it.
Keep `~/.config/thunderbird-archive/age.key` secret.

### 2. Configure

```sh
cp config.example.toml ~/.config/thunderbird-archive/config.toml
```

Edit `~/.config/thunderbird-archive/config.toml`:

- `archive_dir` — **point it INSIDE a cloud-synced folder**, e.g.
  `archive_dir = "~/Nextcloud/email-archive"`. This is where the encrypted
  blobs live and get synced/backed up.
- `age_recipient` — the `age1...` public key from step 1.
- `key_file` — path to the age secret key (**outside** the synced folder).
  Optional, but enables `verify_archive` and cryptographically-checked dedup.

### 3. Install dependencies

```sh
bun install
```

Build the Thunderbird extension (a single `.xpi`):

```sh
bash scripts/build-xpi.sh
# → dist/thunderbird-archive.xpi
```

### 4. Start the MCP server (+ HTTP bridge)

```sh
# Linux / macOS
ENABLE_HTTP_SERVER=true bun run src/index.ts
```

```powershell
# Windows (PowerShell)
$env:ENABLE_HTTP_SERVER = "true"
bun run src/index.ts
```

- `ENABLE_HTTP_SERVER=true` starts the local HTTP polling bridge that the
  Thunderbird extension talks to (loopback `127.0.0.1:8642`).
- All config paths (`~/.config/thunderbird-archive/…`) resolve on Windows too
  (`%USERPROFILE%\.config\…`). See
  [docs/INSTALLATION.md](docs/INSTALLATION.md) for platform-specific notes
  (age install on macOS/Windows, background startup, profile paths).
- `import.meta.main` gates the actual MCP server startup when run as the entry
  point (so importing the module from tests is side-effect free).

### 5. Install the extension in Thunderbird

1. Open Thunderbird → **Add-ons and Themes** (Ctrl/Cmd+Shift+A).
2. Click the **gear** icon → **Install Add-on From File...**.
3. Pick `dist/thunderbird-archive.xpi` and confirm.
4. The extension polls `http://127.0.0.1:8642` and announces itself. Check
   `http://127.0.0.1:8642/health` → `thunderbirdConnected: true`.

![Thunderbird with the extension installed](docs/screenshots/thunderbird-main.png)

*The extension's toolbar button sits in the Thunderbird toolbar; its popup is
the control center shown above.*

### 6. Register the MCP client

Point your MCP client at the server as a **stdio** MCP server:

```json
{
  "mcpServers": {
    "thunderbird-archive": {
      "command": "bun",
      "args": ["run", "src/index.ts"]
    }
  }
}
```

(In Claude Desktop this lives in `claude_desktop_config.json`; other clients
have an equivalent settings screen.) Or, more explicitly: `bun run src/index.ts`.

See [docs/INSTALLATION.md](docs/INSTALLATION.md) for Thunderbird version
requirements, profile install paths, permissions, and troubleshooting.

## Searching the archive

`state.jsonl` holds no headers (privacy rule), so the CLI decrypts the blobs
once and caches the headers in a **local-only index**
(`~/.cache/thunderbird-archive/index-<dir-hash>.json` — never inside the
synced dir):

```sh
bun run src/cli.ts reindex                    # one-off pass over all blobs
bun run src/cli.ts search rechnung            # date/from/subject/to matches
bun run src/cli.ts show 9089ff12cbaa          # full raw message by hash prefix
```

![Archive search UI](docs/screenshots/archive-search.png)

*Local web UI (`bun run src/ui.ts`, loopback only): header search over the
encrypted archive.*

![Decrypted message view](docs/screenshots/archive-message.png)

*Bodies are decrypted per request and never cached to disk.*

Re-runs only decrypt new blobs. ~5,000 blobs index in ~10 s on a laptop.

### Search & restore inside Thunderbird

The extension's popup is **search-first**: the archive search field is the
first thing you see, with focus already in it when the popup opens.

1. **Open the popup** (toolbar button) — the search field has focus.
2. **Type** a query (subject / sender / recipient / date); hits appear live
   (↑/↓ to move through them, `Esc` to clear).
3. **Click or press Enter on a hit** → the message body is decrypted and shown
   **right in the popup** (inline preview, up to ~4000 chars).
4. Want more? **„Öffnen & wiederherstellen…"** opens the full options page
   with that message: complete body (incl. HTML mail) and a **restore** action.

On the options page (also reachable via **Ctrl+Shift+K** — the extension
command; Thunderbird's own Ctrl+K global search cannot be extended by
add-ons — or Tools → Add-ons → thunderbird-archive → Preferences):

1. Search as above; click a hit to read it.
2. Pick a target **account + folder** (the original folder is preselected when
   it still exists) and press **„In Ordner restaurieren"**.

The restore goes through `POST /api/restore`: the server decrypts the blob,
verifies its content hash, and the extension re-imports it via
`messages.import`. Restores never touch `state.jsonl` (the message is already
archived).

The search runs against the local header index (`/api/archive/search`) and
decrypts bodies per request (`/api/archive/message`) — nothing is cached in
plaintext on disk.

## Thunderbird UI (toolbar + context menu)

The extension adds a **toolbar button** (puzzle icon or customized toolbar →
thunderbird-archive). Its popup has two zones:

**Top: archive search** (see above) — the primary interaction; it opens with
focus in the search field.

**Bottom (collapsible, „Archivieren“):** the archive controls. The section
remembers whether you left it open, and auto-opens when something is wrong
(server down / extension not connected):

- **Status dot** — green = extension + server connected, yellow = server up but
  extension silent, red = server not running.
- **Konto/Ordner picker** + *Unterordner einbeziehen* → *Ordner archivieren*.
- **Alles archivieren** — sweep over every folder of every account, with an
  **age filter** (*älter als 1 Monat / 6 Monate / 1 Jahr*): archive everything
  except recent mail, or the whole lot. Incremental by design — existing blobs
  are skipped, so every run is also a "sync now".
  The filter applies to both folder and full sweeps, never to the context-menu
  selection (there you chose the messages yourself).
- **Tag „archiviert“ setzen** — optional keyword tag on newly archived
  messages (auto-created with a green color; the only TB-side modification the
  UI ever makes, off by default).
- **Posteingang automatisch alle 30 Min** — background alarm that archives
  inboxes of all accounts; dedup makes repeats nearly free, so this is a
  continuous encrypted mail backup with zero clicking.
- **Alle popup options persist** (age filter, tag, delete, auto-sweep) — the
  age filter defaults to **15 Jahre** (longest, safest) and applies everywhere,
  including the auto-sweep; options also accept 5/10/15 years.
- Context menu on selected messages: **"Verschlüsselt archivieren"**.

Progress shows as badge (`n/total`, then ✓/!), last-run summary in the popup
footer. All UI paths POST to the server's `POST /api/archive` sink, so
encryption/state/blob layout are identical to the MCP tools.

## Running a batch archive

`driver-mcp.ts` drives the whole archive over the real MCP protocol: it spawns
the server (stdio, bridge on `127.0.0.1:8642`), waits for the extension, then
walks every account/folder and archives every message, ending with
`verify_archive`:

```sh
bun run driver-mcp.ts
```

Thunderbird must be running with the extension installed (see below). The
extension re-reads its host permission at startup, so after replacing the
`.xpi` you must restart Thunderbird — and do **not** delete
`addonStartup.json.lz4` from the profile; it is what makes Thunderbird start
the background script cleanly (deleting it silently disables the extension
until a full profile rescan).

## Usage (MCP tools)

All tools are exposed under the `thunderbird-archive` MCP server:

| Tool | Params | Description |
|---|---|---|
| `list_accounts` | `{}` | List all Thunderbird email accounts |
| `list_folders` | `accountId?` | List folders for all accounts, or one account |
| `list_messages` | `folderId` (required), `limit?` | List messages in a folder |
| `fetch_message` | `messageId` (required) | Fetch the raw RFC822 text of a message |
| `archive_email` | `messageId` (required), `account?`, `folder?` | Fetch a message raw and archive it as an age-encrypted blob |
| `verify_archive` | `{}` | Verify every blob decrypts and matches its content hash (requires `key_file`) |
| `archive_sweep` | `olderThanDays?`, `skipUnread?`, `tagAfter?`, `deleteAfter?` | Sweep every folder of every account (deletes only on explicit `deleteAfter: true`) |
| `search_archive` | `query` (required), `limit?` | Search the archive by subject/from/to/date (header index) |
| `get_archived_message` | `sha` (required) | Decrypt one blob and return headers + readable text body |
| `restore_email` | `sha` (required), `folderId` (required) | Verify a blob's hash and re-import it into a Thunderbird folder |

### Examples

List your accounts:

```
list_accounts {}
```

List folders for one account:

```
list_folders { "accountId": "account1" }
```

List messages in a folder (with an optional limit):

```
list_messages { "folderId": "account1://INBOX", "limit": 20 }
```

Fetch the raw RFC822 text of a message (this does **not** mark it as read):

```
fetch_message { "messageId": "abcd1234" }
```

Archive a message into the encrypted archive:

```
archive_email { "messageId": "abcd1234", "account": "account1", "folder": "INBOX" }
```

Returns `{ archived: true, skipped: false, hash, path }` (or `{ skipped: true }`
if the message was already archived).

Verify the whole archive decrypts and matches its content hashes:

```
verify_archive {}
```

## Archiving semantics

- **Append-only.** Archived messages are never deleted or rewritten. A
  `state.jsonl` line is appended per archived message.
- **Dedup.** The blob name is the `sha256` of the plaintext, so archiving the
  same message twice is a no-op → `{ skipped: true }`. When a `key_file`
  (identity) is configured, dedup decrypts the existing blob and confirms its
  plaintext hash before skipping; without one it trusts the filename.
- **Fetch is untouched.** `fetch_message` uses `messages.getRaw` (the IMAP
  `BODY.PEEK` equivalent) and never sets flags — archiving does not mark mail
  read, and the MCP tools never modify the mailbox.
- **Deletion after archive (opt-in since v0.7.0).** Archiving is copy-only by
  default: the popup's "Nach dem Archivieren in Thunderbird löschen" checkbox
  is **off** unless you tick it. When enabled, jobs delete the message from
  Thunderbird (`deletePermanently`, bypassing the trash) *after the server
  confirms the blob exists* — a `{skipped:true}` dedup hit counts as confirmed.
  Deletion is per-message and only on success; failed items stay in the mailbox
  and are counted as `failed`. Remote `archive_sweep` callers must pass an
  explicit `deleteAfter: true` — the stored setting is never applied to them.
  (History: deletion was the UI default in v0.3.0–v0.6.x; a 2026-12-09 sweep
  emptied a work inbox before users noticed, so the default flipped to off.)
- **Restore.** `POST /api/restore` / MCP tool `restore_email` / 
  `bun run src/cli.ts restore <sha> <folderId>` decrypts a blob, verifies its
  hash, and re-imports it into any Thunderbird folder via `messages.import`.
  Restores do not append to state.jsonl (the message is already archived).
- **Privacy.** Only the sender's own archive is written; the sync folder and
  state file contain **no** subject, sender, or body — just opaque `.age`
  blobs and a hash/ID index.

## Multiple machines, one sync folder (namespaces)

If several machines archive into the **same** cloud-synced folder (e.g. one
Nextcloud account on a work laptop and a personal machine), give each machine
its own **namespace** so the blobs and `state.jsonl` never collide:

```toml
archive_dir = "~/Nextcloud/email-archive"   # the SYNC ROOT
namespace   = "work"                        # -> ~/Nextcloud/email-archive/work/
expect_account = "next.hessenbox.de"        # optional account sanity check
```

Each machine also keeps its **own age key** (work key on the work machine,
personal key on the personal one) — the namespaces are independent archives.

At startup the server runs a **namespace probe** (`src/archive-identity.ts`)
and refuses to archive when any check fails:

1. **Sync root exists** — the configured path is a real directory (catches a
   stale drive letter / moved sync folder).
2. **Account matches** — when `expect_account` is set, the account string must
   be confirmable (a `.thunderbird-archive-account` marker file in the sync
   root, or the local Nextcloud client config). Protects against archiving
   into the wrong account's folder.
3. **Key fits the namespace** — if the namespace already has blobs, one is
   decrypted with the configured key; a mismatch means the wrong key, and the
   server stops rather than writing unreadable blobs.

A failed probe is logged at startup and returned as an error from
`archive_email`, `archive_sweep`, and `POST /api/archive`.

## Backups (now the primary copy)

**With deletion enabled the archive is the only place archived mail lives.**
The age identity is therefore critical — losing it means losing the mail, not
just the search index. It is stored at `~/.config/thunderbird-archive/key.txt`
and (as of this setup) in the ansible-vault file
`inventory/group_vars/all/vault_thunderbird_archive.yml`; keep offline copies.
Run `verify_archive` after enabling deletion for the first time to prove every
blob decrypts before trusting the pipeline.

Every message is encrypted with your age public key before it is stored; the
blobs in the synced folder are useless without the key. **The age identity
(pair) is the ONLY recovery path for your archive.**

- Keep `~/.config/thunderbird-archive/age.key` safe — back it up **offline**
  (and outside the synced folder).
- If you lose the secret key, the encrypted blobs **cannot** be recovered —
  not by us, not by anyone.

## License & attribution

**Bridge architecture modeled after [thunderbird-mcp](https://github.com/tobias-weiss-ai-xr/thunderbird-mcp) (MIT).**
