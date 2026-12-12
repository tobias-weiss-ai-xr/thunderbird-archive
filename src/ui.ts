#!/usr/bin/env bun
// ui.ts — local web UI to search and read the encrypted archive.
//
// Binds 127.0.0.1 only. Header search uses the same local index as cli.ts;
// bodies are decrypted per request (nothing is ever cached in plaintext on
// disk). HTML mail is shown in a sandboxed iframe with scripts disabled.

import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { blobPathFor } from './archive.ts';
import { parseMail } from './mailtext.ts';
import { ageDecrypt, loadIndex, loadStateMap, parseHeaders } from './cli.ts';

const config = loadConfig();
if (!config.keyFile) {
  console.error('key_file required in config.toml');
  process.exit(1);
}
const index = await loadIndex(config.archiveDir, config.keyFile);
const state = await loadStateMap(config);
const PORT = Number(process.env.TBA_UI_PORT ?? 8770);

function renderMessage(raw: string, folder?: string) {

  const h = parseHeaders(raw);
  const mail = parseMail(raw);
  const text = mail.text;
  const html = mail.html;
  const esc = (s = '') => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const bodyHtml = text
    ? `<pre>${esc(text)}</pre>`
    : html
      ? `<iframe sandbox srcdoc="${esc(html)}"></iframe>`
      : '<p><em>kein Textteil (nur Anhänge)</em></p>';
  return `<!doctype html><meta charset="utf-8"><title>${esc(h.subject)}</title>
<style>
 body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#fbfbfd;color:#111}
 .hd{padding:16px 20px;background:#1d4e89;color:#fff}
 .hd h1{margin:0 0 6px;font-size:17px} .hd div{opacity:.85;font-size:12.5px}
 .body{padding:16px 20px;margin:0 auto;background:#fff;min-height:60vh}
 pre{white-space:pre-wrap;word-wrap:break-word;font:13px/1.55 ui-monospace,monospace;margin:0}
 iframe{width:100%;height:75vh;border:0}
</style>
<div class="hd"><h1>${esc(h.subject) || '(ohne Betreff)'}</h1>
<div>${esc(h.from)} → ${esc(h.to)} · ${esc(h.date)}${folder ? ' · ' + esc(folder) : ''}</div></div>
<div class="body">${bodyHtml}</div>`;
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Mail-Archiv</title>
<style>
 *{box-sizing:border-box}
 body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#f4f6f9;color:#111}
 header{padding:14px 20px;background:#1d4e89;color:#fff;display:flex;gap:12px;align-items:center}
 header h1{font-size:16px;margin:0;font-weight:600;white-space:nowrap}
 #q{flex:1;padding:9px 12px;border-radius:7px;border:0;font-size:14px}
 #n{font-size:12px;opacity:.8;white-space:nowrap}
 table{width:100%;border-collapse:collapse;background:#fff}
 td{padding:7px 10px;border-bottom:1px solid #eceef2;vertical-align:top;font-size:13px}
 tr:hover td{background:#f0f5fc}
 tr{cursor:pointer}
 .d{color:#666;white-space:nowrap;width:150px} .f{color:#555;width:230px;overflow:hidden}
 .s{font-weight:500}
 .empty{padding:40px;text-align:center;color:#888}
</style>
<header><h1>🔒 Mail-Archiv</h1><input id="q" placeholder="Betreff, Absender, Empfänger, Datum …" autofocus><span id="n"></span></header>
<table><tbody id="r"></tbody></table>
<script>
const q=document.getElementById('q'),r=document.getElementById('r'),n=document.getElementById('n');
let t;const esc=s=>(s||'').replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));
async function go(){
  const v=q.value.trim();
  const d=await fetch('/api/search?q='+encodeURIComponent(v)).then(x=>x.json());
  n.textContent=d.total+' Treffer';
  r.innerHTML=d.hits.length?d.hits.map(h=>'<tr data-s="'+h.sha+'"><td class=d>'+esc((h.date||'').slice(0,22))+'</td><td class=f>'+esc(h.from)+'</td><td class=s>'+esc(h.subject)+'</td><td class=f>'+esc(h.folder||'')+'</td></tr>').join(''):'<tr><td class=empty colspan=4>nichts gefunden</td></tr>';
}
q.addEventListener('input',()=>{clearTimeout(t);t=setTimeout(go,150)});
r.addEventListener('click',e=>{const tr=e.target.closest('tr[data-s]');if(tr)window.open('/m/'+tr.dataset.s,'_blank')});
go();
</script>`;

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/') return new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const hits = Object.entries(index)
        .filter(([, e]) => [e.from, e.to, e.subject, e.date].some((v) => v?.toLowerCase().includes(q)))
        .sort((a, b) => (b[1].date ?? '').localeCompare(a[1].date ?? ''))
        .slice(0, 500)
        .map(([sha, e]) => ({ sha, ...e, folder: state[sha]?.folder }));
      return Response.json({ total: hits.length, hits });
    }

    const m = url.pathname.match(/^\/m\/([0-9a-f]{64})$/);
    if (m) {
      try {
        const raw = await ageDecrypt(blobPathFor(config.archiveDir, m[1]), config.keyFile!); // keyFile checked at startup
        return new Response(renderMessage(raw, state[m[1]]?.folder), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      } catch (err) {
        return new Response(`<p>Blob nicht entschlüsselbar: ${String(err)}</p>`, { status: 500 });
      }
    }
    return new Response('not found', { status: 404 });
  }
});

console.log(`Mail-Archiv UI → http://127.0.0.1:${PORT}  (${Object.keys(index).length} Nachrichten, ${Object.keys(state).length} mit Ablageinfo)`);
