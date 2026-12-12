/**
 * archive-identity.ts — startup safety checks for the archive namespace.
 *
 * Problem this solves: several machines archive into ONE shared cloud-sync
 * folder (e.g. one Nextcloud account on several hosts). Without checks, a
 * machine with the WRONG age key or pointed at the WRONG account's sync folder
 * would silently write blobs nobody can read, or collide with another
 * machine's namespace.
 *
 * `verifyNamespace` runs at server start and returns a list of fatal problems
 * (empty = OK). It checks, in order:
 *
 *   1. SYNC ROOT IS REAL — the configured archive dir's parent (the sync root)
 *      must exist and be a directory. Catches a stale drive letter / moved
 *      sync folder instead of silently recreating an empty tree.
 *   2. ACCOUNT MATCHES — if `expectAccount` is set, a marker file the sync
 *      client drops (or any file whose content contains the account string)
 *      must be present under the sync root. We look for the account string in
 *      the Nextcloud client's account list when reachable; otherwise we accept
 *      a `.thunderbird-archive-account` marker file the operator can place.
 *   3. KEY FITS THE NAMESPACE — if the namespace already contains blobs, we
 *      decrypt ONE sample with the configured identity and confirm it yields
 *      a valid plaintext. A mismatch means the key does not belong to this
 *      namespace (wrong machine / regenerated key) -> fatal.
 *
 * Everything is read-only; nothing is written or deleted here.
 */

import { readdir, readFile, access, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { AppConfig } from './config.ts';

export interface NamespaceProblem {
  check: 'sync-root' | 'account' | 'key';
  message: string;
}

/** Does `p` exist and is it a directory? */
async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** First *.age blob under archiveDir (recursive, sharded layout), or null. */
async function firstBlob(archiveDir: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(archiveDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith('.age')) return join(archiveDir, e.name);
    if (e.isDirectory()) {
      const inner = await firstBlob(join(archiveDir, e.name));
      if (inner) return inner;
    }
  }
  return null;
}

/** Decrypt a blob with the identity; resolve true if it yields non-empty output. */
function canDecrypt(file: string, keyFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('age', ['--decrypt', '-i', keyFile, file], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(false);
      return;
    }
    let ok = false;
    child.stdout?.on('data', () => {
      ok = true;
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0 && ok));
  });
}

/**
 * Look for the expected account marker under the sync root. Two mechanisms:
 *   - an explicit `.thunderbird-archive-account` file whose content contains
 *     the account string (operator-placed, portable across machines); OR
 *   - the Nextcloud client's own account store, when this is a Linux host with
 *     the client installed (best-effort; ignored when absent).
 * Returns true when the account string is confirmed present.
 */
async function accountMatches(syncRoot: string, expect: string): Promise<boolean> {
  // 1. Operator-placed marker file (works everywhere, including Windows).
  try {
    const marker = await readFile(join(syncRoot, '.thunderbird-archive-account'), 'utf8');
    if (marker.includes(expect)) return true;
  } catch {
    /* no marker — fall through */
  }
  // 2. Best-effort: Nextcloud client config on Linux (~/.config/nextcloud.cfg).
  for (const cfgPath of [
    join(process.env.HOME ?? '', '.config', 'nextcloud', 'nextcloud.cfg'),
    join(process.env.HOME ?? '', '.config', 'Nextcloud', 'nextcloud.cfg'),
  ]) {
    try {
      const cfg = await readFile(cfgPath, 'utf8');
      if (cfg.includes(expect)) return true;
    } catch {
      /* not present */
    }
  }
  return false;
}

/**
 * Look for the account marker by walking UP from the archive dir: the sync
 * root may be the archive dir itself, its parent, or grandparent (depends on
 * whether archive_dir points AT the sync root or somewhere INSIDE it).
 * Returns the first ancestor (archiveDir, archiveDir/.., archiveDir/../..)
 * that contains a matching marker, or null.
 */
async function findAccountMarker(archiveDir: string, expect: string): Promise<boolean> {
  let cur = archiveDir;
  for (let up = 0; up <= 2; up++) {
    if (await accountMatches(cur, expect)) return true;
    cur = join(cur, '..');
  }
  return false;
}

/**
 * Run all namespace checks. Returns [] when the namespace is safe to use.
 * Never throws — every failure becomes a NamespaceProblem.
 */
export async function verifyNamespace(cfg: AppConfig): Promise<NamespaceProblem[]> {
  const problems: NamespaceProblem[] = [];

  // 1. Sync root must exist. The sync root is the archive dir or one of its
  //    ancestors (archive_dir may point AT the sync root or somewhere INSIDE
  //    it). With a namespace we require at least one existing ancestor.
  if (cfg.namespace) {
    let cur = cfg.archiveDir;
    let found = false;
    for (let up = 0; up <= 2; up++) {
      if (await isDir(cur)) { found = true; break; }
      cur = join(cur, '..');
    }
    if (!found) {
      problems.push({
        check: 'sync-root',
        message: `no existing sync-root ancestor for "${cfg.archiveDir}" — ` +
          `is the Nextcloud sync folder mounted at the configured path?`,
      });
    }
  }

  // 2. Account match (only when expectAccount is configured). The marker may
  //    live at the archive dir, its parent, or grandparent — walk up.
  if (cfg.expectAccount && cfg.namespace) {
    const ok = await findAccountMarker(cfg.archiveDir, cfg.expectAccount);
    if (!ok) {
      problems.push({
        check: 'account',
        message: `expected account "${cfg.expectAccount}" not found at or above the archive ` +
          `dir (${cfg.archiveDir}). Refusing to archive into a possibly-wrong account. Place a ` +
          `.thunderbird-archive-account file containing "${cfg.expectAccount}" in the sync ` +
          `root, or fix expect_account/archive_dir.`,
      });
    }
  }

  // 3. Key fits the namespace: if blobs already exist, one must decrypt.
  if (cfg.keyFile) {
    const sample = await firstBlob(cfg.archiveDir);
    if (sample) {
      const ok = await canDecrypt(sample, cfg.keyFile);
      if (!ok) {
        problems.push({
          check: 'key',
          message: `the configured key_file cannot decrypt an existing blob in the namespace ` +
            `(${sample}). The key does not belong to this archive — wrong machine, or the ` +
            `namespace was created with a different key. Refusing to write unreadable blobs.`,
        });
      }
    }
  }

  return problems;
}

/** Convenience: true when the namespace passes every check. */
export async function namespaceIsSafe(cfg: AppConfig): Promise<boolean> {
  return (await verifyNamespace(cfg)).length === 0;
}

// re-export for callers that only need the existence probe
export async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}