// tests/archive-identity.test.ts — namespace safety checks.
// Covers: namespace path joining, sync-root probe, key-fits-namespace probe,
// and the account marker check.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyNamespace, namespaceIsSafe } from '../src/archive-identity.ts';
import { parseTomlSubset } from '../src/config.ts';
import type { AppConfig } from '../src/config.ts';

let dir: string;

function ageBin(name = 'age'): string {
  const { accessSync } = require('node:fs');
  const candidates = [
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  try {
    const { execSync } = require('node:child_process');
    const homes = execSync('ls -d /home/* 2>/dev/null', { encoding: 'utf8' }).trim().split('\n');
    for (const h of homes) candidates.push(`${h}/.local/bin/${name}`);
  } catch { /* no /home listing */ }
  for (const c of candidates) {
    if (c && (() => { try { accessSync(c); return true; } catch { return false; } })()) return c;
  }
  return name;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tba-ns-'));
});
afterEach(() => {
  void rm(dir, { recursive: true, force: true });
});

describe('config namespace parsing', () => {
  it('joins namespace onto archive_dir as the sync root', async () => {
    const { loadConfig } = await import('../src/config.ts');
    const cfgPath = join(dir, 'config.toml');
    await writeFile(cfgPath, [
      `archive_dir = "${dir}/syncroot"`,
      'age_recipient = "age1test"',
      'namespace = "personal"',
      '',
    ].join('\n'));
    const cfg = loadConfig(cfgPath);
    expect(cfg.archiveDir).toBe(join(dir, 'syncroot', 'personal'));
    expect(cfg.namespace).toBe('personal');
  });

  it('without namespace, archive_dir is used as-is', async () => {
    const { loadConfig } = await import('../src/config.ts');
    const cfgPath = join(dir, 'config.toml');
    await writeFile(cfgPath, [
      `archive_dir = "${dir}/plain"`,
      'age_recipient = "age1test"',
      '',
    ].join('\n'));
    const cfg = loadConfig(cfgPath);
    expect(cfg.archiveDir).toBe(join(dir, 'plain'));
    expect(cfg.namespace).toBeUndefined();
  });

  it('parses expect_account', () => {
    const raw = parseTomlSubset('expect_account = "next.hessenbox.de"\n');
    expect(raw.expect_account).toBe('next.hessenbox.de');
  });
});

describe('verifyNamespace', () => {
  it('passes for an empty namespace with no key (fresh archive)', async () => {
    const nsDir = join(dir, 'sync', 'work');
    await mkdir(nsDir, { recursive: true });
    const cfg: AppConfig = { archiveDir: nsDir, ageRecipient: 'age1x', bridgePort: 8642 };
    expect(await namespaceIsSafe(cfg)).toBe(true);
  });

  it('fails when the sync root does not exist (namespaced config)', async () => {
    // archiveDir = <root>/email-archive/work ; sync root = <root> (two up).
    const cfg: AppConfig = {
      archiveDir: join(dir, 'no-such-root', 'email-archive', 'work'),
      ageRecipient: 'age1x',
      bridgePort: 8642,
      namespace: 'work',
    };
    const problems = await verifyNamespace(cfg);
    expect(problems.some((p) => p.check === 'sync-root')).toBe(true);
  });

  it('fails when the key cannot decrypt an existing blob', async () => {
    // Generate key A, encrypt a blob into the namespace, then probe with key B.
    const nsDir = join(dir, 'sync', 'work');
    await mkdir(nsDir, { recursive: true });
    const keyA = join(dir, 'keyA.txt');
    const keyB = join(dir, 'keyB.txt');
    const genA = spawnSync(ageBin('age-keygen'), ['-o', keyA], { encoding: 'utf8' });
    const genB = spawnSync(ageBin('age-keygen'), ['-o', keyB], { encoding: 'utf8' });
    // age-keygen prints the public key on stderr (v1.x) — check both streams.
    const pubA = /public key: (age1\w+)/i.exec(genA.stdout + genA.stderr)![1];
    void pubA;
    // Encrypt a small blob to key A using the age CLI directly.
    const enc = spawnSync(ageBin(), ['-r', pubA], { input: 'hello' });
    expect(enc.status).toBe(0);
    await writeFile(join(nsDir, 'aa' + '0'.repeat(62) + '.age'), enc.stdout);

    const cfgWithB: AppConfig = {
      archiveDir: nsDir,
      ageRecipient: pubA,
      bridgePort: 8642,
      keyFile: keyB, // WRONG key
    };
    const problems = await verifyNamespace(cfgWithB);
    expect(problems.some((p) => p.check === 'key')).toBe(true);

    // With the RIGHT key it passes.
    const cfgWithA: AppConfig = { ...cfgWithB, keyFile: keyA };
    expect(await namespaceIsSafe(cfgWithA)).toBe(true);
  });

  it('account check passes when the marker file matches', async () => {
    // sync root = two levels up from archiveDir (<root>/email-archive/personal).
    const sync = join(dir, 'sync');
    const nsDir = join(sync, 'email-archive', 'personal');
    await mkdir(nsDir, { recursive: true });
    await writeFile(join(sync, '.thunderbird-archive-account'), 'account = next.hessenbox.de\n');
    const cfg: AppConfig = {
      archiveDir: nsDir,
      ageRecipient: 'age1x',
      bridgePort: 8642,
      namespace: 'personal',
      expectAccount: 'next.hessenbox.de',
    };
    expect(await namespaceIsSafe(cfg)).toBe(true);
  });

  it('account check fails when the marker is missing/mismatched', async () => {
    const sync = join(dir, 'sync');
    const nsDir = join(sync, 'email-archive', 'personal');
    await mkdir(nsDir, { recursive: true });
    await writeFile(join(sync, '.thunderbird-archive-account'), 'account = other.example.com\n');
    // Hermetic: point HOME at an empty dir so the best-effort nextcloud.cfg
    // fallback cannot accidentally match the expected account.
    const fakeHome = join(dir, 'fakehome');
    await mkdir(fakeHome, { recursive: true });
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const cfg: AppConfig = {
        archiveDir: nsDir,
        ageRecipient: 'age1x',
        bridgePort: 8642,
        namespace: 'personal',
        expectAccount: 'next.hessenbox.de',
      };
      const problems = await verifyNamespace(cfg);
      expect(problems.some((p) => p.check === 'account')).toBe(true);
    } finally {
      process.env.HOME = prevHome;
    }
  });
});