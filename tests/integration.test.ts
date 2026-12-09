// tests/integration.test.ts
// End-to-end: the tool handlers from src/index.ts driven through a real
// in-process bridge and a real age identity, with this test standing in for
// the Thunderbird extension.
//
// The bridge is started on an ephemeral port (startHTTPServer(0)); the test
// connects by polling GET /api/messages once, starts a tool handler, polls the
// queued message, POSTs a fake { success: true, ... } response back, and
// asserts the handler resolves. archive_email / verify_archive write real age
// blobs into a fresh temp archive dir configured via TB_ARCHIVE_CONFIG.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getTool, startHTTPServer, stopHTTPServer } from '../src/index.ts';
import { sha256Hex } from '../src/archive.ts';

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
let base: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'tb-integration-test-'));
  archiveDir = path.join(tmp, 'archive');
  identityFile = path.join(tmp, 'identity.txt');
  const pair = await generateAgeIdentity();
  ageRecipient = pair.recipient;
  await writeFile(identityFile, `${pair.identity}\n`, 'utf8');

  // Point the tool handlers (src/index.ts loads config lazily on first call)
  // at our fresh temp archive + key via the TB_ARCHIVE_CONFIG env override.
  const configFile = path.join(tmp, 'config.toml');
  await writeFile(
    configFile,
    [
      `archive_dir = "${archiveDir}"`,
      `age_recipient = "${ageRecipient}"`,
      `key_file = "${identityFile}"`,
      '',
    ].join('\n'),
    'utf8',
  );
  process.env.TB_ARCHIVE_CONFIG = configFile;
  process.env.ENABLE_HTTP_SERVER = 'false';
});

afterAll(async () => {
  delete process.env.TB_ARCHIVE_CONFIG;
  await rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  stopHTTPServer();
  const server: any = startHTTPServer(0);
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  stopHTTPServer();
});

interface PolledMessage {
  id: string;
  message: Record<string, unknown>;
}

async function pollMessages(): Promise<PolledMessage[]> {
  const res = await fetch(`${base}/api/messages`);
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { messages: PolledMessage[] };
  return body.messages;
}

async function postResponse(id: string, response: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${base}/api/messages/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(response),
  });
  expect(res.ok).toBe(true);
}

describe('integration: tool handlers over the in-process bridge', () => {
  it('archive_email fetches via the bridge and writes a content-addressed age blob', async () => {
    await pollMessages(); // connect, like the extension does

    const raw = 'From: sender@example.com\nTo: rcpt@example.com\nSubject: integration\n\nbody\n';
    const handler = getTool('archive_email')!.handler;
    const pending = handler({ messageId: 'mail-1', account: 'acct1', folder: 'Inbox' });

    const polled = await pollMessages();
    expect(polled).toHaveLength(1);
    const { id, message } = polled[0];
    expect(message.action).toBe('fetchRaw');
    expect(message.messageId).toBe('mail-1');

    await postResponse(id, { success: true, raw });

    const result = await pending;
    expect(result.archived).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.hash).toBe(await sha256Hex(raw));
    expect(path.basename(result.path)).toBe(`${result.hash}.age`);
  });

  it('fetch_message resolves the raw message through the correlation', async () => {
    await pollMessages(); // connect

    const raw = 'fetched raw message\n';
    const handler = getTool('fetch_message')!.handler;
    const pending = handler({ messageId: 'mail-2' });

    const polled = await pollMessages();
    expect(polled).toHaveLength(1);
    await postResponse(polled[0].id, { success: true, raw });

    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.raw).toBe(raw);
  });

  it('verify_archive handler round-trips the archived blob (verified===1)', async () => {
    // Start from a clean archive dir so this test sees exactly one blob.
    await rm(archiveDir, { recursive: true, force: true });

    await pollMessages(); // connect

    const raw = 'integration verify body\n';
    const archiveHandler = getTool('archive_email')!.handler;
    const archiving = archiveHandler({ messageId: 'mail-3' });

    const polled = await pollMessages();
    expect(polled).toHaveLength(1);
    await postResponse(polled[0].id, { success: true, raw });
    const archived = await archiving;
    expect(archived.archived).toBe(true);

    const verifyHandler = getTool('verify_archive')!.handler;
    const verify = await verifyHandler({});
    expect(verify.success).toBe(true);
    expect(verify.total).toBe(1);
    expect(verify.verified).toBe(1);
    expect(verify.corrupted).toHaveLength(0);
  });

  it('list_accounts returns NOT_CONNECTED_ERROR shape when handlers run before any poll', async () => {
    // Do NOT poll first: the extension has not connected yet.
    const handler = getTool('list_accounts')!.handler;
    const result = await handler({});
    expect(result.success).toBe(false);
    expect(result.error).toContain('not connected');
  });
});
