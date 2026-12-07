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
import { loadConfig } from '../config.ts';
import { archiveRawMessage } from '../archive.ts';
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
      }, message.action === 'sendEmail' || message.action === 'sweep' ? 60000 : 5000);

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
            const config = loadConfig();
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
            return respond(await restoreRaw(loadConfig(), String(body?.sha ?? ''), String(body?.folderId ?? '')));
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
      }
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
