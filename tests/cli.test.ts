// tests/cli.test.ts — pure header parsing for the archive search index.
// (Index building is just age --decrypt + these functions; the real run is
// exercised on a live archive.)

import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { decodeHeader, parseHeaders } from '../src/cli.ts';

describe('parseHeaders', () => {
  it('extracts folded headers from the raw block only', () => {
    const raw =
      'From: Alice <alice@example.com>\r\n' +
      'To: bob@example.com\r\n' +
      'Subject: Meeting\r\n' +
      ' Followed by continuation\r\n' +
      'Date: Mon, 1 Dec 2026 10:00:00 +0100\r\n' +
      '\r\n' +
      'body text mentioning Subject: fake\r\n';
    const e = parseHeaders(raw);
    expect(e.from).toBe('Alice <alice@example.com>');
    expect(e.subject).toBe('Meeting Followed by continuation');
    expect(e.date).toBe('Mon, 1 Dec 2026 10:00:00 +0100');
  });

  it('decodes RFC 2047 encoded words (B and Q, UTF-8)', () => {
    expect(decodeHeader('=?UTF-8?B?QnJ1ZGVyIEdyw7zDn2U=?=')).toContain('Grü');
    expect(decodeHeader('=?utf-8?Q?Re:_Rechnung_5377?=')).toBe('Re: Rechnung 5377');
  });

  it('ignores body (header block ends at first blank line)', () => {
    const e = parseHeaders('From: a\r\n\r\nFrom: fake-in-body\r\n');
    expect(e.from).toBe('a');
  });
});

import { indexFileFor, statePath, loadStateMap } from '../src/cli.ts';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('indexFileFor', () => {
  it('is stable per archive dir and differs between dirs', () => {
    const a = indexFileFor('/srv/archive/work');
    const b = indexFileFor('/srv/archive/work');
    const c = indexFileFor('/srv/archive/personal');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/index-[0-9a-f]{16}\.json$/);
  });
});

describe('statePath', () => {
  it('defaults to <archiveDir>/state.jsonl', () => {
    expect(statePath({ archiveDir: '/x/y' })).toBe(join('/x/y', 'state.jsonl'));
  });
  it('honours an explicit stateFile (config state_file)', () => {
    expect(statePath({ archiveDir: '/x/y', stateFile: '/elsewhere/state.jsonl' })).toBe('/elsewhere/state.jsonl');
  });
});

describe('loadStateMap', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tba-state-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns an empty map when no state file exists', async () => {
    expect(await loadStateMap({ archiveDir: join(dir, 'nope') })).toEqual({});
  });

  it('maps sha256 -> {folder, messageId} and skips blank lines', async () => {
    await writeFile(
      join(dir, 'state.jsonl'),
      [
        JSON.stringify({ sha256: 'aa', folder: 'account1://INBOX', messageId: '7' }),
        '',
        JSON.stringify({ sha256: 'bb', folder: 'account1://Sent', messageId: '9' }),
        '',
      ].join('\n')
    );
    const m = await loadStateMap({ archiveDir: dir });
    expect(m.aa).toEqual({ folder: 'account1://INBOX', messageId: '7' });
    expect(m.bb.folder).toBe('account1://Sent');
  });
});

import { ageBin, ageKeygenBin } from '../src/age-bin.ts';
import { accessSync } from 'node:fs';

describe('age-bin resolution', () => {
  it('AGE_BIN / AGE_KEYGEN overrides win', () => {
    const prevBin = process.env.AGE_BIN;
    const prevKg = process.env.AGE_KEYGEN;
    process.env.AGE_BIN = '/custom/age';
    process.env.AGE_KEYGEN = '/custom/age-keygen';
    try {
      expect(ageBin()).toBe('/custom/age');
      expect(ageKeygenBin()).toBe('/custom/age-keygen');
    } finally {
      if (prevBin === undefined) delete process.env.AGE_BIN; else process.env.AGE_BIN = prevBin;
      if (prevKg === undefined) delete process.env.AGE_KEYGEN; else process.env.AGE_KEYGEN = prevKg;
    }
  });

  it('resolves to an existing executable when age is installed', () => {
    delete process.env.AGE_BIN;
    const bin = ageBin();
    // Either a real absolute path that exists, or the bare fallback.
    if (bin !== 'age') {
      expect(() => accessSync(bin)).not.toThrow();
    }
  });
});
