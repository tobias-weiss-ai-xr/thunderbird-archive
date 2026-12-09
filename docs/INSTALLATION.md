# Installation Guide

This guide covers installing and troubleshooting **thunderbird-archive** — the
Thunderbird extension (`.xpi`) and the FastMCP server that it talks to over a
local HTTP bridge.

> **Bridge architecture modeled after [thunderbird-mcp](https://github.com/tobias-weiss-ai-xr/thunderbird-mcp) (MIT).**

## Requirements

| Component | Requirement |
|---|---|
| **Thunderbird** | **115.0 or newer** (the extension's manifest pins `strict_min_version` to `115.0`) |
| **Runtime** | [Bun](https://bun.sh) 1.4+ (the MCP server is a Bun/TypeScript project), `"type": "module"` |
| **age CLI** | [`age`](https://age-encryption.org/) / `age-keygen` v1.2.1+ must be on `PATH` (the server shells out to it; it does **not** implement age crypto itself) |
| **Config** | `~/.config/thunderbird-archive/config.toml` (copied from `config.example.toml`), with `archive_dir` inside your cloud-synced folder and `key_file` outside |

## Build the extension

```sh
cd thunderbird-archive
bun install
bash scripts/build-xpi.sh        # → dist/thunderbird-archive.xpi
```

The `.xpi` contains `manifest.json` and `background.js` at the archive root;
check the contents with `bash scripts/build-xpi.sh -c`.

## Install the extension in Thunderbird

**Recommended (add-ons manager):**

1. Open Thunderbird → **Add-ons and Themes** (Ctrl/Cmd+Shift+A) or
   `about:addons`.
2. Click the **gear** icon → **Install Add-on From File...** (or just drop
   `thunderbird-archive@example.com.xpi` into `<profile>/extensions/` and
   restart Thunderbird — unsigned add-ons need
   `xpinstall.signatures.required=false` and
   `extensions.autoDisableScopes=0` for the sideload route).
3. Select `dist/thunderbird-archive.xpi` and confirm the install.

**Alternate (profile install path):**

1. Find your Thunderbird profile directory:
   - Linux: `~/.thunderbird/<profile>/` (see `about:support` → *Profile Folder*).
   - macOS: `~/Library/Thunderbird/Profiles/<profile>/`.
   - Windows: `%APPDATA%\Thunderbird\Profiles\<profile>\`.
2. Create an `extensions/` subdirectory if it doesn't exist.
3. Copy the `.xpi` there, named after the add-on ID:
   `extensions/thunderbird-archive@example.com.xpi`
   (the ID is declared in `manifest.json` under `applications.gecko.id`).
4. Restart Thunderbird.

### Permissions

The extension requests (see `extension/manifest.json`):

- `accountsRead`, `messagesRead`, `messagesUpdate`, `messagesTags` (WebExtension
  API permissions) — list accounts/folders/messages, fetch raw mail, and
  optionally tag archived messages with the `archived` keyword.
- `storage`, `menus`, `alarms` — popup settings, the context-menu entry, and the
  optional auto-sweep timer.
- `http://127.0.0.1:8642/*` (**host permission**) — allows polling the local
  bridge. The extension deliberately uses `127.0.0.1` (not `localhost`): on
  IPv6-disabled hosts `localhost` can resolve in ways the loopback listener
  never sees, which shows up as a permanent `NetworkError` in the extension. Keep this; without it the extension cannot reach
  the server even when both are running.

## Start the server

```sh
ENABLE_HTTP_SERVER=true bun run src/index.ts
```

- `ENABLE_HTTP_SERVER=true` must be set, or the HTTP bridge the extension polls
  will not start.
- The bridge binds loopback only (`127.0.0.1:8642`). If you changed
  `bridge_port` in `config.toml`, make sure the extension's host permission and
  the port agree (the default is `8642`).

Sanity check:

```sh
curl http://127.0.0.1:8642/health
# → {"status":"ok","thunderbirdConnected":true,"pendingMessages":0}
```

## Troubleshooting

### "Extension not connected" / `NOT_CONNECTED_ERROR` / `Thunderbird extension not connected`

The server cannot see the extension. Check, in order:

1. **Is the server running?** Start it with `ENABLE_HTTP_SERVER=true bun run
   src/index.ts` and confirm `curl http://127.0.0.1:8642/health` responds. If
   the bridge isn't running, the extension has nothing to announce to.
2. **Is the extension installed and restarted?** After installing the `.xpi`,
   restart Thunderbird, then check the add-ons list shows *thunderbird-archive*
   as enabled.
3. **Wrong port?** If you set `bridge_port` in `config.toml` to something other
   than `8642`, the extension (which polls `http://127.0.0.1:8642` per its host
   permission) cannot reach it. Keep the port at `8642` or update the
   extension's host permission to match.
4. **Host permission missing?** Confirm `http://127.0.0.1:8642/*` is present in
   the extension's permissions. Without it the extension will not connect.
5. **Extension sees `NetworkError` on every poll?** This is a CORS failure: the
   bridge must answer with `Access-Control-Allow-Origin`. Current builds already
   do. If you run an older server, restart it from current `main`.
6. **Server + extension agree on loopback?** The bridge binds `127.0.0.1`; if
   something else is already squatting on port 8642, health checks will fail.
7. **Check `health` again** after the extension loads — `thunderbirdConnected`
   flips to `true` once the extension POSTs its `{status:"connected"}` beacon.
8. **Replaced the `.xpi` but nothing polls?** Restart Thunderbird completely —
   the extension only reloads at startup. If it stays silent after a restart,
   check that `addonStartup.json.lz4` was NOT deleted; without it TB skips
   starting the background script.

### `age` / `age-keygen`: command not found — age CLI missing

The server shells out to the `age` CLI for encryption (`age -r <recipient>`,
`age --decrypt -i <identity>`). If `age` is missing from your `PATH`, archiving
fails with an error (e.g. `{ success: false, error: ... }` mentioning the
missing binary).

Fix:

- Install the `age` CLI for your OS (e.g. `brew install age` on macOS,
  `apt install age` on Debian/Ubuntu, `pacman -S age` on Arch, or the official
  binaries from https://age-encryption.org/).
- Confirm with `age --version` and `age-keygen --help`.
- Restart the MCP server so it picks up the updated `PATH`.

### Server won't archive: `no key_file configured` (only for `verify_archive`)

`verify_archive {}` requires the optional `key_file` setting — it must decrypt
blobs to verify them. Add `key_file = "~/.config/thunderbird-archive/age.key"`
to `config.toml`. `archive_email` works without it (encrypt-only), but then
dedup trusts blob filenames instead of cryptographically confirming them.

### Config not found

The server loads `~/.config/thunderbird-archive/config.toml` by default. Copy
it from the repo (`cp config.example.toml ~/.config/thunderbird-archive/config.toml`)
or point elsewhere with the `TB_ARCHIVE_CONFIG` env var. A missing
`archive_dir` or `age_recipient` is a hard config error.
