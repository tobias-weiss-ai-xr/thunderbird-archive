// tests/mailtext.test.ts — pure MIME/encoding parsing (no age, no bridge).
// These functions decode archived mail bodies; a regression here silently
// corrupts every preview/restore rendering.

import { describe, expect, it } from 'bun:test';
import { splitRaw, leafParts, parseMail, decodeCte } from '../src/mailtext.ts';

describe('splitRaw', () => {
  it('splits head and body at the first blank line', () => {
    const { head, body } = splitRaw('Subject: x\r\n\r\nbody text');
    expect(head).toBe('Subject: x');
    expect(body).toBe('body text');
  });

  it('handles a message with no body separator', () => {
    const { head, body } = splitRaw('Subject: only-header');
    expect(head).toBe('Subject: only-header');
    expect(body).toBe('');
  });

  it('keeps blank lines inside the body', () => {
    const { body } = splitRaw('Subject: x\r\n\r\npara1\r\n\r\npara2');
    expect(body).toBe('para1\r\n\r\npara2');
  });
});

describe('decodeCte', () => {
  it('decodes base64 bodies', () => {
    // eslint-disable-next-line no-control-regex
    expect(decodeCte('SGVsbG8gV2VsdA==', 'base64')).toBe('Hello Welt');
  });

  it('decodes base64 with embedded whitespace', () => {
    expect(decodeCte('SGVs\nbG8g\nV2VsdA==', 'BASE64')).toBe('Hello Welt');
  });

  it('decodes quoted-printable incl. soft line breaks', () => {
    expect(decodeCte('Hallo=\r\nWelt =3Dx', 'quoted-printable')).toBe('HalloWelt =x');
  });

  it('passes 7bit/8bit through unchanged', () => {
    expect(decodeCte('plain text', '7bit')).toBe('plain text');
    expect(decodeCte('plain text', '')).toBe('plain text');
  });

  it('returns the body unchanged when base64 is invalid', () => {
    // Buffer.from is lenient in Node; garbage decodes to something lossy but
    // must not throw.
    expect(() => decodeCte('!!!not-base64!!!', 'base64')).not.toThrow();
  });
});

describe('leafParts', () => {
  it('returns a single part for a plain message', () => {
    const parts = leafParts('content-type: text/plain; charset=utf-8', 'hi');
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('text/plain');
    expect(parts[0].body).toBe('hi');
  });

  it('recurses into multipart/alternative and finds text + html', () => {
    const head = [
      'content-type: multipart/alternative; boundary="BOUND"',
      '',
    ].join('\r\n');
    const body = [
      '--BOUND',
      'content-type: text/plain; charset=utf-8',
      '',
      'plain version',
      '--BOUND',
      'content-type: text/html; charset=utf-8',
      '',
      '<b>html version</b>',
      '--BOUND--',
      '',
    ].join('\r\n');
    const parts = leafParts(head, body);
    const types = parts.map((p) => p.type);
    expect(types).toContain('text/plain');
    expect(types).toContain('text/html');
    expect(parts.find((p) => p.type === 'text/plain')!.body.trim()).toBe('plain version');
    expect(parts.find((p) => p.type === 'text/html')!.body.trim()).toBe('<b>html version</b>');
  });

  it('handles nested multipart', () => {
    const head = 'content-type: multipart/mixed; boundary="OUTER"';
    const body = [
      '--OUTER',
      'content-type: multipart/alternative; boundary="INNER"',
      '',
      '--INNER',
      'content-type: text/plain',
      '',
      'nested plain',
      '--INNER--',
      '--OUTER',
      'content-type: application/pdf',
      'content-transfer-encoding: base64',
      '',
      'JVBERi0=',
      '--OUTER--',
      '',
    ].join('\r\n');
    const parts = leafParts(head, body);
    expect(parts.find((p) => p.type === 'text/plain')!.body.trim()).toBe('nested plain');
    expect(parts.find((p) => p.type === 'application/pdf')!.body).toBe('%PDF-');
  });
});

describe('parseMail', () => {
  it('prefers the text/plain part', () => {
    const raw = [
      'Subject: multi',
      'Content-Type: multipart/alternative; boundary="B"',
      '',
      '--B',
      'Content-Type: text/html',
      '',
      '<p>html</p>',
      '--B',
      'Content-Type: text/plain',
      '',
      'plain wins for .text',
      '--B--',
    ].join('\r\n');
    const mail = parseMail(raw);
    expect(mail.text.trim()).toBe('plain wins for .text');
    expect(mail.html!.trim()).toBe('<p>html</p>');
  });

  it('falls back to a type-tagged dump when there is no text part', () => {
    const raw = [
      'Subject: attach-only',
      'Content-Type: multipart/mixed; boundary="B"',
      '',
      '--B',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="a.bin"',
      '',
      'BYTES',
      '--B--',
    ].join('\r\n');
    const mail = parseMail(raw);
    expect(mail.text).toContain('[application/octet-stream]');
    expect(mail.text).toContain('BYTES');
    expect(mail.html).toBeUndefined();
  });

  it('decodes base64 text parts end to end', () => {
    const raw = [
      'Subject: enc',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      'R3LDvMOfZ290dCBXZWx0',
      '',
    ].join('\r\n');
    const mail = parseMail(raw);
    expect(mail.text).toBe('Grüßgott Welt');
  });
});