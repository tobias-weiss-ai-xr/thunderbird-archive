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

announceConnected();

// ============== MESSAGE POLLING ==============

setInterval(pollForMessages, POLL_INTERVAL_MS);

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
    'fetchRaw': handleFetchRaw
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

async function handleFetchRaw(request) {
  try {
    const raw = await browser.messages.getRaw(Number(request.messageId));
    return { success: true, raw };
  } catch (error) {
    console.error('[Extension] Failed to fetch raw message:', error);
    throw error;
  }
}
