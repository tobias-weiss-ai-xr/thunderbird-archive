// Decode a raw RFC822 message into a readable body (multipart walked).
export interface MailFile {
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
  text: string;
  html?: string;
}

export function splitRaw(raw: string): { head: string; body: string } {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m || m.index === undefined) return { head: raw, body: '' };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

export function decodeCte(body: string, cte: string): string {
  const enc = cte.trim().toLowerCase();
  if (enc === 'base64') {
    try {
      return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (enc === 'quoted-printable') {
    return Buffer.from(
      body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16))),
      'binary'
    ).toString('utf8');
  }
  return body;
}

export interface Part { type: string; body: string; cte: string }

export function leafParts(head: string, body: string): Part[] {
  const ctype = (head.match(/^content-type:\s*(.+)$/im)?.[1] ?? 'text/plain').trim();
  const cte = (head.match(/^content-transfer-encoding:\s*(.+)$/im)?.[1] ?? '').trim();
  const boundary = ctype.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(ctype) && boundary) {
    const chunks = body.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?`));
    return chunks.slice(1).flatMap((c) => {
      // The chunk after the closing '--' delimiter (and empty chunks) are not
      // parts — dropping them prevents a phantom text/plain from the tail.
      const s = splitRaw(c.replace(/^\r?\n/, ''));
      if (!s.head.trim() && !s.body.trim()) return [];
      return leafParts(s.head, s.body);
    });
  }
  return [{ type: ctype.split(';')[0].trim().toLowerCase(), body: decodeCte(body, cte), cte }];
}

export function parseMail(raw: string): MailFile {
  const { head, body } = splitRaw(raw);
  const part = leafParts(head, body);
  const text = part.find((p) => p.type === 'text/plain');
  const html = part.find((p) => p.type === 'text/html');
  return {
    text: text?.body ?? part.map((p) => `[${p.type}]\n${p.body}`).join('\n\n'),
    html: html?.body,
  };
}
