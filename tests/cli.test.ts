// tests/cli.test.ts — pure header parsing for the archive search index.
// (Index building is just age --decrypt + these functions; the real run is
// exercised on a live archive.)

import { describe, expect, it } from 'bun:test';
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
