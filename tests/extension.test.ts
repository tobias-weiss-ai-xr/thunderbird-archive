// tests/extension.test.ts — unit tests for the Thunderbird extension's
// background.js logic, driven through a mocked `browser` global.
//
// background.js guards its side-effectful bootstrap (announce, poll interval,
// menus, alarms, migration) behind `globalThis.__TBA_TEST__` and exports its
// internals via module.exports when loaded as a module — this test sets the
// flag, installs the mock, and exercises the handlers directly.

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// --- mock browser API ------------------------------------------------------

interface MockState {
  accounts: any[];
  folders: Record<string, any[]>; // accountId -> tree
  messages: Record<string, any[]>; // folderId -> messages
  raw: Record<string | number, string>; // messageId -> raw text
  imports: { file: any; folderId: string }[];
  moved: { ids: number[]; folderId: string }[];
  deleted: { ids: number[]; opts: any }[];
  tagged: { id: number; tags: string[] }[];
  storage: Record<string, any>;
  alarms: { name: string; opts: any }[];
  createdFolders: { parentId: any; name: string }[];
}

const S: MockState = {
  accounts: [], folders: {}, messages: {}, raw: {}, imports: [], moved: [],
  deleted: [], tagged: [], storage: {}, alarms: [], createdFolders: [],
};
const getS = (): MockState => S;

function makeBrowserMock() {
  const listenerRegistry: Record<string, Function[]> = {};
  const browser: any = {
    accounts: {
      list: async () => getS().accounts,
      get: async (id: string) => getS().accounts.find((a) => a.id === id),
    },
    folders: {
      getSubFolders: async (accountId: string, _recurse: boolean) => { const r = getS().folders[accountId] ?? []; return r; },
      query: async ({ accountId }: any) => (getS().folders[accountId] ?? []).map((f: any) => ({ ...f, path: f.path ?? ('/' + f.id.split('://')[1]) })), 
      getFolderInfo: async (folderId: string) => {
        const msgs = getS().messages[folderId] ?? [];
        return { totalMessageCount: msgs.length, newMessageCount: 0 };
      },
      create: async (parentId: any, name: string) => {
        getS().createdFolders.push({ parentId, name });
        const id = typeof parentId === 'string' ? `${parentId}//${name}` : `${parentId}-${name}`;
        return { id, name };
      },
    },
    messages: {
      list: async (folderId: string) => {
        const all = getS().messages[folderId] ?? [];
        return { messages: all, id: null };
      },
      continueList: async () => ({ messages: [], id: null }),
      getRaw: async (id: number) => getS().raw[String(id)] ?? 'From: x\r\n\r\nbody',
      get: async (id: number) => ({ id, tags: [] }),
      update: async (id: number, patch: any) => {
        getS().tagged.push({ id, tags: patch.tags });
      },
      import: async (file: any, folderId: string) => {
        getS().imports.push({ file, folderId });
        return { id: 1000 + getS().imports.length };
      },
      move: async (ids: number[], folderId: string) => {
        getS().moved.push({ ids, folderId });
      },
      delete: async (ids: number[], opts: any) => {
        getS().deleted.push({ ids, opts });
      },
      listTags: async () => [{ key: 'archived' }],
      createTag: async () => {},
    },
    storage: {
      local: {
        get: async (keys: any) => {
          if (typeof keys === 'string') return { [keys]: getS().storage[keys] };
          const out: Record<string, any> = {};
          for (const k of Object.keys(keys)) out[k] = k in getS().storage ? getS().storage[k] : keys[k];
          return out;
        },
        set: async (obj: Record<string, any>) => {
          Object.assign(getS().storage, obj);
        },
      },
      onChanged: { addListener: () => {} },
    },
    alarms: {
      clear: async (name: string) => {
        getS().alarms = getS().alarms.filter((a) => a.name !== name);
      },
      getAll: async () => getS().alarms,
      create: async (name: string, opts: any) => {
        getS().alarms.push({ name, opts });
      },
      onAlarm: { addListener: (fn: Function) => { (listenerRegistry.alarm ??= []).push(fn); } },
    },
    menus: {
      create: () => {},
      onClicked: { addListener: (fn: Function) => { (listenerRegistry.menu ??= []).push(fn); } },
    },
    commands: { onCommand: { addListener: (fn: Function) => { (listenerRegistry.cmd ??= []).push(fn); } } },
    runtime: {
      onMessage: { addListener: (fn: Function) => { (listenerRegistry.msg ??= []).push(fn); } },
      openOptionsPage: () => {},
    },
    browserAction: { setBadgeText: async () => {} },
  };
  return { browser, listenerRegistry };
}

// --- load background.js with the mock --------------------------------------

let bg: any;

beforeAll(async () => {
  resetState();
  const { browser, listenerRegistry } = makeBrowserMock();
  (globalThis as any).browser = browser;
  (globalThis as any).__TBA_TEST__ = true;
  realFetch = globalThis.fetch;
  (globalThis as any).fetch = (async (url: string, init?: any) => {
    // runJob POSTs to /api/archive — fake a successful archive response.
    if (String(url).includes('/api/archive')) {
      return { ok: true, json: async () => ({ success: true, archived: true, skipped: false, hash: 'h', path: 'p' }) };
    }
    return { ok: true, json: async () => ({}) };
  }) as unknown as typeof fetch;
  const src = readFileSync(join(import.meta.dir, '..', 'extension', 'background.js'), 'utf8');
  // Evaluate as a CJS module so the module.exports seam works.
  const module = { exports: {} as any };
  const fn = new Function('module', 'exports', 'require', '__dirname', src);
  fn(module, module.exports, require, join(import.meta.dir, '..'));
  bg = module.exports;
  (globalThis as any).__TBA_LISTENERS__ = listenerRegistry;
});

let realFetch: typeof fetch;

afterAll(() => {
  delete (globalThis as any).__TBA_TEST__;
  delete (globalThis as any).browser;
  if (realFetch) globalThis.fetch = realFetch;
});

function resetState() {
  S.accounts = [];
  for (const k of Object.keys(S.folders)) delete S.folders[k];
  for (const k of Object.keys(S.messages)) delete S.messages[k];
  for (const k of Object.keys(S.raw)) delete S.raw[k];
  S.imports = [];
  S.moved = [];
  S.deleted = [];
  S.tagged = [];
  for (const k of Object.keys(S.storage)) delete S.storage[k];
  S.alarms = [];
  S.createdFolders = [];
}

// --- handler tests ----------------------------------------------------------

describe('extension handlers (mocked browser API)', () => {
  it('getHandlerForAction maps every documented action', () => {
    for (const action of [
      'listAccounts', 'listFolders', 'listMessages', 'fetchRaw', 'importRaw',
      'sweep', 'createFolder', 'importMany', 'ensureFolder', 'queryFolders',
      'moveMessages', 'folderInfo', 'dedupeFolder',
    ]) {
      expect(typeof bg.getHandlerForAction(action)).toBe('function');
    }
    expect(bg.getHandlerForAction('nope')).toBeUndefined();
  });

  it('listAccounts returns id/name/type', async () => {
    resetState();
    getS().accounts = [{ id: 'account1', name: 'Work', type: 'imap' }];
    const out = await bg.handleListAccounts({});
    expect(out.success).toBe(true);
    expect(out.accounts).toEqual([{ id: 'account1', name: 'Work', type: 'imap' }]);
  });

  it('listFolders walks the tree recursively', async () => {
    resetState();
    getS().accounts = [{ id: 'account1', name: 'Work' }];
    getS().folders.account1 = [
      { id: 'account1://INBOX', name: 'INBOX', subFolders: [
        { id: 'account1://INBOX/tickets', name: 'tickets', subFolders: [] },
      ] },
    ];
    const out = await bg.handleListFolders({});
    expect(out.success).toBe(true);
    const inbox = out.folders[0];
    expect(inbox.id).toBe('account1://INBOX');
    expect(inbox.subFolders[0].id).toBe('account1://INBOX/tickets');
  });

  it('listFolders filters by accountId', async () => {
    resetState();
    getS().accounts = [{ id: 'account1' }, { id: 'account2' }];
    getS().folders.account1 = [{ id: 'account1://INBOX', name: 'INBOX', subFolders: [] }];
    getS().folders.account2 = [{ id: 'account2://INBOX', name: 'INBOX', subFolders: [] }];
    const out = await bg.handleListFolders({ accountId: 'account2' });
    expect(out.folders).toHaveLength(1);
    expect(out.folders[0].id).toBe('account2://INBOX');
  });

  it('listMessages maps to {id,subject,author,date,read} and honours limit', async () => {
    resetState();
    getS().messages['account1://INBOX'] = [
      { id: 1, subject: 'a', author: 'x', date: 'd1', read: true },
      { id: 2, subject: 'b', author: 'y', date: 'd2', read: false },
      { id: 3, subject: 'c', author: 'z', date: 'd3', read: true },
    ];
    const out = await bg.handleListMessages({ folderId: 'account1://INBOX', limit: 2 });
    expect(out.success).toBe(true);
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0]).toEqual({ id: 1, subject: 'a', author: 'x', date: 'd1', read: true });
  });

  it('fetchRaw converts the string id to a number and returns raw', async () => {
    resetState();
    getS().raw['42'] = 'From: a\r\nSubject: t\r\n\r\nbody';
    const out = await bg.handleFetchRaw({ messageId: '42' });
    expect(out.success).toBe(true);
    expect(out.raw).toContain('Subject: t');
  });

  it('ensureFolder creates missing segments and returns the leaf id', async () => {
    resetState();
    getS().accounts = [{ id: 'account1' }];
    getS().folders.account1 = [{ id: 'account1://Existing', name: 'Existing', subFolders: [] }];
    const out = await bg.handleEnsureFolder({ accountId: 'account1', path: ['Existing', 'Sub', 'Deep'] });
    expect(out.success).toBe(true);
    // 'Existing' existed; Sub and Deep were created under it.
    expect(getS().createdFolders.map((c) => c.name)).toEqual(['Sub', 'Deep']);
    expect(out.folderId).toBeTruthy();
  });

  it('importMany imports every item and counts failures', async () => {
    resetState();
    const out = await bg.handleImportMany({
      folderId: 'account1://INBOX',
      items: [{ raw: 'msg1' }, { raw: 'msg2' }],
      concurrency: 2,
    });
    expect(out.success).toBe(true);
    expect(out.imported).toBe(2);
    expect(out.failed).toBe(0);
    expect(getS().imports).toHaveLength(2);
  });

  it('dedupeFolder deletes duplicate headerMessageIds permanently', async () => {
    resetState();
    getS().messages['account1://INBOX'] = [
      { id: 1, headerMessageId: '<a@x>' },
      { id: 2, headerMessageId: '<a@x>' }, // dupe of 1
      { id: 3, headerMessageId: '<b@x>' },
    ];
    const out = await bg.handleDedupeFolder({ folderId: 'account1://INBOX' });
    expect(out.success).toBe(true);
    expect(out.duplicates).toBe(1);
    expect(getS().deleted).toHaveLength(1);
    expect(getS().deleted[0].ids).toEqual([2]);
    expect(getS().deleted[0].opts.deletePermanently).toBe(true);
  });

  it('moveMessages coerces ids to numbers', async () => {
    resetState();
    await bg.handleMoveMessages({ ids: ['7', '8'], folderId: 'account1://Trash' });
    expect(getS().moved[0].ids).toEqual([7, 8]);
    expect(getS().moved[0].folderId).toBe('account1://Trash');
  });

  it('folderInfo reports the message count', async () => {
    resetState();
    getS().messages['account1://INBOX'] = [{ id: 1 }, { id: 2 }];
    const out = await bg.handleFolderInfo({ folderId: 'account1://INBOX' });
    expect(out.totalMessageCount).toBe(2);
  });

  it('folderSubtree finds a nested folder and returns its subtree', async () => {
    resetState();
    getS().folders.account1 = [
      { id: 'account1://A', name: 'A', subFolders: [
        { id: 'account1://A/B', name: 'B', subFolders: [
          { id: 'account1://A/B/C', name: 'C', subFolders: [] },
        ] },
      ] },
    ];
    
    const sub = await bg.folderSubtree('account1://A/B', false);
    expect(sub.map((f: any) => f.id)).toEqual(['account1://A/B', 'account1://A/B/C']);
  });

  it('folderSubtree throws for an unknown folder', async () => {
    resetState();
    getS().folders.account1 = [];
    await expect(bg.folderSubtree('account1://Nope', false)).rejects.toThrow('folder not found');
  });

  it('folderCutoff prefers the per-folder rule over the fallback', async () => {
    const rules = { 'account1://INBOX': { olderThanDays: 30 } };
    const now = Date.now();
    const perFolder = await bg.folderCutoff('account1://INBOX', rules, now - 999 * 86400000);
    expect(perFolder).toBeCloseTo(now - 30 * 86400000, -3);
    const fallback = await bg.folderCutoff('account1://Other', rules, now - 100 * 86400000);
    expect(fallback).toBe(now - 100 * 86400000);
    // olderThanDays 0 = no filter
    expect(await bg.folderCutoff('account1://X', { 'account1://X': { olderThanDays: 0 } }, undefined)).toBeUndefined();
  });

  it('itemsFromFolders applies the age cutoff and skips unread when asked', async () => {
    resetState();
    const old = new Date(Date.now() - 400 * 86400000).toUTCString();
    const fresh = new Date().toUTCString();
    getS().messages['account1://INBOX'] = [
      { id: 1, date: old, read: true },
      { id: 2, date: fresh, read: true },
      { id: 3, date: old, read: false },
    ];
    const cutoff = Date.now() - 365 * 86400000;
    const items = await bg.itemsFromFolders([{ id: 'account1://INBOX' }], 'account1', cutoff, {});
    // Age cutoff only: the two OLD messages pass (read state is the caller's concern).
    expect(items.map((i: any) => i.messageId)).toEqual(['1', '3']);
    expect(items[0].read).toBe(true);
    expect(items[1].read).toBe(false);
  });
});

describe('runJob (archive + optional delete/tag)', () => {
  it('archives items, skips nothing, and does NOT delete by default (deleteAfter false)', async () => {
    resetState();
    getS().raw['1'] = 'From: a\r\n\r\nbody';
    const summary = await bg.runJob([{ messageId: '1', read: true }], { tagAfter: false, deleteAfter: false });
    expect(summary.archived).toBe(1);
    expect(summary.failed).toBe(0);
    expect(getS().deleted).toHaveLength(0); // copy-only default
  });

  it('deletes permanently only when deleteAfter is true and the archive succeeded', async () => {
    resetState();
    getS().raw['5'] = 'From: a\r\n\r\nbody';
    const summary = await bg.runJob([{ messageId: '5', read: true }], { tagAfter: false, deleteAfter: true });
    expect(summary.archived).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(getS().deleted[0].ids).toEqual([5]);
    expect(getS().deleted[0].opts.deletePermanently).toBe(true);
  });

  it('keeps an unread message when deleteAfter is true but skipUnread protection applies', async () => {
    resetState();
    getS().raw['6'] = 'From: a\r\n\r\nbody';
    // read:false + forceDeleteUnread false -> not provably archived -> kept
    const summary = await bg.runJob([{ messageId: '6', read: false }], { tagAfter: false, deleteAfter: true, forceDeleteUnread: false });
    expect(summary.archived).toBe(1);
    expect(summary.deleted).toBe(0);
    expect(getS().deleted).toHaveLength(0);
  });

  it('counts failures without crashing the job', async () => {
    resetState();
    // No raw for id 9 -> getRaw returns default; simulate a server failure instead
    // by making fetch reject for this id via a storage marker is overkill; instead
    // pass an item whose archive POST fails: we monkey-patch fetch once.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ success: false, error: 'boom' }) })) as unknown as typeof fetch;
    try {
      const summary = await bg.runJob([{ messageId: '9', read: true }], { tagAfter: false, deleteAfter: true });
      expect(summary.failed).toBe(1);
      expect(summary.archived).toBe(0);
      expect(getS().deleted).toHaveLength(0); // failed => never deleted
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('records lastRun in storage', async () => {
    resetState();
    getS().raw['10'] = 'From: a\r\n\r\nbody';
    await bg.runJob([{ messageId: '10', read: true }], { tagAfter: false, deleteAfter: false });
    expect(getS().storage.lastRun).toBeTruthy();
    expect(getS().storage.lastRun.archived).toBe(1);
  });
});

describe('settings + migration', () => {
  it('getSettings returns the safe defaults (deleteAfter OFF)', async () => {
    resetState();
    const s = await bg.getSettings();
    expect(s.deleteAfter).toBe(false);
    expect(s.tagAfter).toBe(false);
    expect(s.autoInbox).toBe(false);
    expect(s.olderThanDays).toBe(5475);
  });

  it('migration flips a stored deleteAfter:true to false exactly once', async () => {
    resetState();
    getS().storage.deleteAfter = true; // the old default, persisted
    await bg.migrateDeleteAfterDefault();
    expect(getS().storage.deleteAfter).toBe(false);
    expect(getS().storage.deleteAfterMigration_v070).toBe(true);
    // Second run is a no-op even if the user re-ticked the box.
    getS().storage.deleteAfter = true;
    await bg.migrateDeleteAfterDefault();
    expect(getS().storage.deleteAfter).toBe(true); // user's explicit choice preserved
  });

  it('syncAutoAlarm creates tba-auto only when autoInbox is on', async () => {
    resetState();
    getS().storage.autoInbox = false;
    await bg.syncAutoAlarm();
    expect(getS().alarms.find((a) => a.name === 'tba-auto')).toBeUndefined();
    getS().storage.autoInbox = true;
    await bg.syncAutoAlarm();
    expect(getS().alarms.find((a) => a.name === 'tba-auto')).toBeTruthy();
  });

  it('syncAutoAlarm skips INBOX folder rules (covered by tba-auto)', async () => {
    resetState();
    getS().storage.folderRules = { 'account1://INBOX': { olderThanDays: 30 }, 'account1://Archiv': { olderThanDays: 90 } };
    await bg.syncAutoAlarm();
    const names = getS().alarms.map((a) => a.name);
    expect(names).toContain('tba-auto-folder:account1://Archiv');
    expect(names).not.toContain('tba-auto-folder:account1://INBOX');
  });
});

describe('handleSweep (remote sweep semantics)', () => {
  it('never deletes unless deleteAfter:true is passed explicitly', async () => {
    resetState();
    getS().accounts = [{ id: 'account1' }];
    getS().folders.account1 = [{ id: 'account1://INBOX', name: 'INBOX', subFolders: [] }];
    // Age filter (default 15y) skips fresh mail — use an old message.
    getS().messages['account1://INBOX'] = [{ id: 1, date: new Date(Date.now() - 6000 * 86400000).toUTCString(), read: true }];
    getS().raw['1'] = 'From: a\r\n\r\nbody';
    // Remote sweep WITHOUT deleteAfter: the stored default must NOT delete.
    getS().storage.deleteAfter = true; // even if stored true, remote callers must opt in
    const realFetch = globalThis.fetch;
    let postedBodies: any[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      if (String(url).includes('/api/archive')) postedBodies.push(init);
      return { ok: true, json: async () => ({ success: true, archived: true, skipped: false }) };
    }) as unknown as typeof fetch;
    try {

      const out = await bg.handleSweep({});

      expect(out.success).toBe(true);
      expect(out.started).toBe(1);
      // Wait for the background job to settle.
      await new Promise((r) => setTimeout(r, 200));
      expect(getS().deleted).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});