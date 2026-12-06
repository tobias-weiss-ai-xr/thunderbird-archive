# AGENTS.md — thunderbird-archive (read this FIRST)

A Thunderbird WebExtension + FastMCP server (Bun/TypeScript), architecturally
*analogous* to `thunderbird-mcp` (reference copy in `reference/`). Its marquee
feature is **archiving**: it fetches raw messages from Thunderbird over an HTTP
polling bridge and writes each one to an **age-encrypted, content-addressed**
blob (`<archive_dir>/<sha256-of-plaintext>.age`), following the same model as
the `cloud-email-archive` Go project. The mail provider / sync folder must only
ever see opaque `.age` files.

## Non-negotiable environment facts (VERIFIED — do not re-derive)

- You are in an **agentflow worktree**. There is **NO `node_modules`**, and you
  **MUST NOT run** `bun`, `bun install`, `npm`, `npx`, `tsc`, or `vitest`.
  Write code only. Verification happens on the main checkout after merge.
- Runtime is **Bun 1.4+**, `"type": "module"`, `.ts` files with explicit
  `.ts` import specifiers (e.g. `import { x } from './archive.ts'`).
- **FastMCP is `fastmcp@^4.30`** (already in package.json). HTTP server uses
  Bun's own `serve` (`import { serve } from 'bun'`), NOT node http.
- `age` / `age-keygen` v1.2.1 CLI are installed on this machine at
  `/usr/local/bin/age`. The server shells out to `age` (encrypt: `age -r <recipient>` /
  `age --decrypt -i <identity>`); it does NOT implement age crypto itself.
- UTF-8 everywhere. Plain LF line endings.

## Repo layout / file ownership (STRICT — one task owns each file)

| Path | Owner task | Contents |
|---|---|---|
| `extension/manifest.json` | T1 | MV2 manifest |
| `src/config.ts`, `config.example.toml` | T2 | config loading |
| `src/archive.ts` | T3 | age encryption core (pure, testable) |
| `src/bridge/http.ts`, `src/types/bridge.ts` | T4 | HTTP polling bridge + types |
| `extension/background.js` | T6 | Thunderbird extension |
| `src/index.ts` | T7 | FastMCP server entry, tool registry |
| `scripts/build-xpi.sh` | T5 | pack `extension/` into `.xpi` |
| `tests/*.test.ts` | T8 | self-contained tests (no live Thunderbird) |
| `README.md`, `docs/INSTALLATION.md` | T9 | docs |

Do NOT create or edit files outside your task's scope — other agents own them
and agentflow fails merges on overlapping scopes. Do NOT touch `scripts/gates/`,
`package.json`, `tsconfig.json`, `.gitignore`, or `reference/` (committed by
the orchestrator).

## The bridge protocol (copy thunderbird-mcp's, VERIFIED)

Extension polls `GET http://127.0.0.1:8642/api/messages` every **2000 ms**;
server returns `{ "messages": [{ "id": "<MessageId>", "message": { action,
...params } }] }` (never hand out the same id twice). Extension executes the
action and `POST`s `{ "success": boolean, "error"?: string, ...data }` to
`/api/messages/<id>`. On startup the extension `POST`s
`{status:"connected"}` to `/api/extension-status`. Server health: `GET /health`
→ `{status:'ok', thunderbirdConnected, pendingMessages}`.

Server side: a `Bridge` class in `src/bridge/http.ts` —
`communicateWithThunderbird({action, ...})` queues the request with id
`msg-<Date.now()>-<rand36>` and resolves on the POST back, **timeout 5000 ms**
(15000 ms for `sendEmail`), throws `NOT_CONNECTED_ERROR` ('Thunderbird
extension not connected') when no extension has announced. Bind **loopback
only** (`127.0.0.1`), no auth (bridge carries mail content). Export
`startHTTPServer`, `stopHTTPServer`, `communicateWithThunderbird`,
`isThunderbirdConnected`, `NOT_CONNECTED_ERROR` — callers rely on these.

Extension side: `getHandlerForAction(action)` maps action → handler; each
handler returns `{ success: true, ... }` or `{ success: false, error }`.
Handle:
- `listAccounts` → `browser.accounts.list()` → `{ accounts: [{id,name,type, ...}] }`
- `listFolders` (optional `accountId`) → enumerate `browser.folders` per
  account recursively → `{ folders: [{id, name, path, type, subFolders}] }`
- `listMessages` (`folderId`, optional `limit`) → `browser.messages.list(folderId)` →
  `{ messages: [{id, subject, author, date, read, ...}] }`
- `fetchRaw` (`messageId`) → `browser.messages.getRaw(messageId)` →
  `{ raw: "<full RFC822 text>" }` (JSON string; attachments included).

`manifest.json` permissions must enable all of the above:
`accountsRead`, `messagesRead`, `storage`, `messagesMove` (unused by handlers
but harmless), `addressBooks` NOT needed; host permission `http://localhost:8642/*`.

## Archive core contract (T3 — `src/archive.ts`, follows cloud-email-archive)

Exported functions (signatures fixed — index.ts imports exactly these):

```ts
export function sha256Hex(raw: Uint8Array | string): Promise<string>
export async function archiveRawMessage(opts: {
  raw: string;                    // full RFC822 message text (never logged)
  archiveDir: string;             // where blobs + state live
  ageRecipient: string;           // age1... public key (encrypt-only)
  ageIdentityFile?: string;       // optional age secret key file (enables verify/dedup)
  meta?: { account?: string; folder?: string; messageId?: string; date?: string };
}): Promise<{ success: true; hash: string; path: string; archived: boolean; skipped: boolean }>
export async function verifyArchive(opts: {
  archiveDir: string; ageIdentityFile: string;
}): Promise<{ success: true; total: number; verified: number; corrupted: string[] }>
```

Rules:
1. **Content addressing:** hash = sha256 hex of the raw plaintext bytes;
   blob path = `${archiveDir}/${hash}.age`.
2. **Dedup:** if a blob for `hash` already exists and
   (`ageIdentityFile` absent → trust existence; present → decrypt and confirm
   the plaintext sha256 equals `hash`), return `{ skipped: true }`, do NOT
   rewrite. Never delete anything (append-only archive).
3. **Encrypt only via the `age` CLI**: `spawn('age', ['-r', recipient])`, pipe
   plaintext to stdin, write stdout to the blob. If the blob already exists,
   you must not leak plaintext to disk in any other form.
4. **Decrypt via**: `spawn('age', ['--decrypt', '-i', identityFile])`, compare
   sha256 of output to the filename hash.
5. **State:** append one JSON object per archived (not skipped) message to
   `${archiveDir}/state.jsonl`:
   `{"id":0,"account":...,"folder":...,"messageId":...,"date":...,"sha256":...,"path":...}`
   — `date` = INTERNALDATE/delivery date, NOT subject. **Privacy: never write
   subject, sender, or body to state or logs.**
6. `archiveDir` is created recursively if missing. Parallel calls must not
   corrupt the state file (append via `open({flags:'a'})`).
7. Handle missing `age` binary → `{ success:false, error }`.

## Config contract (T2 — `src/config.ts`, `config.example.toml`)

```ts
export interface AppConfig {
  archiveDir: string;      // e.g. "~/Nextcloud/email-archive" or "~/EmailArchive"
  ageRecipient: string;    // age1... public key
  keyFile?: string;        // optional age secret key path (verify/dedup)
  stateFile?: string;      // default: <archiveDir>/state.jsonl
  bridgePort: number;      // default 8642
}
export function loadConfig(path?: string): AppConfig   // throws with a clear message on error
```
Parse a TOML subset via `config.example.toml`:
`archive_dir`, `age_recipient`, `key_file`, `state_file`, `bridge_port`.
Expand `~` in paths. A missing `archive_dir` or `age_recipient` is a hard config
error. Default config path: `~/.config/thunderbird-archive/config.toml`, env
override `TB_ARCHIVE_CONFIG`. Never read or log the identity file content.

## Server entry (T7 — `src/index.ts`)

Mirror thunderbird-mcp's `src/index.ts` (reference copy in `reference/`):
a `FastMCP` server registering **exactly** these tools (names fixed):

| Tool | Params (all optional unless noted) | Behavior |
|---|---|---|
| `list_accounts` | `{}` | bridge action `listAccounts` |
| `list_folders` | `{accountId?}` | bridge action `listFolders` |
| `list_messages` | `{folderId (req), limit?}` | bridge action `listMessages` |
| `fetch_message` | `{messageId (req)}` | bridge action `fetchRaw` → `{raw}` |
| `archive_email` | `{messageId (req), account?, folder?}` | 1) `fetchRaw` via bridge; 2) `archiveRawMessage`; 3) return `{ archived: bool, skipped: bool, hash }` or `{success:false,error}` |
| `verify_archive` | `{}` | `verifyArchive`; error out if no `keyFile` configured |

- Keep the FastMCP adapter helper (`toFastMcpTool`, `addTool`, `getTool`,
  `getTools`) from the reference so tests can call handlers directly without
  the MCP protocol layer.
- Config loaded once from `loadConfig()`; `ENABLE_HTTP_SERVER === 'true'`
  gates `startHTTPServer()`; `import.meta.main` gates `server.start()`.
- Tool handlers return `{ success, ... }` and never crash on a missing
  extension (surface `NOT_CONNECTED_ERROR` as `{success:false,error}`).

## Tests (T8 — `tests/*.test.ts`, self-contained like thunderbird-mcp)

`bun test` must pass on the main checkout **without** a live Thunderbird or a
real archive. Mock the extension: start the bridge in-process
(`startHTTPServer(0)`, ephemeral port), poll `/api/messages` once, POST a fake
`{success:true,...}` back, assert the tool handler resolved.
- `tests/bridge.test.ts` — poll/status/response correlation, timeout, not-connected.
- `tests/archive.test.ts` — `archiveRawMessage` writes a `*.age` blob whose
  name is the sha256, dedup returns `skipped`, `verifyArchive` round-trips
  (use a temp dir + a real generated age key via `age-keygen` — binary is on
  the machine; the test may shell out to it and to `age`).
- Cover every archive rule above. Tests must create/remove their temp dirs.

## Docs (T9 — `README.md` + `docs/INSTALLATION.md`)

README: what it is (archiving MCP plugin, threat model: only `.age` blobs in
the sync folder), quick start (generate age identity with `age-keygen`,
`cp config.example.toml ~/.config/thunderbird-archive/config.toml`, `bun
install`, `ENABLE_HTTP_SERVER=true bun run src/index.ts`, install
`dist/thunderbird-archive.xpi` from Thunderbird add-ons manager, register MCP
client pointing at `bun run src/index.ts`), archive usage via MCP client,
backup note (blobs are encrypted; the identity pair is the only recovery path —
keep the secret key safe). INSTALLATION.md: Thunderbird profile install path,
permission notes, troubleshooting (extension not connected, age not found).
Attribution line: "bridge architecture modeled after thunderbird-mcp (MIT)".

## Global rules

- Privacy: never log mail content (subject/sender/body) anywhere.
- Every exported function shape above is fixed — changing them fails gates.
- One commit per task is enough; commit messages: `<TaskId>: <what>`.
- JSON must be valid; `.sh` scripts must be POSIX sh, `set -euo pipefail`.
