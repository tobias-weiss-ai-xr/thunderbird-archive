/**
 * T3 — Archive core (pure, testable).
 *
 * age-encrypted, content-addressed archive following the ARCHIVE CORE CONTRACT
 * in AGENTS.md:
 *   - sha256Hex(raw): sha256 hex of the plaintext bytes
 *   - archiveRawMessage: encrypt via the `age` CLI, write <archiveDir>/<hash>.age,
 *     append one JSON line to <archiveDir>/state.jsonl
 *   - verifyArchive: decrypt every `*.age` blob with the identity and confirm
 *     the plaintext sha256 matches the file name
 *
 * Privacy hard rule: state.jsonl NEVER records message headers / body.
 */

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/** sha256 hex digest of the raw plaintext (as UTF-8 string or bytes). */
export function sha256Hex(raw: Uint8Array | string): Promise<string> {
  return Promise.resolve().then(() => {
    const hash = createHash('sha256');
    if (typeof raw === 'string') {
      hash.update(raw, 'utf8');
    } else {
      hash.update(raw);
    }
    return hash.digest('hex');
  });
}

interface AgeResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

/** Whether a thrown error is "the age binary could not be spawned". */
function isBinaryMissing(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Resolve the `age` binary. PATH is not trustworthy everywhere: WSL sessions
 * spawned from Windows PowerShell inherit the *Windows* PATH, so a bare
 * `age` can be ENOENT even though age is installed. Probe the usual install
 * locations, honour an explicit AGE_BIN override, then fall back to a bare
 * `age` (spawn resolves it via PATH).
 */
function resolveAgeBin(): string {
  if (process.env.AGE_BIN) return process.env.AGE_BIN;
  const { accessSync } = require('node:fs');
  const candidates = ['/usr/local/bin/age', '/usr/bin/age'];
  try {
    const { execSync } = require('node:child_process');
    const homes = execSync('ls -d /home/* 2>/dev/null', { encoding: 'utf8' }).trim().split('\n');
    for (const h of homes) candidates.push(`${h}/.local/bin/age`);
  } catch {
    /* no /home listing — fine */
  }
  for (const c of candidates) {
    if (c && (() => { try { accessSync(c); return true; } catch { return false; } })()) return c;
  }
  return 'age';
}

/**
 * Shell out to the `age` CLI. Plaintext is only ever piped over stdin and is
 * never written to disk by this module.
 */
function runAge(args: string[], input?: string | Uint8Array): Promise<AgeResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(resolveAgeBin(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        resolve({
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          code: code ?? -1,
        });
      }
    });

    if (input !== undefined) {
      child.stdin?.write(input);
    }
    child.stdin?.end();
  });
}

/**
 * Sharded blob path: <archiveDir>/<sha[0:2]>/<sha>.age.
 * 256 subdirectories keep any single folder well below the shell/filesystem
 * limits (17k+ files in one dir caused "Argument list too long" in ls and
 * stressed the Nextcloud sync client). Content addressing is unchanged.
 */
export function blobPathFor(archiveDir: string, hash: string): string {
  return path.join(archiveDir, hash.slice(0, 2), `${hash}.age`);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Number of state entries already recorded (used as the next id). */
async function nextStateId(archiveDir: string): Promise<number> {
  try {
    const content = await readFile(path.join(archiveDir, 'state.jsonl'), 'utf8');
    return content
      .split('\n')
      .filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

async function appendStateLine(archiveDir: string, entry: Record<string, unknown>): Promise<void> {
  const stateFile = path.join(archiveDir, 'state.jsonl');
  const handle = await open(stateFile, 'a');
  try {
    await handle.write(`${JSON.stringify(entry)}\n`);
  } finally {
    await handle.close();
  }
}

export interface ArchiveMeta {
  account?: string;
  folder?: string;
  messageId?: string;
  date?: string;
}

export interface ArchiveRawMessageOptions {
  raw: string;
  archiveDir: string;
  ageRecipient: string;
  ageIdentityFile?: string;
  meta?: ArchiveMeta;
}

export interface ArchiveRawMessageResult {
  success: true;
  hash: string;
  path: string;
  archived: boolean;
  skipped: boolean;
}

export type ArchiveRawMessageOutcome = ArchiveRawMessageResult | { success: false; error: string };

/**
 * Archive one raw RFC822 message as an age-encrypted, content-addressed blob.
 *
 * Dedup: if the blob already exists and we have no identity we trust its
 * existence; with an identity we decrypt it and confirm the plaintext sha256
 * equals `hash`. In both cases we return { skipped: true } and never rewrite.
 * A corrupted existing blob (identity present, hash mismatch) is re-encrypted.
 */
export async function archiveRawMessage(opts: ArchiveRawMessageOptions): Promise<ArchiveRawMessageOutcome> {
  const { raw, archiveDir, ageRecipient, ageIdentityFile, meta } = opts;

  let hash: string;
  try {
    hash = await sha256Hex(raw);
  } catch (err) {
    return { success: false, error: `failed to hash message: ${String(err)}` };
  }

  try {
    await mkdir(archiveDir, { recursive: true });
  } catch (err) {
    return { success: false, error: `failed to create archive dir: ${String(err)}` };
  }

  const blobPath = blobPathFor(archiveDir, hash);
  await mkdir(path.dirname(blobPath), { recursive: true });

  // ---- Dedup guard ---------------------------------------------------------
  if (await exists(blobPath)) {
    if (ageIdentityFile) {
      let decrypted: Buffer;
      try {
        const blobBytes = await readFile(blobPath);
        const result = await runAge(['--decrypt', '-i', ageIdentityFile], blobBytes);
        if (result.code !== 0) {
          // Could not decrypt the existing blob — re-encrypt to repair it.
          return encryptBlob(raw, hash, blobPath, ageRecipient, archiveDir, meta, true);
        }
        decrypted = result.stdout;
      } catch (err) {
        return { success: false, error: `failed to verify existing blob: ${String(err)}` };
      }
      const check = createHash('sha256').update(decrypted).digest('hex');
      if (check === hash) {
        return { success: true, hash, path: blobPath, archived: false, skipped: true };
      }
      // Hash mismatch: the blob is corrupted — repair by re-encrypting.
      return encryptBlob(raw, hash, blobPath, ageRecipient, archiveDir, meta, true);
    }
    // No identity configured: trust the existing blob's existence.
    return { success: true, hash, path: blobPath, archived: false, skipped: true };
  }

  return encryptBlob(raw, hash, blobPath, ageRecipient, archiveDir, meta, false);
}

async function encryptBlob(
  raw: string,
  hash: string,
  blobPath: string,
  ageRecipient: string,
  archiveDir: string,
  meta: ArchiveMeta | undefined,
  wasDeduplicated: boolean,
): Promise<ArchiveRawMessageOutcome> {
  // Encrypt via the age CLI: pipe plaintext to stdin, capture ciphertext.
  let ciphertext: Buffer;
  try {
    const result = await runAge(['-r', ageRecipient], raw);
    if (result.code !== 0) {
      return { success: false, error: `age encryption failed: ${result.stderr.trim() || `exit code ${result.code}`}` };
    }
    ciphertext = result.stdout;
  } catch (err) {
    if (isBinaryMissing(err)) {
      return { success: false, error: 'age CLI not found on PATH' };
    }
    return { success: false, error: `age encryption failed: ${String(err)}` };
  }

  // Written encrypted output only — plaintext never touches disk. Write the
  // tmp file in the archive dir so the final rename stays on one filesystem
  // (atomic across devices is not).
  const tmpPath = `${blobPath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const handle = await open(tmpPath, 'w');
    try {
      await handle.write(ciphertext);
    } finally {
      await handle.close();
    }
    const renamed = await tryRename(tmpPath, blobPath);
    if (!renamed) {
      // Another writer won the race; the blob is already on disk.
      return { success: true, hash, path: blobPath, archived: false, skipped: true };
    }
  } catch (err) {
    return { success: false, error: `failed to write blob: ${String(err)}` };
  }

  // ---- Append state (only whitelisted metadata, never message headers/body) --
  try {
    const id = await nextStateId(archiveDir);
    await appendStateLine(archiveDir, {
      id,
      account: meta?.account ?? '',
      folder: meta?.folder ?? '',
      messageId: meta?.messageId ?? '',
      date: meta?.date ?? '',
      sha256: hash,
      path: blobPath,
    });
  } catch (err) {
    return { success: false, error: `failed to append state: ${String(err)}` };
  }

  return {
    success: true,
    hash,
    path: blobPath,
    archived: true,
    skipped: wasDeduplicated,
  };
}

async function tryRename(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch {
    if (await exists(to)) {
      await rm(from, { force: true });
      return false;
    }
    throw new Error(`could not rename ${from} -> ${to}`);
  }
}

export interface VerifyArchiveOptions {
  archiveDir: string;
  ageIdentityFile: string;
}

export interface VerifyArchiveResult {
  success: true;
  total: number;
  verified: number;
  corrupted: string[];
}

export type VerifyArchiveOutcome = VerifyArchiveResult | { success: false; error: string };

/**
 * Decrypt every `*.age` blob in archiveDir with the identity and confirm the
 * plaintext sha256 matches the blob file name.
 */
/** Recursively list *.age files relative to archiveDir (sharded layout). */
export async function walkBlobs(archiveDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(archiveDir, { withFileTypes: true });
  } catch (err) {
    // A missing archive dir is not an error for listing: a fresh namespace
    // simply has no blobs yet. Callers that MUST have the dir (archiving)
    // create it explicitly.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      for (const inner of await walkBlobs(path.join(archiveDir, entry.name))) {
        out.push(path.join(entry.name, inner));
      }
    } else if (entry.name.endsWith('.age')) {
      out.push(entry.name);
    }
  }
  return out;
}

export async function verifyArchive(opts: VerifyArchiveOptions): Promise<VerifyArchiveOutcome> {
  const { archiveDir, ageIdentityFile } = opts;

  let blobs: string[];
  try {
    blobs = await walkBlobs(archiveDir);
  } catch (err) {
    return { success: false, error: `failed to read archive dir: ${String(err)}` };
  }

  let total = 0;
  let verified = 0;
  const corrupted: string[] = [];

  for (const name of blobs) {
    total += 1;
    const rel = name; // <prefix>/<hash>.age relative to archiveDir
    const expectedHash = path.basename(rel).slice(0, -'.age'.length);
    const blobPath = path.join(archiveDir, rel);
    const label = path.basename(rel);
    try {
      const blobBytes = await readFile(blobPath);
      const result = await runAge(['--decrypt', '-i', ageIdentityFile], blobBytes);
      if (result.code !== 0) {
        corrupted.push(label);
        continue;
      }
      const actualHash = createHash('sha256').update(result.stdout).digest('hex');
      if (actualHash === expectedHash) {
        verified += 1;
      } else {
        corrupted.push(label);
      }
    } catch (err) {
      corrupted.push(label);
    }
  }

  return { success: true, total, verified, corrupted };
}
