// tests/config-cache.test.ts
// The bridge caches config.toml and re-reads it only when the file's mtime
// changes (per-request re-parsing was the bug this replaced). A config edit
// mid-run must take effect on the next request, not be silently ignored.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHTTPServer, stopHTTPServer } from '../src/bridge/http.ts';

let dir: string;
let configPath: string;
let keyFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tba-cfg-'));
  configPath = join(dir, 'config.toml');
  keyFile = join(dir, 'age-key.txt');
  // A real age identity so key_file is valid and the search path runs to the
  // (empty) index instead of short-circuiting on a missing key.
  const gen = Bun.spawnSync(['age-keygen', '-o', keyFile]);
  expect(gen.exitCode).toBe(0);
  await writeFile(
    configPath,
    `archive_dir = "${join(dir, 'old-archive')}"\nage_recipient = "age1invalid"\nkey_file = "${keyFile}"\n`
  );
  process.env.TB_ARCHIVE_CONFIG = configPath;
});

afterEach(() => {
  stopHTTPServer();
  delete process.env.TB_ARCHIVE_CONFIG;
  void rm(dir, { recursive: true, force: true });
});

describe('bridge config cache', () => {
  it('picks up a config.toml edit without a server restart', async () => {
    const server = startHTTPServer(0);
    const base = `http://127.0.0.1:${server.port}`;

    // First call caches the config (points at a nonexistent old archive).
    await fetch(`${base}/api/archive/search?q=x`);

    // Repoint archive_dir at a real empty dir; the next search must use it.
    const empty = join(dir, 'new-archive');
    await mkdir(empty, { recursive: true });
    await writeFile(
      configPath,
      `archive_dir = "${empty}"\nage_recipient = "age1invalid"\nkey_file = "${keyFile}"\n`
    );
    // Force a detectable mtime change (some filesystems have coarse stamps).
    const now = new Date();
    await utimes(configPath, now, new Date(now.getTime() + 2000));

    const res: any = await fetch(`${base}/api/archive/search?q=x`).then((r) => r.json());
    expect(res.success).toBe(true);
    expect(res.total).toBe(0);
  });
});