// tests/bridge.test.ts
// Self-contained tests for the HTTP polling bridge (src/bridge/http.ts).
//
// There is NO live Thunderbird: the test plays the part of the extension,
// starting the bridge in-process on an ephemeral port (startHTTPServer(0)),
// polling GET /api/messages, and POSTing { success: true, ... } back to
// /api/messages/<id>. It asserts the module-level handlers resolve correctly,
// a queued message is handed out exactly once, the extension connection is
// required before any request is sent, timeouts abort, and /health reports
// connection + pending state.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  communicateWithThunderbird,
  isThunderbirdConnected,
  NOT_CONNECTED_ERROR,
  startHTTPServer,
  stopHTTPServer,
} from '../src/bridge/http.ts';

let base: string;
let server: any;

beforeEach(() => {
  stopHTTPServer();
  server = startHTTPServer(0);
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  stopHTTPServer();
});

interface PolledMessage {
  id: string;
  message: Record<string, unknown>;
}

/** Simulate the extension's periodic poll for pending messages. */
async function pollMessages(): Promise<PolledMessage[]> {
  const res = await fetch(`${base}/api/messages`);
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { messages: PolledMessage[] };
  return body.messages;
}

/** Simulate the extension POSTing its answer back to the bridge. */
async function postResponse(id: string, response: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${base}/api/messages/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(response),
  });
  expect(res.ok).toBe(true);
}

describe('bridge HTTP polling', () => {
  it('aborts with NOT_CONNECTED_ERROR when no extension is connected', async () => {
    expect(isThunderbirdConnected()).toBe(false);

    const promise = communicateWithThunderbird({ action: 'listAccounts' });
    await expect(promise).rejects.toThrow(NOT_CONNECTED_ERROR);
    expect(isThunderbirdConnected()).toBe(false);
  });

  it('a poll marks the extension connected (proof of life)', async () => {
    expect(isThunderbirdConnected()).toBe(false);

    const messages = await pollMessages();
    expect(messages).toHaveLength(0);
    expect(isThunderbirdConnected()).toBe(true);
  });

  it('hands a queued message out exactly once and correlates the POSTed response', async () => {
    // Poll once to connect, exactly like the extension does at startup.
    await pollMessages();

    const pending = communicateWithThunderbird({ action: 'listAccounts' });

    const firstPoll = await pollMessages();
    expect(firstPoll).toHaveLength(1);
    const { id, message } = firstPoll[0];
    expect(id).toMatch(/^msg-/);
    expect(message.action).toBe('listAccounts');

    // The same message must never be handed out twice.
    const secondPoll = await pollMessages();
    expect(secondPoll).toHaveLength(0);

    await postResponse(id, {
      success: true,
      accounts: [{ id: 'acct1', name: 'Test', type: 'none' }],
    });

    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0].id).toBe('acct1');
  });

  it('resolves each request with its own correlated response', async () => {
    await pollMessages(); // connect

    const first = communicateWithThunderbird({ action: 'listAccounts' });
    const second = communicateWithThunderbird({ action: 'listFolders', accountId: 'acct1' });

    const firstPoll = await pollMessages();
    expect(firstPoll).toHaveLength(2);
    const firstMsg = firstPoll.find((m) => m.message.action === 'listAccounts')!;
    const secondMsg = firstPoll.find((m) => m.message.action === 'listFolders')!;

    // Answer out of order to prove correlation is id-based, not FIFO.
    await postResponse(secondMsg.id, { success: true, folders: [{ id: 'f1', name: 'Inbox' }] });
    await postResponse(firstMsg.id, { success: true, accounts: [{ id: 'acct1' }] });

    const resultFirst = await first;
    const resultSecond = await second;
    expect(resultFirst.accounts).toHaveLength(1);
    expect(resultSecond.folders).toHaveLength(1);
    expect(resultSecond.folders[0].id).toBe('f1');
  });

  // The bridge's own timeout is 5000 ms, so raise the per-test timeout above
  // bun's default 5000 ms fence (third argument = test timeout in ms).
  it('rejects with a timeout when the extension never answers', async () => {
    await pollMessages(); // connect

    const start = Date.now();
    const pending = communicateWithThunderbird({ action: 'listMessages', folderId: 'f1' });
    await expect(pending).rejects.toThrow('Timeout waiting for Thunderbird response');
    expect(Date.now() - start).toBeGreaterThan(4500);
  }, 15000);

  it('serves /health with connection status and pending count', async () => {
    const before = (await (await fetch(`${base}/health`)).json()) as {
      status: string;
      thunderbirdConnected: boolean;
      pendingMessages: number;
    };
    expect(before.status).toBe('ok');
    expect(before.thunderbirdConnected).toBe(false);
    expect(before.pendingMessages).toBe(0);

    await pollMessages(); // connect
    const after = (await (await fetch(`${base}/health`)).json()) as {
      status: string;
      thunderbirdConnected: boolean;
      pendingMessages: number;
    };
    expect(after.thunderbirdConnected).toBe(true);
    expect(after.pendingMessages).toBe(0);
  });

  it('responds with CORS headers so the browser extension can read responses', async () => {
    const res: any = await fetch(`${base}/api/messages`);
    // Without this header the MV2 extension background script sees the
    // correctly-served response as NetworkError and never reads it.
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    // OPTIONS preflight (announce POST uses Content-Type: application/json)
    const pre = await fetch(`${base}/api/extension-status`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
  });
});
