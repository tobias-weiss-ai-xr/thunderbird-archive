// options.js — search + read + RESTORE the encrypted archive from Thunderbird.
// Talks to the local bridge (/api/archive/*, /api/restore). The restore target
// picker uses the same accounts/folders APIs as the popup.

const BASE = 'http://127.0.0.1:8642';
const $ = (id) => document.getElementById(id);
const esc = (s) => (s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

let timer;
let currentSha = null;

async function search() {
  const v = $('q').value.trim();
  const d = await fetch(`${BASE}/api/archive/search?q=${encodeURIComponent(v)}`).then((r) => r.json());
  $('n').textContent = d.total + ' Treffer';
  $('rows').innerHTML = d.hits.length
    ? d.hits.map((h) => `<tr data-s="${h.sha}"><td class="d">${esc((h.date || '').slice(0, 22))}</td><td class="f">${esc(h.from)}</td><td class="s">${esc(h.subject)}</td><td class="f">${esc(h.folder)}</td></tr>`).join('')
    : '<tr><td colspan="4">nichts gefunden</td></tr>';
}

async function show(sha) {
  const d = await fetch(`${BASE}/api/archive/message?sha=${sha}`).then((r) => r.json());
  if (!d.success) { alert(d.error); return; }
  currentSha = sha;
  $('vsub').textContent = d.subject || '(ohne Betreff)';
  $('vmeta').textContent = `${d.from} → ${d.to} · ${d.date} · ${d.folder}`;
  $('vtext').textContent = d.text;
  $('restoreMsg').textContent = '';
  $('view').hidden = false;
  $('view').scrollIntoView({ behavior: 'smooth' });
}

// --- restore target picker -------------------------------------------------

async function populateAccounts() {
  const sel = $('targetAccount');
  sel.innerHTML = '';
  const accounts = await browser.accounts.list();
  for (const a of accounts) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = a.name;
    sel.appendChild(opt);
  }
  await populateFolders();
}

async function populateFolders() {
  const accountId = $('targetAccount').value;
  const sel = $('targetFolder');
  sel.innerHTML = '';
  if (!accountId) return;
  const roots = await browser.folders.getSubFolders(accountId, true);
  const add = (f, depth) => {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = `${' '.repeat(depth * 3)}${f.name}`;
    sel.appendChild(opt);
    (f.subFolders || []).forEach((s) => add(s, depth + 1));
  };
  roots.forEach((f) => add(f, 0));
  // Prefer the folder the message originally lived in, if still present.
  const orig = $('vmeta').textContent.match(/ · ([^\s·]+)$/);
  if (orig) {
    const match = [...sel.options].find((o) => o.value.endsWith('/' + orig[1]) || o.value === orig[1]);
    if (match) sel.value = match.value;
  }
}

$('targetAccount').addEventListener('change', populateFolders);

$('restoreBtn').addEventListener('click', async () => {
  if (!currentSha) return;
  const folderId = $('targetFolder').value;
  if (!folderId) { $('restoreMsg').textContent = 'Kein Zielordner gewählt.'; return; }
  $('restoreBtn').disabled = true;
  $('restoreMsg').textContent = 'Restauriere…';
  try {
    const res = await fetch(`${BASE}/api/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: currentSha, folderId }),
    }).then((r) => r.json());
    $('restoreMsg').textContent = res.success
      ? `✓ wiederhergestellt nach ${folderId}`
      : `Fehler: ${res.error}`;
  } catch (e) {
    $('restoreMsg').textContent = `Fehler: ${e}`;
  } finally {
    $('restoreBtn').disabled = false;
  }
});

// --- wiring ----------------------------------------------------------------

$('q').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(search, 150);
});
$('rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-s]');
  if (tr) show(tr.dataset.s);
});

(async () => {
  await populateAccounts();
  // Handoff from the popup search: open a specific message or run a query.
  const handoff = await browser.storage.local.get('openArchive');
  if (handoff.openArchive) {
    await browser.storage.local.remove('openArchive');
    if (handoff.openArchive.sha) {
      $('q').value = '';
      await search();
      await show(handoff.openArchive.sha);
      return;
    }
    if (handoff.openArchive.q) {
      $('q').value = handoff.openArchive.q;
    }
  }
  await search();
})();