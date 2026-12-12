// tests/archive.test.ts
// Self-contained tests for the age-encrypted, content-addressed archive core
// (src/archive.ts).
//
// There is NO pre-existing archive: every test gets a fresh temp dir via
// fs.mkdtemp, and a REAL age identity is generated on the fly with the
// 'age-keygen' CLI (at /usr/local/bin/age-keygen). Blobs are decrypted back
// with the 'age' CLI to assert the round-trip equals the raw input, and
// verifyArchive is exercised against the freshly written archive. Temp dirs
// are removed in afterEach.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { archiveRawMessage, sha256Hex, verifyArchive, blobPathFor, walkBlobs } from '../src/archive.ts';
import type { ArchiveRawMessageResult, VerifyArchiveResult } from '../src/archive.ts';

/** Resolve the age-keygen binary. Neither process.env.PATH nor homedir() is
 *  trustworthy here: WSL sessions spawned from Windows PowerShell inherit the
 *  *Windows* PATH and a Windows-shaped HOME (os.homedir() then returns the
 *  Windows profile path). Probe the absolute locations directly, honour an
 *  explicit AGE_KEYGEN override, and fall back to a bare `age-keygen`. */
function ageKeygenBin(): string {
  const { accessSync } = require('node:fs');
  const { execSync } = require('node:child_process');
  if (process.env.AGE_KEYGEN) return process.env.AGE_KEYGEN;
  const candidates = [
    '/usr/local/bin/age-keygen',
    '/usr/bin/age-keygen',
  ];
  // WSL user homes (os.homedir() lies under PowerShell-spawned WSL).
  try {
    const homes = execSync('ls -d /home/* 2>/dev/null', { encoding: 'utf8' }).trim().split('\n');
    for (const h of homes) candidates.push(`${h}/.local/bin/age-keygen`);
  } catch { /* no /home listing — fine */ }
  for (const c of candidates) {
    if (c && (() => { try { accessSync(c); return true; } catch { return false; } })()) return c;
  }
  return 'age-keygen';
}


interface AgeKeyPair {
  identity: string;
  recipient: string;
}

/** Run a command, feeding optional stdin, and capture stdout. */
function run(
  cmd: string,
  args: string[],
  input?: string | Uint8Array,
): Promise<{ stdout: Buffer; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ stdout: Buffer.concat(chunks), code: code ?? -1 });
    });
    if (input !== undefined) child.stdin?.write(input);
    child.stdin?.end();
  });
}

/** Generate a real age identity pair via the age-keygen CLI. */
async function generateAgeIdentity(): Promise<AgeKeyPair> {
  const res = await run(ageKeygenBin(), []);
  if (res.code !== 0) {
    throw new Error(`age-keygen failed with code ${res.code}`);
  }
  const lines = res.stdout.toString('utf8').split('\n');
  const identity = lines.find((l) => l.startsWith('AGE-SECRET-KEY-1'));
  let recipient: string | undefined;
  for (const line of lines) {
    const m = /\bage1[a-z0-9]{20,}/.exec(line);
    if (m) {
      recipient = m[0];
      break;
    }
  }
  if (!identity || !recipient) {
    throw new Error('could not parse age-keygen output');
  }
  return { identity, recipient };
}

let tmp: string;
let archiveDir: string;
let identityFile: string;
let ageRecipient: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'tb-archive-test-'));
  archiveDir = path.join(tmp, 'archive');
  identityFile = path.join(tmp, 'identity.txt');
  const pair = await generateAgeIdentity();
  ageRecipient = pair.recipient;
  await writeFile(identityFile, `${pair.identity}\n`, 'utf8');
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function listBlobs(): Promise<string[]> {
  return walkBlobs(archiveDir).then((rels) => rels.map((r) => path.basename(r)));
}

describe('walkBlobs', () => {
  it('returns an empty list for a missing archive dir (fresh namespace)', async () => {
    // A namespace that was never written to must not crash search/listing.
    expect(await walkBlobs(path.join(tmp, 'does-not-exist'))).toEqual([]);
  });
});

describe('archiveRawMessage', () => {
  it('writes a <sha256>.age blob whose basename is the sha256 of the raw message', async () => {
    const raw = 'From: sender@example.com\nTo: rcpt@example.com\nSubject: hello\n\nbody\n';
    const hash = await sha256Hex(raw);

    const result = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;

    expect(result.success).toBe(true);
    expect(result.archived).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.hash).toBe(hash);
    expect(path.basename(result.path)).toBe(`${hash}.age`);

    const blobs = await listBlobs();
    expect(blobs).toContain(`${hash}.age`);
  });

  it('round-trips: age --decrypt recovers the exact raw bytes', async () => {
    const raw = `Message-ID: <${Date.now()}@test>\nSubject: round-trip\n\nround trip body\n`;
    const hash = await sha256Hex(raw);

    const result = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(result.success).toBe(true);

    const blobBytes = await readFile(blobPathFor(archiveDir, hash));
    const decrypted = await run('age', ['--decrypt', '-i', identityFile], blobBytes);
    expect(decrypted.code).toBe(0);
    expect(decrypted.stdout.toString('utf8')).toBe(raw);
  });

  it('dedups with an identity: a second archive of the same raw returns skipped:true', async () => {
    const raw = `duplicate content ${Date.now()}\n`;

    const first = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(first.success).toBe(true);
    expect(first.archived).toBe(true);

    const second = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(second.success).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.archived).toBe(false);
    expect(second.hash).toBe(first.hash);

    // Never rewritten, never duplicated.
    const blobs = await listBlobs();
    expect(blobs).toHaveLength(1);
  });

  it('dedups by existence when no identity is configured', async () => {
    const raw = `no-identity dedup content ${Date.now()}\n`;

    const first = (await archiveRawMessage({ raw, archiveDir, ageRecipient })) as ArchiveRawMessageResult;
    expect(first.success).toBe(true);
    expect(first.archived).toBe(true);

    const second = (await archiveRawMessage({ raw, archiveDir, ageRecipient })) as ArchiveRawMessageResult;
    expect(second.success).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.archived).toBe(false);

    const blobs = await listBlobs();
    expect(blobs).toHaveLength(1);
  });

  it('appends state only for archived (not skipped) messages, without leaking content', async () => {
    const raw = 'state test content that must never appear in state.jsonl\n';

    const first = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
      meta: { account: 'acct1', folder: 'Inbox', messageId: 'mail-1' },
    })) as ArchiveRawMessageResult;
    expect(first.archived).toBe(true);

    const second = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(second.skipped).toBe(true);

    const state = await readFile(path.join(archiveDir, 'state.jsonl'), 'utf8');
    const lines = state.split('\n').filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);

    const entry = JSON.parse(lines[0]);
    expect(entry.sha256).toBe(first.hash);
    expect(entry.account).toBe('acct1');
    expect(entry.folder).toBe('Inbox');
    // Privacy: the state file must never carry subject/sender/body.
    expect(JSON.stringify(entry)).not.toContain(raw.trim());
  });
});

describe('verifyArchive', () => {
  it('verifies every blob round-trips to its content hash (verified===1)', async () => {
    const raw = 'verifiable message\n';
    const result = (await archiveRawMessage({
      raw,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(result.success).toBe(true);

    const verify = (await verifyArchive({
      archiveDir,
      ageIdentityFile: identityFile,
    })) as VerifyArchiveResult;

    expect(verify.success).toBe(true);
    expect(verify.total).toBe(1);
    expect(verify.verified).toBe(1);
    expect(verify.corrupted).toHaveLength(0);
  });

  it('reports corruption when a blob decrypts to a different plaintext than its name claims', async () => {
    const rawA = 'corrupt A\n';
    const rawB = 'corrupt B\n';
    const hashA = await sha256Hex(rawA);

    const result = (await archiveRawMessage({
      raw: rawA,
      archiveDir,
      ageRecipient,
      ageIdentityFile: identityFile,
    })) as ArchiveRawMessageResult;
    expect(result.success).toBe(true);

    // Overwrite the blob named <hashA>.age with valid ciphertext for a
    // DIFFERENT plaintext: it decrypts fine but no longer matches its name.
    const encB = await run('age', ['-r', ageRecipient], rawB);
    expect(encB.code).toBe(0);
    await writeFile(blobPathFor(archiveDir, hashA), encB.stdout);

    const verify = (await verifyArchive({
      archiveDir,
      ageIdentityFile: identityFile,
    })) as VerifyArchiveResult;

    expect(verify.success).toBe(true);
    expect(verify.total).toBe(1);
    expect(verify.verified).toBe(0);
    expect(verify.corrupted).toEqual(['' + `${hashA}.age`]);
  });
});
