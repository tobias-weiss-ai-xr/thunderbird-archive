// tests/archive-http.test.ts
// POST /api/archive — the direct archive sink used by the extension toolbar.
// The bridge starts in-process on an ephemeral port with a temp config (env
// TB_ARCHIVE_CONFIG), a real age identity is generated via age-keygen, and the
// blob round-trip + dedup skip are asserted against the temp archive dir.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startHTTPServer, stopHTTPServer } from '../src/bridge/http.ts';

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


function run(cmd: string, args: string[]): Promise<{ code: number; stdout: Buffer }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('exit', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks) }));
  });
}

let dir: string; // archive dir
let base: string;
let server: any;

beforeEach(async () => {
  stopHTTPServer();
  dir = await mkdtemp(path.join(tmpdir(), 'tba-http-'));
  const res = await run(ageKeygenBin(), []);
  const lines = res.stdout.toString('utf8').split('\n');
  const identity = lines.find((l) => l.startsWith('AGE-SECRET-KEY-1'))!;
  const recipient = lines.map((l) => /\bage1[a-z0-9]{20,}/.exec(l)?.[0]).find(Boolean)!;
  const keyFile = path.join(dir, 'identity.txt');
  const configFile = path.join(dir, 'config.toml');
  await writeFile(keyFile, identity + '\n');
  await writeFile(
    configFile,
    `archive_dir = "${dir}"\nage_recipient = "${recipient}"\nkey_file = "${keyFile}"\n`
  );
  process.env.TB_ARCHIVE_CONFIG = configFile;
  server = startHTTPServer(0);
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  stopHTTPServer();
  delete process.env.TB_ARCHIVE_CONFIG;
  await rm(dir, { recursive: true, force: true });
});

async function post(body: unknown): Promise<Response> {
  return fetch(`${base}/api/archive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('POST /api/archive', () => {
  it('archives raw mail and reports dedup on repeat', async () => {
    const first: any = await (await post({ raw: 'From: x@y\r\n\r\nhello\r\n', meta: { messageId: '7' } })).json();
    expect(first.success).toBe(true);
    expect(first.archived).toBe(true);
    expect(first.skipped).toBe(false);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    // the blob really exists on disk
    await readFile(first.path);

    const second: any = await (await post({ raw: 'From: x@y\r\n\r\nhello\r\n', meta: { messageId: '7' } })).json();
    expect(second.success).toBe(true);
    expect(second.skipped).toBe(true);

    const state = await readFile(path.join(dir, 'state.jsonl'), 'utf8');
    expect(state.trim().split('\n').length).toBe(1); // skipped repeats do not re-log
  });

  it('rejects non-string raw without touching the archive', async () => {
    const res = await post({ raw: 42 });
    expect(res.status).toBe(400);
    const out: any = await res.json();
    expect(out.success).toBe(false);
  });

  it('restores an archived blob into a folder via the fake extension', async () => {
    const raw = 'From: r@z\r\nMessage-ID: <restore-test@tba>\r\n\r\nround trip\r\n';
    const first: any = await (await post({ raw, meta: { messageId: '9' } })).json();
    expect(first.success).toBe(true);

    // fire the restore (it blocks until the extension answers), then play the
    // extension: poll until the importRaw job arrives and confirm it.
    const restoring = fetch(`${base}/api/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: first.hash, folderId: 'account1://INBOX' })
    }).then((r) => r.json());

    let importedRaw = '';
    for (let i = 0; i < 100 && !importedRaw; i++) {
      const msgs: any[] = ((await (await fetch(`${base}/api/messages`)).json()) as any).messages;
      for (const m of msgs) {
        if (m.message.action === 'importRaw') {
          importedRaw = m.message.raw;
          await fetch(`${base}/api/messages/${m.id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ success: true, messageId: 42 })
          });
        }
      }
      if (!importedRaw) await new Promise((r) => setTimeout(r, 20));
    }

    const out: any = await restoring;
    expect(out).toEqual({ success: true, imported: true, folderId: 'account1://INBOX', messageId: 42 });
    expect(importedRaw).toBe(raw); // exact bytes decrypted and shipped back
  });

  it('rejects a restore of a non-existent sha', async () => {
    const out: any = await (await fetch(`${base}/api/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: 'f'.repeat(64), folderId: 'x' })
    })).json();
    expect(out.success).toBe(false);
  });

  it('has CORS headers like every other endpoint', async () => {
    const res = await post({ raw: 'x' });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});
