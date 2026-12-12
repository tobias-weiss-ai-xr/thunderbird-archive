// popup.js — thunderbird-archive control center.
// Talks to /api/… endpoints directly for status; jobs go to the background
// via runtime messages so they survive the popup closing.

const BRIDGE = 'http://127.0.0.1:8642';

const $ = (id) => document.getElementById(id);

async function refreshStatus() {
  try {
    const r = await fetch(`${BRIDGE}/health`);
    const h = await r.json();
    $('dot').className = 'dot ' + (h.thunderbirdConnected ? 'ok' : 'warn');
    $('status').textContent = h.thunderbirdConnected
      ? `Verbunden · ${h.pendingMessages} offen`
      : 'Brücke läuft, Extension antwortet nicht';
  } catch {
    $('dot').className = 'dot err';
    $('status').textContent = 'Server läuft nicht (bun run src/index.ts)';
    $('archiveSection').open = true; // something's wrong — show the controls
  }
}

async function populateAccounts() {
  const sel = $('account');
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
  const accountId = $('account').value;
  const sel = $('folder');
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
  if (sel.options.length) sel.selectedIndex = 0;
  await loadFolderRule();
}

async function restoreSettings() {
  const s = await browser.storage.local.get({ tagAfter: false, autoInbox: false, deleteAfter: false, olderThanDays: 5475, lastRun: null });
  $('tagAfter').checked = s.tagAfter;
  $('deleteAfter').checked = s.deleteAfter;
  $('olderThan').value = String(s.olderThanDays);
  $('autoInbox').checked = s.autoInbox;
  if (s.lastRun) {
    const d = new Date(s.lastRun.at).toLocaleString();
    $('lastRun').textContent =
      `Letzter Lauf ${d}: ${s.lastRun.archived} archiviert, ${s.lastRun.skipped} übersprungen, ${s.lastRun.deleted ?? 0} gelöscht, ${s.lastRun.failed} Fehler`;
  }
}

async function saveSetting(key, value) {
  await browser.storage.local.set({ [key]: value });
}

$('account').addEventListener('change', populateFolders);

// --- archive search (top of popup) ----------------------------------------
// Live search against the bridge index; click a hit to open it on the
// options page (full reader + restore). 🔍 opens the options page directly.
let searchTimer;
let lastHits = [];
function openOptionsWith(sha) {
  // The options page reads the handoff from storage: open a specific message
  // or run the query on the full search page.
  browser.storage.local.set({ openArchive: sha ? { sha } : { q: $('searchQ').value } });
  browser.runtime.openOptionsPage();
}

// Inline preview: click a hit (or arrow-navigate + Enter) to read the body
// right here in the popup, without leaving Thunderbird's mailbox view.
async function showPreview(sha) {
  const box = $('searchPreview');
  try {
    const d = await fetch(`${BRIDGE}/api/archive/message?sha=${sha}`).then((r) => r.json());
    if (!d.success) throw new Error(d.error);
    $('spHead').textContent = d.subject || '(ohne Betreff)';
    $('spFrom').textContent = `${d.from} · ${(d.date || '').slice(0, 22)}`;
    const text = (d.text || d.html || '(kein Textteil)').slice(0, 4000);
    $('spText').textContent = text;
    box.dataset.sha = sha;
    box.hidden = false;
  } catch (e) {
    $('spHead').textContent = `Vorschau fehlgeschlagen: ${String(e).slice(0, 80)}`;
    $('spText').textContent = '';
    box.hidden = false;
  }
}

const esc = (s) => (s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

async function runSearch() {
  const q = $('searchQ').value.trim();
  const box = $('searchResults');
  $('searchPreview').hidden = true;
  if (!q) { box.hidden = true; box.innerHTML = ''; lastHits = []; return; }
  try {
    const d = await fetch(`${BRIDGE}/api/archive/search?q=${encodeURIComponent(q)}&limit=5`).then((r) => r.json());
    if (!d.success) throw new Error(d.error);
    lastHits = d.hits;
    box.hidden = false;
    box.innerHTML = d.hits.length
      ? d.hits.map((h, i) => `<a href="#" data-sha="${h.sha}" data-i="${i}" title="${esc(h.subject)}">${esc((h.date || '').slice(0, 16))} · ${esc(h.subject || '(ohne Betreff)')}</a>`).join('')
      : '<span class="hint">nichts gefunden</span>';
  } catch (e) {
    box.hidden = false;
    box.innerHTML = `<span class="hint">Suche fehlgeschlagen: ${esc(String(e).slice(0, 60))}</span>`;
  }
}

// Keyboard navigation inside the results: ↑/↓ pick a hit, Enter previews it.
let selected = -1;
function selectHit(i) {
  const links = [...$('searchResults').querySelectorAll('a')];
  if (!links.length) return;
  selected = (i + links.length) % links.length;
  links.forEach((a, j) => a.classList.toggle('sel', j === selected));
  showPreview(links[selected].dataset.sha);
}
$('searchQ').addEventListener('input', () => {
  clearTimeout(searchTimer);
  selected = -1;
  searchTimer = setTimeout(runSearch, 200);
});
$('searchQ').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    $('searchQ').value = '';
    $('searchResults').hidden = true; $('searchResults').innerHTML = '';
    $('searchPreview').hidden = true;
    selected = -1; lastHits = [];
    return;
  }
  if (e.key === 'ArrowDown') { e.preventDefault(); selectHit(selected + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); selectHit(selected - 1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    // Enter previews the selected hit; with nothing selected it opens the
    // full search page with the query.
    if (selected >= 0) showPreview($('searchResults').querySelectorAll('a')[selected]?.dataset.sha);
    else runSearch().then(() => {
      const links = $('searchResults').querySelectorAll('a');
      if (links.length) { selectHit(0); }
      else openOptionsWith(null);
    });
  }
});
$('searchGo').addEventListener('click', () => openOptionsWith(null));
$('searchResults').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-sha]');
  if (!a) return;
  e.preventDefault();
  // Click = inline preview (read the body right here).
  showPreview(a.dataset.sha);
  selected = Number(a.dataset.i ?? -1);
});
$('spOpen').addEventListener('click', () => {
  const sha = $('searchPreview').dataset.sha;
  if (sha) openOptionsWith(sha);
});
$('tagAfter').addEventListener('change', (e) => saveSetting('tagAfter', e.target.checked));
$('autoInbox').addEventListener('change', (e) => saveSetting('autoInbox', e.target.checked));
$('deleteAfter').addEventListener('change', (e) => saveSetting('deleteAfter', e.target.checked));
$('olderThan').addEventListener('change', (e) => saveSetting('olderThanDays', Number(e.target.value)));

async function loadFolderRule() {
  const id = $('folder').value;
  const s = await browser.storage.local.get({ folderRules: {} });
  const r = s.folderRules[id];
  $('folderRule').value = r && typeof r.olderThanDays === 'number' ? String(r.olderThanDays) : '';
  await renderRules();
}

async function renderRules() {
  const s = await browser.storage.local.get({ folderRules: {} });
  const parts = Object.entries(s.folderRules).map(([id, r]) => `${id.replace(/^.*:\/\//, '')} → ${r.olderThanDays} Tage`);
  $('ruleNote').textContent = parts.length ? 'Eigene Regeln: ' + parts.join(', ') : 'Keine eigenen Regeln.';
}

$('folder').addEventListener('change', loadFolderRule);

$('saveFolderRule').addEventListener('click', async () => {
  const id = $('folder').value;
  if (!id) return;
  const s = await browser.storage.local.get({ folderRules: {} });
  const val = $('folderRule').value;
  if (val === '') delete s.folderRules[id];
  else s.folderRules[id] = { olderThanDays: Number(val) };
  await browser.storage.local.set({ folderRules: s.folderRules });
  $('status').textContent = 'Regel gespeichert · Auto-Alarm alle 30 Min';
  await renderRules();
});

function olderThanMs() {
  const days = Number($('olderThan').value);
  return days > 0 ? Date.now() - days * 86400000 : undefined;
}

$('archiveFolder').addEventListener('click', async () => {
  if (!$('folder').value) return;
  $('status').textContent = 'Job gestartet…';
  await browser.runtime.sendMessage({
    cmd: 'archiveFolder',
    folderId: $('folder').value,
    recurse: $('recurse').checked,
    tagAfter: $('tagAfter').checked,
    deleteAfter: $('deleteAfter').checked,
    olderThanMs: olderThanMs()
  });
  setTimeout(() => window.close(), 400);
});

$('archiveAll').addEventListener('click', async () => {
  $('status').textContent = 'Vollarchivierung gestartet…';
  await browser.runtime.sendMessage({ cmd: 'archiveAll', tagAfter: $('tagAfter').checked, deleteAfter: $('deleteAfter').checked, olderThanMs: olderThanMs() });
  setTimeout(() => window.close(), 400);
});

// The archive controls live in a collapsible <details>; remember the user's
// choice and auto-open when something needs attention (server down).
const archiveSection = $('archiveSection');
browser.storage.local.get({ archiveSectionOpen: false }).then((s) => {
  archiveSection.open = !!s.archiveSectionOpen;
});
archiveSection.addEventListener('toggle', () => {
  browser.storage.local.set({ archiveSectionOpen: archiveSection.open });
});

(async () => {
  await refreshStatus();
  await populateAccounts();
  await restoreSettings();
  setInterval(refreshStatus, 2000);
  $('searchQ').focus();
})();
