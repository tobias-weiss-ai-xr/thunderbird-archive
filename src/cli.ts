#!/usr/bin/env bun
// cli.ts — search and display the encrypted archive.
//
// Privacy model reminder: <archiveDir>/state.jsonl deliberately contains NO
// message headers. So searching means decrypting the blobs — which is fine
// locally (the key is here). To make that instant after the first pass, a
// header index is cached at ~/.cache/thunderbird-archive/index.json — local
// only, never inside the cloud-synced archive dir.
//
// Usage:
//   bun run src/cli.ts search <text>        subject/from/to/date match list
//   bun run src/cli.ts show <sha[:prefix]>  print the full raw message
//   bun run src/cli.ts open <sha[:prefix]>  open the message in your mail app (.eml)
//   bun run src/cli.ts restore <sha> <folderId>  re-import into TB (needs running server)
//   bun run src/cli.ts reindex              force a fresh index build

import { createHash } from 'node:crypto';
import { ageBin } from './age-bin.ts';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { loadConfig } from './config.ts';
import { blobPathFor, walkBlobs } from './archive.ts';

export interface IndexEntry {
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
}
export type Index = Record<string, IndexEntry>; // sha256 -> headers

/**
 * Header index cache location. Per archive dir (hashed) — one global file
 * would let two archives (or two test servers) overwrite each other's index.
 */
export function indexFileFor(archiveDir: string): string {
  const slug = createHash('sha256').update(archiveDir).digest('hex').slice(0, 16);
  return join(homedir(), '.cache', 'thunderbird-archive', `index-${slug}.json`);
}

/** state.jsonl lives next to the blobs (config `state_file` overrides). */
export function statePath(config: { archiveDir: string; stateFile?: string }): string {
  return config.stateFile ?? join(config.archiveDir, 'state.jsonl');
}

export function ageDecrypt(file: string, keyFile: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ageBin(), ['--decrypt', '-i', keyFile, file]);
    } catch (err) {
      reject(err);
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => process.stderr.write(c));
    child.on('error', reject); // ENOENT (age not installed) etc. — 'exit' never fires then
    child.on('exit', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`age exit ${code}`))
    );
  });
}

/** Decode the common RFC 2047 encoded-word forms (UTF-8 B/Q). */
export function decodeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_all, charset, enc, b64) => {
    try {
      const buf =
        enc.toUpperCase() === 'B'
          ? Buffer.from(b64, 'base64')
          : Buffer.from(
              b64.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16))),
              'binary'
            );
      return new TextDecoder(String(charset).toLowerCase() === 'utf-8' ? 'utf-8' : 'latin1').decode(buf);
    } catch {
      return _all;
    }
  });
}

/** Parse the folded header block of a raw RFC 822 message. */
export function parseHeaders(raw: string): IndexEntry {
  const block = raw.split(/\r?\n\r?\n/, 1)[0];
  // unfold continuation lines
  const lines = block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  const get = (name: string) => {
    const line = lines.find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ':'));
    return line ? decodeHeader(line.slice(name.length + 1).trim()) : undefined;
  };
  return { from: get('From'), to: get('To'), subject: get('Subject'), date: get('Date') };
}

/** Read the raw blob for every hash not yet indexed; returns the updated index. */
export async function buildIndex(archiveDir: string, keyFile: string, index: Index, indexFile?: string): Promise<Index> {
  const file = indexFile ?? indexFileFor(archiveDir);
  const files = await walkBlobs(archiveDir);
  let pending = 0;
  for (const f of files) {
    const sha = f.slice(f.lastIndexOf('/') + 1, -'.age'.length);
    if (index[sha]) continue;
    pending++;
    try {
      const raw = await ageDecrypt(join(archiveDir, f), keyFile);
      index[sha] = parseHeaders(raw);
    } catch (err) {
      console.error(`skip ${sha}: ${String(err)}`);
    }
    if (pending % 500 === 0) console.error(`indexed ${pending}/${files.length} new blobs…`);
  }
  // Atomic write: a half-written index would parse as garbage on the next
  // run and silently rebuild from scratch.
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(index));
  await rename(tmp, file);
  return index;
}

export async function loadIndex(archiveDir: string, keyFile: string, force = false): Promise<Index> {
  const indexFile = indexFileFor(archiveDir);
  let index: Index = {};
  if (!force) {
    try {
      index = JSON.parse(await readFile(indexFile, 'utf8'));
    } catch {
      /* first run */
    }
  }
  const blobs = (await walkBlobs(archiveDir)).map((f) => f.slice(f.lastIndexOf('/') + 1, -4));
  if (force || blobs.some((b) => !index[b])) await buildIndex(archiveDir, keyFile, index, indexFile);
  return index;
}

export async function loadStateMap(config: { archiveDir: string; stateFile?: string }): Promise<Record<string, { folder?: string; messageId?: string }>> {
  const map: Record<string, { folder?: string; messageId?: string }> = {};
  try {
    for (const line of (await readFile(statePath(config), 'utf8')).split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      map[rec.sha256] = { folder: rec.folder, messageId: rec.messageId };
    }
  } catch {
    /* no state file yet */
  }
  return map;
}

const clip = (s: string | undefined, n: number) => (s ?? '').padEnd(n).slice(0, n);

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const config = loadConfig();
  if (!config.keyFile) {
    console.error('key_file is required in config.toml for decryption/search');
    process.exit(1);
  }
  if (!cmd || cmd === 'help' || cmd === '-h') {
    console.log('usage: bun run src/cli.ts search <text> | show <sha> | open <sha> | restore <sha> <folder> | reindex');
    return;
  }
  if (cmd === 'reindex') {
    await loadIndex(config.archiveDir, config.keyFile, true);
    console.log('index rebuilt:', indexFileFor(config.archiveDir));
    return;
  }
  const index = await loadIndex(config.archiveDir, config.keyFile);
  if (cmd === 'search') {
    const q = args.join(' ').toLowerCase();
    if (!q) {
      console.error('search needs a text argument');
      process.exit(1);
    }
    const state = await loadStateMap(config);
    const hits = Object.entries(index)
      .filter(([, e]) => [e.from, e.to, e.subject, e.date].some((v) => v?.toLowerCase().includes(q)))
      .sort((a, b) => (b[1].date ?? '').localeCompare(a[1].date ?? ''));
    for (const [sha, e] of hits) {
      console.log(
        `${clip(e.date, 31)} ${clip(e.from, 38)} ${clip(e.subject, 72)} ${sha.slice(0, 12)} ${state[sha]?.folder ?? ''}`
      );
    }
    console.log(`\n${hits.length} Treffer (${Object.keys(index).length} blobs indexiert)`);
    return;
  }
  if (cmd === 'restore') {
    const prefix = args[0];
    const folderId = args[1];
    if (!prefix || !folderId) {
      console.error('usage: cli.ts restore <sha[:prefix]> <folderId>');
      process.exit(1);
    }
    const sha = Object.keys(index).find((s) => s.startsWith(prefix));
    if (!sha) {
      console.error(`no blob with hash prefix: ${prefix}`);
      process.exit(1);
    }
    const res = await fetch(join('http://127.0.0.1', String(config.bridgePort), 'api/restore'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha, folderId })
    });
    const out: any = await res.json();
    console.log(out.success ? `wiederhergestellt: ${sha.slice(0, 12)}… → ${folderId}` : `FEHLER: ${out.error}`);
    process.exit(out.success ? 0 : 1);
  }
  if (cmd === 'open') {
    const prefix = args[0];
    const sha = Object.keys(index).find((s) => s.startsWith(prefix || ''));
    if (!sha) {
      console.error(`no blob with hash prefix: ${prefix}`);
      process.exit(1);
    }
    const raw = await ageDecrypt(blobPathFor(config.archiveDir, sha), config.keyFile);
    const tmp = join(tmpdir(), `archiv-${sha.slice(0, 12)}.eml`);
    await writeFile(tmp, raw);
    spawn('xdg-open', [tmp], { detached: true, stdio: 'ignore' }).unref();
    console.log(`geöffnet: ${tmp}`);
    return;
  }
  if (cmd === 'show') {
    const prefix = args[0];
    const sha = Object.keys(index).find((s) => s.startsWith(prefix));
    if (!sha) {
      console.error(`no blob with hash prefix: ${prefix}`);
      process.exit(1);
    }
    process.stdout.write(await ageDecrypt(blobPathFor(config.archiveDir, sha), config.keyFile));
    return;
  }
  console.error(`unknown command: ${cmd}`);
  process.exit(1);
}

if (import.meta.main) await main();
