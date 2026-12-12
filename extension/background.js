// background.js
// Thunderbird extension background script for the thunderbird-archive bridge.

const MCP_SERVER_URL = 'http://127.0.0.1:8642';
const POLL_INTERVAL_MS = 2000;

// ============== STARTUP ANNOUNCE ==============

async function announceConnected() {
  try {
    await fetch(`${MCP_SERVER_URL}/api/extension-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'connected', timestamp: Date.now() })
    });
    console.log('[Extension] Connected to bridge server');
  } catch (error) {
    // Server may not be running yet; startup will be announced on next attempt.
    console.log('[Extension] Bridge server not reachable yet:', error && error.message, error && error.cause && error.cause.message);
  }
}

// Bootstrap only when running as the real extension. Tests import this file
// with a mocked `browser` global and call the handlers/functions directly;
// they set globalThis.__TBA_TEST__ to suppress the side effects below.
if (!globalThis.__TBA_TEST__) {
  announceConnected();

  // ============== MESSAGE POLLING ==============

  setInterval(pollForMessages, POLL_INTERVAL_MS);
}

async function pollForMessages() {
  try {
    const response = await fetch(`${MCP_SERVER_URL}/api/messages`);
    if (!response.ok) return;
    const data = await response.json();
    if (data.messages && data.messages.length > 0) {
      for (const msg of data.messages) {
        await handleMessageFromMCP(msg);
      }
    } else {
      console.log('[Extension] poll: empty or unexpected body', data);
    }
  } catch (error) {
    console.log('[Extension] poll fetch failed:', error && error.message, error && error.cause && error.cause.message);
  }
}

async function handleMessageFromMCP(msg) {
  const { id, message } = msg;
  const post = (payload) =>
    fetch(`${MCP_SERVER_URL}/api/messages/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

  try {
    const handler = getHandlerForAction(message.action);
    if (!handler) {
      throw new Error(`Unknown action: ${message.action}`);
    }
    await post(await handler(message));
  } catch (error) {
    console.error('[Extension] Error handling message:', error);
    await post({ success: false, error: error.message });
  }
}

function getHandlerForAction(action) {
  const handlers = {
    'listAccounts': handleListAccounts,
    'listFolders': handleListFolders,
    'listMessages': handleListMessages,
    'fetchRaw': handleFetchRaw,
    'importRaw': handleImportRaw,
    'sweep': handleSweep,
    'createFolder': handleCreateFolder,
    'importMany': handleImportMany,
    'ensureFolder': handleEnsureFolder,
    'queryFolders': handleQueryFolders,
    'moveMessages': handleMoveMessages,
    'folderInfo': handleFolderInfo,
    'dedupeFolder': handleDedupeFolder
  };
  return handlers[action];
}

// ============== HANDLERS ==============

async function handleListAccounts(request) {
  try {
    const accounts = await browser.accounts.list();
    return {
      success: true,
      accounts: accounts.map((account) => ({
        id: account.id,
        name: account.name,
        type: account.type
      }))
    };
  } catch (error) {
    console.error('[Extension] Failed to list accounts:', error);
    throw error;
  }
}

// List all folders recursively for every account (or a single account).
async function handleListFolders(request) {
  try {
    const accounts = await browser.accounts.list();
    const folders = [];

    const walk = async (folder) => {
      const entry = {
        id: folder.id,
        name: folder.name,
        path: folder.path,
        subFolders: []
      };
      if (folder.subFolders && folder.subFolders.length > 0) {
        for (const sub of folder.subFolders) {
          entry.subFolders.push(await walk(sub));
        }
      }
      return entry;
    };

    for (const account of accounts) {
      if (request.accountId && account.id !== request.accountId) continue;
      const roots = await browser.folders.getSubFolders(account.id, true);
      for (const folder of roots) {
        folders.push(await walk(folder));
      }
    }

    return { success: true, folders };
  } catch (error) {
    console.error('[Extension] Failed to list folders:', error);
    throw error;
  }
}

// Enumerate pages via continueList for TB115+; fall back to plain arrays.
async function listMessages(folderId, limit) {
  let list = await browser.messages.list(folderId);
  if (Array.isArray(list)) return list; // TB < 115
  const all = [];
  for (let page = 0; page < 200 && all.length < limit; page++) {
    all.push(...list.messages);
    if (!list.id) break;
    list = await browser.messages.continueList(list.id);
  }
  return all;
}

async function handleListMessages(request) {
  try {
    const limit = request.limit || Infinity;
    const messages = await listMessages(request.folderId, limit);
    return {
      success: true,
      messages: messages.slice(0, limit === Infinity ? undefined : limit).map((m) => ({
        id: m.id,
        subject: m.subject,
        author: m.author,
        date: m.date,
        read: m.read
      }))
    };
  } catch (error) {
    console.error('[Extension] Failed to list messages:', error);
    throw error;
  }
}

// Bulk restore: import many raw messages into one folder in a single RPC.
// Recreate a folder hierarchy from a path (segments), returning its id.
async function handleQueryFolders(request) {
  try {
    const folders = await browser.folders.query({ accountId: request.accountId });
    return { success: true, folders: folders.map((f) => ({ id: f.id, name: f.name, path: f.path })) };
  } catch (e) { return { success: false, error: String(e) }; }
}

async function handleEnsureFolder(request) {
  try {
    console.log('[tba] ensureFolder req', JSON.stringify(request));
    const accountId = request.accountId;
    const segments = request.path || [];
    const all = await browser.folders.query({ accountId });
    const byPath = new Map(all.map((f) => [f.path, f]));
    let parentId = null;
    let curPath = '';
    for (const seg of segments) {
      curPath += '/' + seg;
      let found = byPath.get(curPath);
      if (!found) {
        if (parentId == null) {
          const acct = await browser.accounts.get(accountId);
          found = await browser.folders.create(acct, seg);
        } else {
          found = await browser.folders.create(parentId, seg);
        }
        byPath.set(curPath, found);
      }
      parentId = found.id;
    }
    return { success: true, folderId: parentId };
  } catch (error) {
    console.error('[Extension] failed to ensure folder:', String(error));
    return { success: false, error: String(error) };
  }
}

async function handleImportMany(request) {
  const folderId = request.folderId;
  const items = request.items || [];
  const concurrency = Math.max(1, Math.min(request.concurrency || 10, 20));
  let imported = 0;
  const ids = [];
  const errors = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      batch.map(async (it) => {
        const file = new File([it.raw], 'restore.eml', { type: 'message/rfc822' });
        return browser.messages.import(file, folderId);
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled') { imported++; if (r.value && r.value.id != null) ids.push(r.value.id); }
      else errors.push(String(r.reason));
    }
  }
  return { success: true, imported, failed: errors.length, errors: errors.slice(0, 5), ids };
}

async function handleDedupeFolder(request) {
  try {
    const folderId = request.folderId;
    const messages = await listMessages(folderId, 200000);
    const seen = new Set();
    const dupes = [];
    for (const m of messages) {
      const key = m.headerMessageId || `no-id:${m.id}`;
      if (seen.has(key)) dupes.push(m.id);
      else seen.add(key);
    }
    if (dupes.length) await browser.messages.delete(dupes, { deletePermanently: true });
    return { success: true, scanned: messages.length, duplicates: dupes.length, deleted: dupes.length };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

async function handleFolderInfo(request) {
  try {
    const info = await browser.folders.getFolderInfo(request.folderId);
    return { success: true, folderId: request.folderId, totalMessageCount: info.totalMessageCount, newMessageCount: info.newMessageCount };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

async function handleMoveMessages(request) {
  try {
    const ids = (request.ids || []).map(Number);
    await browser.messages.move(ids, request.folderId);
    return { success: true, moved: ids.length };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

async function handleCreateFolder(request) {
  try {
    const parentId = request.parentId || request.accountId;
    const folder = await browser.folders.create(parentId, request.name);
    return { success: true, folderId: folder.id, name: folder.name };
  } catch (error) {
    console.error('[Extension] failed to create folder:', String(error));
    return { success: false, error: String(error) };
  }
}

// Remote-initiated sweep over every folder of every account. Returns as soon
// as enumeration is done (progress via badge). Deleting is destructive, so it
// ONLY happens on an explicit deleteAfter:true — the stored deleteAfter
// default (meant for the extension's own UI/auto paths) is never applied to
// remote callers. Unread protection defaults on for unattended callers; the
// UI checkbox passes its choice explicitly.
async function handleSweep(request) {
  const s = await getSettings();
  const days = typeof request.olderThanDays === 'number' ? request.olderThanDays : s.olderThanDays;
  const fallback = days > 0 ? Date.now() - days * 86400000 : undefined;
  const skipUnread = request.skipUnread !== false;
  const accounts = await browser.accounts.list();
  const items = [];
  for (const acct of accounts) {
    const roots = await browser.folders.getSubFolders(acct.id, true);
    const all = [];
    const walk = (f) => { all.push(f); (f.subFolders || []).forEach(walk); };
    roots.forEach(walk);
    for (const f of all) {
      const cutoff = folderCutoff(f.id, s.folderRules, fallback);
      const msgs = await listMessages(f.id, 100000);
      for (const m of msgs) {
        if (cutoff) {
          const t = m.date ? Date.parse(m.date) : NaN;
          if (Number.isNaN(t) || t >= cutoff) continue;
        }
        // unread items are enumerated (they may be provably archived already);
        // runJob protects them on fresh archive when skipUnread is not false
        if (skipUnread && !m.read) items.push({ messageId: String(m.id), account: acct.id, folder: f.id, read: false });
        else items.push({ messageId: String(m.id), account: acct.id, folder: f.id, read: true });
      }
    }
  }
  runJob(items, {
    tagAfter: typeof request.tagAfter === 'boolean' ? request.tagAfter : s.tagAfter,
    deleteAfter: request.deleteAfter === true,
    forceDeleteUnread: skipUnread === false
  }).then((sum) => console.log('[tba] runJob resolved', JSON.stringify(sum)))
    .catch((e) => console.error('[tba] runJob REJECTED:', String(e), e && e.stack));
  return { success: true, started: items.length };
}

// Restore path: import a raw message (from the archive) into a folder.
async function handleImportRaw(request) {
  try {
    const file = new File([request.raw], 'restore.eml', { type: 'message/rfc822' });
    const header = await browser.messages.import(file, request.folderId);
    return { success: true, messageId: header && header.id };
  } catch (error) {
    console.error('[Extension] Failed to import message:', error);
    throw error;
  }
}

async function handleFetchRaw(request) {
  try {
    const raw = await browser.messages.getRaw(Number(request.messageId));
    return { success: true, raw };
  } catch (error) {
    console.error('[Extension] Failed to fetch raw message:', error);
    throw error;
  }
}

// ============== TOOLBAR: CONTEXT MENU, JOBS, AUTO-SWEEP ==============
//
// The server also exposes POST /api/archive (raw sink), so the extension does
// the whole UI-initiated flow itself: getRaw locally, POST, count. The polling
// RPC above stays the path for externally driven (MCP) tool calls.

const ARCHIVE_ENDPOINT = `${MCP_SERVER_URL}/api/archive`;
const TAG_KEY = 'archived';

async function getSettings() {
  return browser.storage.local.get({ tagAfter: false, autoInbox: false, deleteAfter: false, olderThanDays: 5475, folderRules: {}, lastRun: null });
}

function setBadge(text) {
  return browser.browserAction.setBadgeText({ text });
}

async function ensureTagDefined() {
  try {
    const tags = await browser.messages.listTags();
    if (!tags.find((t) => t.key === TAG_KEY)) {
      await browser.messages.createTag({ key: TAG_KEY, name: 'Archiviert', color: '#00875a' });
    }
  } catch (error) {
    // tagging is cosmetic — never abort an archive job over it
    console.warn('[tba] ensureTagDefined failed, continuing without tags:', String(error));
    return false;
  }
  return true;
}

async function tagMessage(messageId) {
  const msg = await browser.messages.get(Number(messageId));
  const tags = msg.tags || [];
  if (!tags.includes(TAG_KEY)) {
    await browser.messages.update(Number(messageId), { tags: [...tags, TAG_KEY] });
  }
}

let jobRunning = false;

/** Archive a list of {messageId, account?, folder?}; updates badge + lastRun. */
async function runJob(items, opts) {
  if (jobRunning) return { started: 0, busy: true };
  jobRunning = true;
  const summary = { at: Date.now(), archived: 0, skipped: 0, failed: 0, deleted: 0 };
  try {
    if (opts.tagAfter && !(await ensureTagDefined())) opts = { ...opts, tagAfter: false };
    for (const it of items) {
      try {
        const raw = await browser.messages.getRaw(Number(it.messageId));
        const res = await fetch(ARCHIVE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ raw, meta: {
            account: it.account || '', folder: it.folder || '',
            messageId: String(it.messageId), date: ''
          } })
        });
        const out = await res.json();
        if (!out.success) throw new Error(out.error || 'archive failed');
        if (out.skipped) summary.skipped++;
        else {
          summary.archived++;
          if (opts.tagAfter) await tagMessage(it.messageId);
        }
        // skipped => the blob already exists with the right content: the
        // message is provably in the archive, so leaving is allowed even when
        // unread. A freshly archived UNREAD message stays in the mailbox (it
        // will be cleaned up by a later run once read) unless the caller
        // explicitly passed skipUnread:false semantics.
        const provablyArchived = !!out.skipped || it.read !== false || opts.forceDeleteUnread;
        if (opts.deleteAfter && provablyArchived) {
          await browser.messages.delete([Number(it.messageId)], { deletePermanently: true });
          summary.deleted++;
        }
      } catch (error) {
        summary.failed++;
        console.error('[Extension] archive job item failed:', it.messageId, error);
      }
      const processed = summary.archived + summary.skipped + summary.failed;
      if (processed % 500 === 0) console.log(`[tba] job progress ${processed}/${items.length} (arch ${summary.archived} skip ${summary.skipped} del ${summary.deleted} fail ${summary.failed})`);
      setBadge(`${summary.archived + summary.skipped}/${items.length}`);
      // keep the event page alive during long runs (shortcut: activity-based
      // life extension; move to persistent:true or chunked alarms if TB kills
      // mid-sweep on very large folders)
      await new Promise((r) => setTimeout(r, 5));
    }
    setBadge(summary.failed ? '!' : '✓');
    setTimeout(() => setBadge(''), 8000);
  } finally {
    jobRunning = false;
    await browser.storage.local.set({ lastRun: summary });
  }
  return summary;
}

/** Flatten the folder subtree (or single folder) rooted at rootId. */
function folderCutoff(folderId, folderRules, fallbackMs) {
  const r = folderRules && folderRules[folderId];
  if (r && Object.prototype.hasOwnProperty.call(r, 'olderThanDays')) {
    return r.olderThanDays > 0 ? Date.now() - r.olderThanDays * 86400000 : undefined;
  }
  return fallbackMs;
}

async function folderSubtree(rootId, recurse) {
  const accountId = rootId.split('://')[0];
  // Always fetch the FULL tree: the target folder can be nested below the
  // first level, and TB's getSubFolders(recurse=false) would miss it.
  const tree = await browser.folders.getSubFolders(accountId, true);
  let found;
  const walk = (f) => { if (f.id === rootId) found = f; (f.subFolders || []).forEach(walk); };
  tree.forEach(walk);
  if (!found) throw new Error('folder not found: ' + rootId);
  const out = [];
  const collect = (f) => { out.push(f); (f.subFolders || []).forEach(collect); };
  collect(found);
  return out;
}

// olderThanMs: keep only messages whose Date header is older than this epoch-ms
// cutoff (undefined = no age filter).
async function itemsFromFolders(folders, accountId, olderThanMs, folderRules) {
  const items = [];
  for (const f of folders) {
    const cutoff = folderCutoff(f.id, folderRules, olderThanMs);
    const msgs = await listMessages(f.id, 100000);
    for (const m of msgs) {
      if (cutoff) {
        const t = m.date ? Date.parse(m.date) : NaN;
        if (Number.isNaN(t) || t >= cutoff) continue;
      }
      items.push({ messageId: String(m.id), account: accountId || f.id.split('://')[0], folder: f.id, read: !!m.read });
    }
  }
  return items;
}

// --- Context menu: archive the selected messages -------------------------
if (!globalThis.__TBA_TEST__) {
browser.menus.create({
  id: 'tba-archive-selection',
  title: 'Verschlüsselt archivieren',
  contexts: ['message_list']
});

browser.menus.create({
  id: 'tba-search-archive',
  title: 'Archiv durchsuchen',
  contexts: ['tools_menu']
});

browser.menus.onClicked.addListener(async (info) => {
  if (info.menuItemId === 'tba-search-archive' || info.menuItemId === 'tba-search-archive-tools') {
    browser.runtime.openOptionsPage();
    return;
  }
  const msgs = (info.selectedMessages && info.selectedMessages.messages) || [];
  if (!msgs.length) return;
  const s = await getSettings();
  runJob(msgs.map((m) => ({ messageId: String(m.id) })), { tagAfter: s.tagAfter, deleteAfter: s.deleteAfter });
});

// Ctrl+Shift+K (manifest command): open the archive search. Thunderbird's
// own Ctrl+K global search bar has no WebExtension API, so this is the
// closest keyboard entry point; the shortcut can be changed in
// Extras → Tastatureinstellungen → "Archiv durchsuchen".
browser.commands.onCommand.addListener((command) => {
  if (command === 'archive-search') browser.runtime.openOptionsPage();
});
}

// --- Popup commands -------------------------------------------------------
if (!globalThis.__TBA_TEST__) {
browser.runtime.onMessage.addListener(async (req) => {
  if (req.cmd === 'archiveFolder') {
    const s = await getSettings();
    const folders = await folderSubtree(req.folderId, !!req.recurse);
    const items = await itemsFromFolders(folders, undefined, req.olderThanMs, s.folderRules);
    return runJob(items, { tagAfter: !!req.tagAfter, deleteAfter: !!req.deleteAfter });
  }
  if (req.cmd === 'archiveAll') {
    const s = await getSettings();
    const accounts = await browser.accounts.list();
    const items = [];
    for (const acct of accounts) {
      const roots = await browser.folders.getSubFolders(acct.id, true);
      const all = [];
      const walk = (f) => { all.push(f); (f.subFolders || []).forEach(walk); };
      roots.forEach(walk);
      items.push(...(await itemsFromFolders(all, acct.id, req.olderThanMs, s.folderRules)));
    }
    return runJob(items, { tagAfter: !!req.tagAfter, deleteAfter: !!req.deleteAfter });
  }
});
}

// --- Auto-sweep: every 30 min archive every account's INBOX --------------
// Dedup makes this cheap on repeats; only new mail produces work.
// One-time migration (v0.7.0): deletion-after-archive used to default to ON,
// and a sweep emptied a work inbox before users noticed. Existing installs
// have deleteAfter:true stored explicitly — flip stored true -> false once so
// the new copy-only default actually applies. Users who opted in deliberately
// can re-tick the checkbox (it persists as true again from then on).
const MIGRATION_KEY = 'deleteAfterMigration_v070';
async function migrateDeleteAfterDefault() {
  try {
    const done = await browser.storage.local.get(MIGRATION_KEY);
    if (done[MIGRATION_KEY]) return;
    const s = await browser.storage.local.get('deleteAfter');
    if (s.deleteAfter === true) {
      await browser.storage.local.set({ deleteAfter: false });
      console.log('[tba] migration: deleteAfter default flipped to off (was stored true)');
    }
    await browser.storage.local.set({ [MIGRATION_KEY]: true });
  } catch (e) {
    console.warn('[tba] deleteAfter migration failed (non-fatal):', String(e));
  }
}

async function syncAutoAlarm() {
  const s = await getSettings();
  await browser.alarms.clear('tba-auto');
  const existing = await browser.alarms.getAll();
  for (const a of existing) {
    if (a.name.startsWith('tba-auto-folder:')) await browser.alarms.clear(a.name);
  }
  if (s.autoInbox) await browser.alarms.create('tba-auto', { periodInMinutes: 30 });
  for (const folderId of Object.keys(s.folderRules || {})) {
    if (folderId.endsWith('://INBOX')) continue;
    await browser.alarms.create(`tba-auto-folder:${folderId}`, { periodInMinutes: 30 });
  }
}
if (!globalThis.__TBA_TEST__) {
  browser.storage.onChanged.addListener(() => syncAutoAlarm());
  syncAutoAlarm();
  migrateDeleteAfterDefault();

  browser.alarms.onAlarm.addListener(async (a) => {
  if (jobRunning) return;
  const s = await getSettings();
  if (a.name === 'tba-auto') {
    const cutoff = s.olderThanDays > 0 ? Date.now() - s.olderThanDays * 86400000 : undefined;
    const accounts = await browser.accounts.list();
    for (const acct of accounts) {
      const roots = await browser.folders.getSubFolders(acct.id, false);
      const inboxes = roots.filter((f) => (f.specialUse || []).includes('inbox'));
      const items = await itemsFromFolders(inboxes, acct.id, cutoff, s.folderRules);
      if (items.length) await runJob(items, { tagAfter: s.tagAfter, deleteAfter: s.deleteAfter });
    }
    return;
  }
  if (a.name.startsWith('tba-auto-folder:')) {
    const folderId = a.name.slice('tba-auto-folder:'.length);
    if (!s.folderRules || !s.folderRules[folderId]) return;
    const accountId = folderId.split('://')[0];
    const items = await itemsFromFolders([{ id: folderId }], accountId, undefined, s.folderRules);
    if (items.length) await runJob(items, { tagAfter: s.tagAfter, deleteAfter: s.deleteAfter });
  }
  });
}


// Test seam: expose internals when imported (bun test), inert in the extension.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getHandlerForAction, handleListAccounts, handleListFolders, handleListMessages,
    handleFetchRaw, handleImportRaw, handleImportMany, handleEnsureFolder,
    handleQueryFolders, handleMoveMessages, handleFolderInfo, handleDedupeFolder,
    handleSweep, handleCreateFolder, runJob, folderCutoff, itemsFromFolders,
    getSettings, folderSubtree, listMessages, syncAutoAlarm, migrateDeleteAfterDefault,
  };
}
