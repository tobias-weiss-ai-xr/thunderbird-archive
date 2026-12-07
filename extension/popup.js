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
}

async function restoreSettings() {
  const s = await browser.storage.local.get({ tagAfter: false, autoInbox: false, deleteAfter: true, olderThanDays: 5475, lastRun: null });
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
$('tagAfter').addEventListener('change', (e) => saveSetting('tagAfter', e.target.checked));
$('autoInbox').addEventListener('change', (e) => saveSetting('autoInbox', e.target.checked));
$('deleteAfter').addEventListener('change', (e) => saveSetting('deleteAfter', e.target.checked));
$('openSearch') && $('openSearch').addEventListener('click', (e) => { e.preventDefault(); browser.runtime.openOptionsPage(); });
$('olderThan').addEventListener('change', (e) => saveSetting('olderThanDays', Number(e.target.value)));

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
