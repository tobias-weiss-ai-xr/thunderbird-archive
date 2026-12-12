/**
 * T2 — Config loading for thunderbird-archive.
 *
 * Hand-rolled TOML *subset* parser (no dependency). Supports the exact keys
 * documented in config.example.toml; everything else is ignored so extra
 * comments/sections in user configs never break loading.
 *
 * Privacy invariant: this module only ever reads the config file itself. It
 * never reads (and never logs) the age identity file — `keyFile` is stored as
 * a path and passed straight to the `age` CLI by callers.
 */
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AppConfig {
  /** Where age-encrypted blobs + state live. Should point INSIDE a cloud-synced folder. */
  archiveDir: string; // e.g. "~/Nextcloud/email-archive"
  /** age1... public key (encrypt-only). */
  ageRecipient: string;
  /** Optional age secret key file path (enables verify/dedup). */
  keyFile?: string;
  /** Default: <archiveDir>/state.jsonl */
  stateFile?: string;
  /** Default 8642 */
  bridgePort: number;
  /**
   * Namespace within a SHARED sync folder, so several machines can archive
   * into ONE Nextcloud folder without colliding: work -> "work", personal ->
   * "personal". The blobs and state.jsonl live in <syncRoot>/<namespace>/.
   * When set, `archive_dir` is treated as the SYNC ROOT and the namespace is
   * appended. Empty/undefined = no namespace (archive_dir used as-is).
   */
  namespace?: string;
  /**
   * Optional sanity check: a substring that must appear in some marker the
   * machine can read (e.g. the Nextcloud account URL). If set and the marker
   * is NOT found at startup, the server refuses to archive — protecting
   * against archiving into the WRONG account's sync folder.
   */
  expectAccount?: string;
}

export const DEFAULT_BRIDGE_PORT = 8642;
export const DEFAULT_CONFIG_PATH = () => join(homedir(), '.config', 'thunderbird-archive', 'config.toml');
export const CONFIG_PATH_ENV = 'TB_ARCHIVE_CONFIG';

interface RawToml {
  archive_dir?: string;
  age_recipient?: string;
  key_file?: string;
  state_file?: string;
  bridge_port?: number;
  namespace?: string;
  expect_account?: string;
}

/** Expand a leading `~` (or `~/...`) to the user's home directory. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

function stripComment(line: string): string {
  // Only treat `#` preceded by whitespace (or at line start) as a comment, so
  // a `#` inside an unquoted bare value is preserved.
  const m = /(\s)#/.exec(line);
  return m ? line.slice(0, m.index) : line;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    const inner = t.slice(1, -1);
    return inner
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t');
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    // Literal TOML string: no escapes.
    return t.slice(1, -1);
  }
  return t;
}

function parseValue(raw: string): string | number {
  const v = unquote(raw);
  // Bare integer (used for bridge_port).
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  return v;
}

/**
 * Parse the TOML subset documented by config.example.toml from `content`.
 * Returns the keys we care about; unknown keys are ignored (forward-compatible).
 */
export function parseTomlSubset(content: string): RawToml {
  const out: RawToml = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith('[')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key || value.length === 0) continue;
    const parsed = parseValue(value);
    switch (key) {
      case 'archive_dir':
        out.archive_dir = parsed as string;
        break;
      case 'age_recipient':
        out.age_recipient = parsed as string;
        break;
      case 'key_file':
        out.key_file = parsed as string;
        break;
      case 'state_file':
        out.state_file = parsed as string;
        break;
      case 'bridge_port':
        out.bridge_port = typeof parsed === 'number' ? parsed : parseInt(parsed as string, 10);
        break;
      case 'namespace':
        out.namespace = parsed as string;
        break;
      case 'expect_account':
        out.expect_account = parsed as string;
        break;
      default:
        // Unknown key — ignore.
        break;
    }
  }
  return out;
}

/**
 * Load configuration from a TOML file.
 *
 * Resolution order for the path:
 *   1. explicit `path` argument, if given;
 *   2. `TB_ARCHIVE_CONFIG` env var, if set;
 *   3. default `~/.config/thunderbird-archive/config.toml`.
 *
 * Throws with a clear message when the file is missing/unreadable or when a
 * required key (`archive_dir` or `age_recipient`) is absent.
 */
export function loadConfig(path?: string): AppConfig {
  const configPath = path ?? process.env[CONFIG_PATH_ENV] ?? DEFAULT_CONFIG_PATH();

  let content: string;
  try {
    content = readFileSync(configPath, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `thunderbird-archive: cannot read config file "${configPath}" (${detail}). ` +
        `Copy config.example.toml to ${DEFAULT_CONFIG_PATH()} (or set ${CONFIG_PATH_ENV}) and fill it in.`,
    );
  }

  const raw = parseTomlSubset(content);

  if (!raw.archive_dir || raw.archive_dir.trim().length === 0) {
    throw new Error(
      `thunderbird-archive: config "${configPath}" is missing required key "archive_dir". ` +
        `It must point INSIDE a cloud-synced folder (e.g. "~/Nextcloud/email-archive").`,
    );
  }
  if (!raw.age_recipient || raw.age_recipient.trim().length === 0) {
    throw new Error(
      `thunderbird-archive: config "${configPath}" is missing required key "age_recipient" ` +
        `(an age1... public key; generate one with \`age-keygen\`).`,
    );
  }

  const rawArchiveDir = expandHome(raw.archive_dir);
  // Namespace: when set, archive_dir is the SYNC ROOT and blobs/state live in
  // <root>/<namespace>/ — lets work + personal share one Nextcloud folder.
  const ns = raw.namespace && raw.namespace.trim().length > 0 ? raw.namespace.trim() : undefined;
  const archiveDir = ns ? join(rawArchiveDir, ns) : rawArchiveDir;
  const cfg: AppConfig = {
    archiveDir,
    ageRecipient: raw.age_recipient.trim(),
    bridgePort: raw.bridge_port ?? DEFAULT_BRIDGE_PORT,
  };
  if (ns) cfg.namespace = ns;
  if (raw.expect_account && raw.expect_account.trim().length > 0) {
    cfg.expectAccount = raw.expect_account.trim();
  }
  if (raw.key_file && raw.key_file.trim().length > 0) {
    cfg.keyFile = expandHome(raw.key_file);
  }
  cfg.stateFile = raw.state_file && raw.state_file.trim().length > 0
    ? expandHome(raw.state_file)
    : join(archiveDir, 'state.jsonl');

  return cfg;
}
