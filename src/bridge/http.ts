// src/bridge/http.ts
// HTTP polling bridge to the Thunderbird extension.
//
// The Bridge class owns the extension connection flag, the message queue, the
// pending-request resolvers and the HTTP endpoints the extension polls
// (/api/messages, /api/messages/{id}, /api/extension-status, /health).
//
// There is deliberately NO mock fallback: when the extension is not connected
// communicate() throws and tool handlers turn that into `{ success: false,
// error }`. A tool must never report success for something that did not
// actually happen.
//
// A default singleton is exported as the module-level functions the tools and
// tests already use (communicateWithThunderbird, startHTTPServer, ...), so
// this refactor is behaviour-preserving. Tests can also construct their own
// Bridge (e.g. `new Bridge().start(0)`) for isolated scenarios.
//
// Importing this module never starts a server; callers have to call start()
// explicitly, optionally with their own port.

import { serve } from 'bun';
import { statSync } from 'node:fs';
import { loadConfig, CONFIG_PATH_ENV, DEFAULT_CONFIG_PATH } from '../config.ts';
import type { AppConfig } from '../config.ts';
import { loadIndex, loadStateMap, ageDecrypt, parseHeaders } from '../cli.ts';
import { blobPathFor } from '../archive.ts';
import { parseMail } from '../mailtext.ts';
import { archiveRawMessage } from '../archive.ts';
import { verifyNamespace } from '../archive-identity.ts';
import { restoreRaw } from '../restore.ts';
import type { BridgeRequest, BridgeResponse, MessageId } from '../types/bridge.ts';

export const MCP_SERVER_PORT = 8642;

/**
 * Error message used whenever a tool is called without a connected extension.
 * Exported so tests and callers can match on the exact wording.
 */
export const NOT_CONNECTED_ERROR = 'Thunderbird extension not connected';

/** Resolver stored in pendingRequests, invoked when the extension answers. */
export type PendingResolver = (response: BridgeResponse) => void;

/** Whether a thrown error is "the binary could not be spawned". */
export function isBinaryMissing(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The app config, cached and re-validated on use: config.toml is re-read only
 * when its mtime changed (the old code re-read and re-parsed it on EVERY
 * HTTP request). If the config is broken, callers get a clean
 * { success:false, error } from the endpoint catch instead of silence.
 */
let _cachedConfig: { path: string; config: AppConfig; mtimeMs: number | null } | null = null;
function configPath(): string {
  return process.env[CONFIG_PATH_ENV] ?? DEFAULT_CONFIG_PATH();
}
function getConfig(): AppConfig {
  const path = configPath();
  let mtimeMs: number | null = null;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    /* unreadable config: loadConfig() below produces the real error */
  }
  if (!_cachedConfig || _cachedConfig.path !== path || _cachedConfig.mtimeMs !== mtimeMs) {
    _cachedConfig = { path, config: loadConfig(path), mtimeMs };
  }
  return _cachedConfig.config;
}
/** Config + a required key_file, or null when decryption is not configured. */
function getConfigWithKey(): { config: AppConfig; keyFile: string } | null {
  const config = getConfig();
  return config.keyFile ? { config, keyFile: config.keyFile } : null;
}

/**
 * One HTTP polling bridge. Keep one per process unless you need isolation.
 */
export class Bridge {
  private connected = false;
  private readonly messageQueue = new Map<MessageId, { message: BridgeRequest; timestamp: number }>();
  // Ids already handed to the extension: a pending message is polled for every
  // 2 s and must not be dispatched twice (a slow fetch would go out twice).
  private readonly handedOut = new Set<MessageId>();
  private readonly pendingRequests = new Map<MessageId, PendingResolver>();

  private httpServer: any = null;

  /** Is a Thunderbird extension currently connected to this bridge? */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Communicate with the Thunderbird extension.
   *
   * There is deliberately NO mock fallback: if the extension is not connected
   * this throws, and the tool handler turns that into `{ success: false,
   * error }`. A tool must never report success for something that did not
   * happen.
   *
   * Communication Flow:
   * 1. MCP server runs HTTP server on localhost:8642
   * 2. Thunderbird extension polls /api/messages every 2 seconds
   * 3. When an MCP tool is called:
   *    - Message is queued with a unique ID
   *    - The promise waits for a response (5 s timeout)
   *    - The extension picks up the message and processes it
   *    - The extension POSTs the response to /api/messages/{id}
   *    - The promise resolves with the response
   *
   * @throws {Error} 'Thunderbird extension not connected' when no extension is connected
   * @throws {Error} the original transport error (e.g. timeout) when the extension fails to answer
   */
  async communicate(message: BridgeRequest): Promise<BridgeResponse> {
    // Fail loudly instead of inventing data: an agent must never be told that
    // an email was sent (or fetched) when nothing actually happened.
    if (!this.connected) {
      throw new Error(NOT_CONNECTED_ERROR);
    }

    // Transport errors (timeout, HTTP failure, ...) are rethrown as-is so the
    // tool handlers can surface the real cause to the caller.
    return this.send(message);
  }

  /**
   * Send a message to Thunderbird via HTTP polling:
   * 1. Generate a unique message ID
   * 2. Add the message to the queue
   * 3. Wait for the response (5 s timeout)
   * 4. The extension picks up the message via polling
   * 5. The extension POSTs the response back
   * 6. The promise resolves
   */
  send(message: BridgeRequest): Promise<BridgeResponse> {
    const messageId: MessageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

    return new Promise<BridgeResponse>((resolve, reject) => {
      // Longer for sending: it may search folders for the original and open a compose window.
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(messageId);
        this.messageQueue.delete(messageId);
        this.handedOut.delete(messageId);
        reject(new Error('Timeout waiting for Thunderbird response'));
      }, message.action === 'sendEmail' || message.action === 'sweep' || message.action === 'importMany' || message.action === 'moveMessages' || message.action === 'dedupeFolder' ? 600000 : 5000);

      this.pendingRequests.set(messageId, (response: BridgeResponse) => {
        clearTimeout(timeout);
        this.pendingRequests.delete(messageId);
        resolve(response);
      });

      this.messageQueue.set(messageId, { message, timestamp: Date.now() });
      console.log(`[MCP Server] Queued message ${messageId}:`, message.action);
    });
  }

  /**
   * Start the HTTP server the extension polls. Bind to loopback only: the
   * bridge has no auth and carries mail content.
   */
  start(port: number = MCP_SERVER_PORT) {
    if (this.httpServer) {
      console.log('[MCP Server] HTTP server already running');
      return this.httpServer;
    }

    // serve() calls fetch as a plain method; capture the bridge so the handler
    // can reach the queue regardless of what `this` is inside the callback.
    const bridge = this;

    // The extension page is cross-origin (moz-extension://) to this loopback
    // server, so every response needs CORS headers — without them the browser
    // throws NetworkError and the extension can never read a response.
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };
    const respond = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...cors },
      });

    this.httpServer = serve({
      hostname: '127.0.0.1',
      port,
      async fetch(req) {
        // Preflight for the announce POST (Content-Type: application/json)
        if (req.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: cors });
        }

        const url = new URL(req.url);

        // Extension status endpoint (extension announces it's connected)
        if (url.pathname === '/api/extension-status' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            bridge.connected = body.status === 'connected';
            console.log('[MCP Server] Extension status:', bridge.connected ? 'CONNECTED' : 'DISCONNECTED');
            return respond({ success: true });
          } catch {
            return respond({ success: false, error: 'Invalid request' }, 400);
          }
        }

        // Extension polls for pending messages
        if (url.pathname === '/api/messages' && req.method === 'GET') {
          console.log('[MCP Server] poll');
          // A poll is proof of life: the extension announces itself only once
          // at startup, so a server started after Thunderbird would never see
          // that announcement.
          if (!bridge.connected) {
            bridge.connected = true;
            console.log('[MCP Server] Extension status: CONNECTED (poll)');
          }
          const messages: any[] = [];
          for (const [id, data] of bridge.messageQueue.entries()) {
            if (bridge.handedOut.has(id)) continue;
            bridge.handedOut.add(id);
            messages.push({ id, ...data });
          }
          return respond({ messages });
        }

        // Extension sends the response to a message
        if (url.pathname.startsWith('/api/messages/') && req.method === 'POST') {
          const messageId = url.pathname.split('/').pop() as MessageId;
          try {
            const body = await req.json();
            const resolver = bridge.pendingRequests.get(messageId);
            if (resolver) {
              resolver(body as BridgeResponse);
              bridge.messageQueue.delete(messageId);
              bridge.handedOut.delete(messageId);
            }
            return respond({ success: true });
          } catch {
            return respond({ success: false, error: 'Invalid request' }, 400);
          }
        }

        // Direct archive sink for extension-initiated archiving (toolbar /
        // context menu / auto-sweep). The extension already holds the raw
        // message, so it does not need the fetchRaw request/response dance.
        if (url.pathname === '/api/archive' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            if (typeof body?.raw !== 'string') {
              return respond({ success: false, error: 'raw must be a string' }, 400);
            }
            const config = getConfig();
            // Namespace safety: never write into a wrong-account / wrong-key namespace.
            const blockers = await verifyNamespace(config);
            if (blockers.length) {
              return respond({ success: false, error: 'namespace check failed: ' + blockers.map((b) => b.message).join('; ') }, 409);
            }
            console.log('[MCP Server] POST /api/archive', String(body.raw.length) + 'B');
            const outcome = await archiveRawMessage({
              raw: body.raw,
              archiveDir: config.archiveDir,
              ageRecipient: config.ageRecipient,
              ...(config.keyFile ? { ageIdentityFile: config.keyFile } : {}),
              meta: body.meta ?? {}
            });
            return respond(outcome);
          } catch (err) {
            return respond({ success: false, error: String(err) }, 400);
          }
        }

        // Restore: decrypt a blob (integrity-checked) and re-import it into a
        // Thunderbird folder via the extension.
        if (url.pathname === '/api/restore' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            return respond(await restoreRaw(getConfig(), String(body?.sha ?? ''), String(body?.folderId ?? '')));
          } catch (err) {
            return respond({ success: false, error: String(err) }, 400);
          }
        }

        // Generic RPC passthrough (list_accounts/list_folders/list_messages/fetchRaw…)
        if (url.pathname === '/api/rpc' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            const { action, ...rest } = body ?? {};
            if (!action) return respond({ success: false, error: 'action required' }, 400);
            return respond(await communicateWithThunderbird({ action, ...rest }));
          } catch (err) {
            return respond({ success: false, error: String(err) });
          }
        }

        // Restore every archived message whose Date header falls in a year,
        // into one Thunderbird folder (bulk import; local folders are fast).
        if (url.pathname === '/api/restore-year' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            const year = String(body?.year ?? '');
            const folderId = String(body?.folderId ?? '');
            if (!/^\d{4}$/.test(year) || !folderId) {
              return respond({ success: false, error: 'year (YYYY) and folderId are required' }, 400);
            }
            const withKey = getConfigWithKey();
            if (!withKey) return respond({ success: false, error: 'no key_file configured' });
            const config = withKey.config;
            const index = await loadIndex(config.archiveDir, withKey.keyFile);
            const all = Object.keys(index).filter((s) => (index[s].date ?? '').includes(' ' + year));
            const limit = Number(body?.limit ?? 0);
            const shas = limit > 0 ? all.slice(0, limit) : all;
            let restored = 0;
            const failed: string[] = [];
            const t0 = Date.now();
            const CHUNK = 100;
            const blobs: string[] = [];
            for (const sha of shas) {
              try {
                blobs.push(await ageDecrypt(blobPathFor(config.archiveDir, sha), withKey.keyFile));
              } catch (err) {
                failed.push(sha.slice(0, 12));
              }
            }
            for (let i = 0; i < blobs.length; i += CHUNK) {
              const items = blobs.slice(i, i + CHUNK).map((raw) => ({ raw }));
              const out = await communicateWithThunderbird({ action: 'importMany', folderId, items });
              restored += out?.imported ?? 0;
              if (out?.failed) failed.push(`chunk-${i}:${out.failed}`);
            }
            return respond({ success: true, year, folderId, total: shas.length, restored, failed, elapsedMs: Date.now() - t0 });
          } catch (err) {
            return respond({ success: false, error: String(err) }, 500);
          }
        }

        // Archive search (headers only) — same local index as the CLI.
        if (url.pathname === '/api/archive/search') {
          try {
            const withKey = getConfigWithKey();
            if (!withKey) return respond({ success: false, error: 'no key_file configured' });
            const config = withKey.config;
            const q = (url.searchParams.get('q') ?? '').toLowerCase();
            const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 500);
            const index = await loadIndex(config.archiveDir, withKey.keyFile);
            const state = await loadStateMap(config);
            const hits = Object.entries(index)
              .filter(([, e]) => [e.from, e.to, e.subject, e.date].some((v) => v?.toLowerCase().includes(q)))
              .sort((a, b) => (b[1].date ?? '').localeCompare(a[1].date ?? ''))
              .slice(0, limit)
              .map(([sha, e]) => ({ sha, ...e, folder: state[sha]?.folder ?? '' }));
            return respond({ success: true, total: hits.length, hits });
          } catch (err) {
            return respond({ success: false, error: String(err) }, 500);
          }
        }

        // Archive message display (decrypted on demand, never cached to disk).
        if (url.pathname === '/api/archive/message') {
          try {
            const withKey = getConfigWithKey();
            if (!withKey) return respond({ success: false, error: 'no key_file configured' });
            const config = withKey.config;
            const sha = String(url.searchParams.get('sha') ?? '');
            if (!/^[0-9a-f]{64}$/.test(sha)) return respond({ success: false, error: 'sha required' }, 400);
            const raw = await ageDecrypt(blobPathFor(config.archiveDir, sha), withKey.keyFile);
            const head = parseHeaders(raw);
            const mail = parseMail(raw);
            const state = await loadStateMap(config);
            return respond({ success: true, sha, ...head, folder: state[sha]?.folder ?? '', messageId: state[sha]?.messageId ?? '', text: mail.text, html: mail.html ?? '' });
          } catch (err) {
            return respond({ success: false, error: String(err) }, 500);
          }
        }

        // Restore a year into the ORIGINAL folders recorded in state.jsonl.
        // Uses a local staging folder: bulk import is fast, then move to IMAP
        // targets in batches (1 message import ~2 s; move ~0.075 s).
        if (url.pathname === '/api/restore-original' && req.method === 'POST') {
          try {
            const body: any = await req.json();
            const year = String(body?.year ?? '');
            if (!/^\d{4}$/.test(year)) return respond({ success: false, error: 'year (YYYY) required' }, 400);
            const onlyFolder = String(body?.folder ?? '');
            const limit = Number(body?.limit ?? 0);
            const withKey = getConfigWithKey();
            if (!withKey) return respond({ success: false, error: 'no key_file configured' });
            const config = withKey.config;
            const index = await loadIndex(config.archiveDir, withKey.keyFile);
            const state = await loadStateMap(config);
            const rows = Object.keys(index)
              .filter((s) => (index[s].date ?? '').includes(' ' + year))
              .map((sha) => ({ sha, folder: state[sha]?.folder ?? '' }))
              .filter((r) => r.folder && r.folder.includes('://') && !r.folder.endsWith('//Trash'))
              .filter((r) => !onlyFolder || r.folder === onlyFolder)
              .slice(0, limit > 0 ? limit : undefined);
            const groups = new Map<string, string[]>();
            for (const r of rows) {
              if (!groups.has(r.folder)) groups.set(r.folder, []);
              groups.get(r.folder)!.push(r.sha);
            }
            const summary: Record<string, { total: number; imported: number; failed: number; folderId?: string; error?: string }> = {};
            const staging = await communicateWithThunderbird({ action: 'ensureFolder', accountId: 'account2', path: ['Restore-Staging'] });
            if (!staging?.success) return respond({ success: false, error: `staging folder: ${staging?.error}` }, 500);
            const stagingId = staging.folderId;
            const IMPORT_CHUNK = 200;
            const MOVE_CHUNK = 1000;
            for (const [folder, shas] of groups) {
              const accountId = folder.slice(0, folder.indexOf('://'));
              const segments = folder.slice(folder.indexOf('://') + 3).split('/').filter(Boolean);
              const ensured = await communicateWithThunderbird({ action: 'ensureFolder', accountId, path: segments });
              if (!ensured?.success) {
                summary[folder] = { total: shas.length, imported: 0, failed: shas.length, error: ensured?.error };
                continue;
              }
              const targetId = ensured.folderId;
              const blobs: string[] = [];
              for (const sha of shas) {
                try {
                  blobs.push(await ageDecrypt(blobPathFor(config.archiveDir, sha), withKey.keyFile));
                } catch { /* counted as failed below */ }
              }
              let moved = 0;
              let failed = shas.length - blobs.length;
              for (let i = 0; i < blobs.length; i += IMPORT_CHUNK) {
                const items = blobs.slice(i, i + IMPORT_CHUNK).map((raw) => ({ raw }));
                const out = await communicateWithThunderbird({ action: 'importMany', folderId: stagingId, items, concurrency: 10 });
                failed += out?.failed ?? 0;
                const ids = out?.ids ?? [];
                for (let j = 0; j < ids.length; j += MOVE_CHUNK) {
                  const chunk = ids.slice(j, j + MOVE_CHUNK);
                  const mv = await communicateWithThunderbird({ action: 'moveMessages', ids: chunk, folderId: targetId });
                  if (!mv?.success) failed += chunk.length;
                  else moved += chunk.length;
                }
              }
              summary[folder] = { total: shas.length, imported: moved, failed, folderId: targetId };
              console.log('[MCP Server] restore group', folder, moved, '/', shas.length);
            }
            const total = Object.values(summary).reduce((a, s) => a + s.total, 0);
            const imported = Object.values(summary).reduce((a, s) => a + s.imported, 0);
            const failed = Object.values(summary).reduce((a, s) => a + s.failed, 0);
            return respond({ success: true, year, total, imported, failed, folders: summary });
          } catch (err) {
            return respond({ success: false, error: String(err) }, 500);
          }
        }

        // Sweep trigger for shell/cron use (same RPC the MCP tool wraps)
        if (url.pathname === '/api/sweep' && req.method === 'POST') {
          try {
            const body: any = await req.json().catch(() => ({}));
            return respond(await communicateWithThunderbird({ action: 'sweep', ...(body ?? {}) }));
          } catch (err) {
            return respond({ success: false, error: String(err) });
          }
        }

        // Health check
        if (url.pathname === '/health' && req.method === 'GET') {
          return respond({
            status: 'ok',
            thunderbirdConnected: bridge.connected,
            pendingMessages: bridge.messageQueue.size,
            timestamp: Date.now()
          });
        }

        return new Response('Not Found', { status: 404, headers: cors });
      },
    });

    console.log(`[MCP Server] HTTP API listening on http://localhost:${this.httpServer.port ?? port}`);

    return this.httpServer;
  }

  /**
   * Stop the HTTP bridge and reset all state (used by tests to release ports
   * and by the default singleton at shutdown).
   */
  stop(): void {
    if (!this.httpServer) {
      return;
    }
    this.httpServer.stop(true);
    this.httpServer = null;
    this.connected = false;
    this.messageQueue.clear();
    this.handedOut.clear();
    this.pendingRequests.clear();
  }
}

// Default singleton: the bridge the MCP tools talk to. Exported both as the
// class and as the module-level functions the rest of the codebase uses, so
// the class extraction stays a no-op for every existing caller.
const defaultBridge = new Bridge();

export const isThunderbirdConnected = (): boolean => defaultBridge.isConnected();
export const communicateWithThunderbird = (message: BridgeRequest): Promise<BridgeResponse> =>
  defaultBridge.communicate(message);
export const sendToThunderbirdHTTP = (message: BridgeRequest): Promise<BridgeResponse> =>
  defaultBridge.send(message);
export const startHTTPServer = (port: number = MCP_SERVER_PORT) => defaultBridge.start(port);
export const stopHTTPServer = (): void => defaultBridge.stop();
