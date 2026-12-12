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
function openOptionsWith(sha) {
  // The options page reads ?q= / ?sha= from its own URL when opened via the
  // runtime; simplest reliable channel is a storage handoff.
  browser.storage.local.set({ openArchive: sha ? { sha } : { q: $('searchQ').value } });
  browser.runtime.openOptionsPage();
}

const esc = (s) => (s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

async function runSearch() {
  const q = $('searchQ').value.trim();
  const box = $('searchResults');
  if (!q) { box.hidden = true; box.innerHTML = ''; return; }
  try {
    const d = await fetch(`${BRIDGE}/api/archive/search?q=${encodeURIComponent(q)}&limit=5`).then((r) => r.json());
    if (!d.success) throw new Error(d.error);
    box.hidden = false;
    box.innerHTML = d.hits.length
      ? d.hits.map((h) => `<a href="#" data-sha="${h.sha}" title="${esc(h.subject)}">${esc((h.date || '').slice(0, 16))} · ${esc(h.subject || '(ohne Betreff)')}</a>`).join('')
      : '<span class="hint">nichts gefunden</span>';
  } catch (e) {
    box.hidden = false;
    box.innerHTML = `<span class="hint">Suche fehlgeschlagen: ${esc(String(e).slice(0, 60))}</span>`;
  }
}
$('searchQ').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 200);
});
$('searchQ').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runSearch().then(() => {
    const first = $('searchResults').querySelector('a');
    if (first) openOptionsWith(first.dataset.sha);
  }); }
});
$('searchGo').addEventListener('click', () => openOptionsWith(null));
$('searchResults').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-sha]');
  if (a) { e.preventDefault(); openOptionsWith(a.dataset.sha); }
});
$('tagAfter').addEventListener('change', (e) => saveSetting('tagAfter', e.target.checked));
$('autoInbox').addEventListener('change', (e) => saveSetting('autoInbox', e.target.checked));
$('deleteAfter').addEventListener('change', (e) => saveSetting('deleteAfter', e.target.checked));
$('openSearch') && $('openSearch').addEventListener('click', (e) => { e.preventDefault(); openOptionsWith(null); });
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

(async () => {
  await refreshStatus();
  await populateAccounts();
  await restoreSettings();
  setInterval(refreshStatus, 2000);
})();
