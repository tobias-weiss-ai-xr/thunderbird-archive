// src/index.ts
// T7 — FastMCP server entry for thunderbird-archive.
//
// Wires the pieces together, modeled on thunderbird-mcp's src/index.ts (MIT):
// creates the FastMCP server, registers the fixed tool set via the local
// adapter helpers (toFastMcpTool / addTool / getTool / getTools) so tests can
// invoke handlers directly without the MCP protocol layer, and starts the HTTP
// bridge + MCP protocol server.
//
// Tools talk to the Thunderbird extension over the HTTP polling bridge
// (src/bridge/http.ts) and the age-encrypted archive core (src/archive.ts).
// Config comes from src/config.ts (loadConfig). Tool handlers never throw:
// a missing extension surfaces as { success: false, error } with
// NOT_CONNECTED_ERROR's wording.

import { FastMCP, jsonSchemaAdapter } from 'fastmcp';
import type { Content } from 'fastmcp';
import { startHTTPServer } from './bridge/http.ts';
import { NOT_CONNECTED_ERROR, communicateWithThunderbird } from './bridge/http.ts';
import { restoreRaw } from './restore.ts';
import { loadIndex, loadStateMap, ageDecrypt, parseHeaders } from './cli.ts';
import { blobPathFor } from './archive.ts';
import { parseMail } from './mailtext.ts';
import { loadConfig } from './config.ts';
import type { AppConfig } from './config.ts';
import { archiveRawMessage, verifyArchive } from './archive.ts';
import { verifyNamespace } from './archive-identity.ts';
import type { ToolDefinition } from './types/bridge.ts';

export { NOT_CONNECTED_ERROR, startHTTPServer, stopHTTPServer, communicateWithThunderbird } from './bridge/http.ts';

// Config is loaded lazily (once) so importing this module — e.g. from tests —
// stays side-effect free and does not require a real config file on disk.
let _config: AppConfig | null = null;
function getConfig(): AppConfig {
  if (!_config) {
    _config = loadConfig();
  }
  return _config;
}

// Initialize FastMCP server
const server = new FastMCP({
  name: 'thunderbird-archive',
  version: '0.1.0'
});

// Tool registry.
//
// Every tool is registered both with FastMCP and in this local registry so the
// handlers can be invoked directly (e.g. from tests) without spinning up the
// MCP protocol layer.
const tools: ToolDefinition[] = [];

/**
 * Translate a flat 2.x tool definition ({ key: { type, required } } parameters,
 * `handler` returning a plain object) into the FastMCP >= 3 shape (Standard
 * Schema via jsonSchemaAdapter, `execute` returning MCP content).
 */
export function toFastMcpTool(tool: ToolDefinition) {
  const properties: Record<string, any> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(tool.parameters ?? {})) {
    const { required: isRequired, ...jsonSchema } = spec;
    properties[key] = jsonSchema;
    if (isRequired) required.push(key);
  }

  return {
    name: tool.name,
    description: tool.description,
    parameters: jsonSchemaAdapter({ type: 'object', properties, required }),
    execute: async (params?: any) => {
      const result = await tool.handler(params);
      const content: Content[] = [{ type: 'text', text: JSON.stringify(result) }];
      return { content, isError: result?.success === false };
    }
  };
}

/**
 * Register a tool both in the local registry (for direct handler calls from
 * tests) and with FastMCP.
 */
function addTool(tool: ToolDefinition): void {
  tools.push(tool);
  server.addTool(toFastMcpTool(tool) as any);
}

/**
 * Look up a registered tool by name (mainly useful for tests).
 */
export function getTool(name: string): ToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}

/**
 * All registered tools, ordered by registration.
 */
export function getTools(): ToolDefinition[] {
  return [...tools];
}

/**
 * Call the bridge, converting a thrown NOT_CONNECTED_ERROR (or any transport
 * error) into { success: false, error } — a tool must never throw.
 */
async function bridgeCall(action: string, params?: Record<string, unknown>): Promise<any> {
  try {
    return await communicateWithThunderbird({ action, ...(params ?? {}) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, error: message };
  }
}

// The fixed tool set. Names and parameter requirements are part of the public
// contract — do not rename them.
const toolDefinitions: ToolDefinition[] = [
  {
    name: "list_accounts",
    description: 'List all Thunderbird email accounts.',
    parameters: {},
    handler: async () => bridgeCall('listAccounts', {})
  },
  {
    name: "list_folders",
    description: 'List folders for all accounts, or for a single account when accountId is given.',
    parameters: {
      accountId: { type: 'string', required: false }
    },
    handler: async (params?: any) => {
      const { accountId } = params ?? {};
      return bridgeCall('listFolders', accountId ? { accountId } : {});
    }
  },
  {
    name: "list_messages",
    description: 'List messages in a folder (optionally limited).',
    parameters: {
      folderId: { type: 'string', required: true },
      limit: { type: 'number', required: false }
    },
    handler: async (params?: any) => {
      const { folderId, limit } = params ?? {};
      const payload: Record<string, unknown> = { folderId };
      if (limit !== undefined) payload.limit = limit;
      return bridgeCall('listMessages', payload);
    }
  },
  {
    name: "fetch_message",
    description: 'Fetch the raw RFC822 text of a message by messageId.',
    parameters: {
      messageId: { type: 'string', required: true }
    },
    handler: async (params?: any) => {
      const { messageId } = params ?? {};
      return bridgeCall('fetchRaw', { messageId });
    }
  },
  {
    name: "archive_email",
    description:
      'Fetch a raw message from Thunderbird and archive it as an age-encrypted, ' +
      'content-addressed blob in the archive dir.',
    parameters: {
      messageId: { type: 'string', required: true },
      account: { type: 'string', required: false },
      folder: { type: 'string', required: false }
    },
    handler: async (params?: any) => {
      const { messageId, account, folder } = params ?? {};
      if (!messageId) {
        return { success: false, error: 'messageId is required' };
      }

      // 1) Fetch the raw message over the bridge.
      let raw: string;
      try {
        const result = await communicateWithThunderbird({ action: 'fetchRaw', messageId });
        if (result && typeof result === 'object' && result.success === false) {
          return { success: false, error: result.error ?? `fetchRaw failed for message ${messageId}` };
        }
        raw = result?.raw;
        if (typeof raw !== 'string' || raw.length === 0) {
          return { success: false, error: `fetchRaw returned no raw message for ${messageId}` };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: message };
      }

      // 2) Archive the raw plaintext as an age-encrypted blob.
      const blockers = await namespaceBlockers();
      if (blockers.length) {
        return { success: false, error: 'namespace check failed: ' + blockers.join('; ') };
      }
      const config = getConfig();
      const outcome = await archiveRawMessage({
        raw,
        archiveDir: config.archiveDir,
        ageRecipient: config.ageRecipient,
        ...(config.keyFile ? { ageIdentityFile: config.keyFile } : {}),
        meta: { account, folder, messageId }
      });
      if (!outcome.success) {
        return outcome;
      }

      // 3) Return the archive result.
      return {
        archived: outcome.archived,
        skipped: outcome.skipped,
        hash: outcome.hash,
        path: outcome.path
      };
    }
  },
  {
    name: "verify_archive",
    description: 'Verify every archived blob decrypts and matches its content hash (requires key_file).',
    parameters: {},
    handler: async () => {
      const config = getConfig();
      if (!config.keyFile) {
        return { success: false, error: 'no key_file configured' };
      }
      const outcome = await verifyArchive({
        archiveDir: config.archiveDir,
        ageIdentityFile: config.keyFile
      });
      return outcome;
    }
  }
,
  {
    name: "archive_sweep",
    description:
      'Trigger the extension to archive (and, per its stored setting, delete) every ' +
      'folder of every account. Returns immediately after enumeration.',
    parameters: {
      olderThanDays: { type: 'number', required: false, description: 'age cutoff in days; 0 = no filter; omitted = stored setting' },
      skipUnread: { type: 'boolean', required: false, description: 'skip unread messages (default true for remote sweeps)' },
      tagAfter: { type: 'boolean', required: false },
      deleteAfter: { type: 'boolean', required: false }
    },
    handler: async (params?: any) => {
      const blockers = await namespaceBlockers();
      if (blockers.length) {
        return { success: false, error: 'namespace check failed: ' + blockers.join('; ') };
      }
      try {
        return await communicateWithThunderbird({ action: 'sweep', ...(params ?? {}) });
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  },
  {
    name: "search_archive",
    description: 'Search the encrypted archive by subject/from/to/date. Header-only index, local cache.',
    parameters: {
      query: { type: 'string', required: true },
      limit: { type: 'number', required: false }
    },
    handler: async (params?: any) => {
      const config = getConfig();
      if (!config.keyFile) return { success: false, error: 'no key_file configured' };
      const q = String(params?.query ?? '').toLowerCase();
      const limit = Math.min(Number(params?.limit ?? 100), 500);
      const index = await loadIndex(config.archiveDir, config.keyFile);
      const state = await loadStateMap(config);
      const hits = Object.entries(index)
        .filter(([, e]) => [e.from, e.to, e.subject, e.date].some((v) => v?.toLowerCase().includes(q)))
        .sort((a, b) => (b[1].date ?? '').localeCompare(a[1].date ?? ''))
        .slice(0, limit)
        .map(([sha, e]) => ({ sha, ...e, folder: state[sha]?.folder ?? '' }));
      return { success: true, total: hits.length, hits };
    }
  },
  {
    name: "get_archived_message",
    description: 'Decrypt one archived blob and return headers + readable text body.',
    parameters: { sha: { type: 'string', required: true } },
    handler: async (params?: any) => {
      const config = getConfig();
      if (!config.keyFile) return { success: false, error: 'no key_file configured' };
      const sha = String(params?.sha ?? '');
      if (!/^[0-9a-f]{64}$/.test(sha)) return { success: false, error: 'sha required' };
      try {
        const raw = await ageDecrypt(blobPathFor(config.archiveDir, sha), config.keyFile);
        const head = parseHeaders(raw);
        const mail = parseMail(raw);
        const state = await loadStateMap(config);
        return { success: true, sha, ...head, folder: state[sha]?.folder ?? '', messageId: state[sha]?.messageId ?? '', text: mail.text };
      } catch (err) {
        return { success: false, error: String(err) };
      }
    }
  },
  {
    name: "restore_email",
    description:
      'Decrypt an archived blob (verifying its content hash) and re-import the ' +
      'message into a Thunderbird folder. Restores do not touch state.jsonl.',
    parameters: {
      sha: { type: 'string', required: true, description: '64-char hex blob hash (state.jsonl sha256 field)' },
      folderId: { type: 'string', required: true, description: 'destination Thunderbird folder id, e.g. account1//INBOX' }
    },
    handler: async (params?: any) => {
      const { sha, folderId } = params ?? {};
      if (!sha || !folderId) return { success: false, error: 'sha and folderId are required' };
      return await restoreRaw(getConfig(), String(sha), String(folderId));
    }
  }
];

// Register all tools.
for (const tool of toolDefinitions) {
  addTool(tool);
}

// Namespace safety probe: before any archiving, confirm the sync root exists,
// the expected account is present (when configured), and the key can decrypt
// an existing blob in the namespace. Failures are logged loudly and block the
// archive endpoints (archive_email / archive_sweep return the problem instead
// of writing unreadable or wrong-account blobs).
let _namespaceProblems: string[] | null = null;
async function namespaceBlockers(): Promise<string[]> {
  if (_namespaceProblems) return _namespaceProblems;
  const problems = await verifyNamespace(getConfig());
  _namespaceProblems = problems.map((p) => `[${p.check}] ${p.message}`);
  return _namespaceProblems;
}

// Start the HTTP bridge only when explicitly enabled (never during tests).
if (process.env.ENABLE_HTTP_SERVER === 'true') {
  const config = getConfig();
  startHTTPServer(config.bridgePort);
}

// Start the MCP server only when this file is the entry point. Importing the
// module (e.g. from tests) must stay side-effect free.
if (import.meta.main) {
  // Run the probe once at startup and surface any fatal problems.
  namespaceBlockers().then((blockers) => {
    if (blockers.length) {
      console.error('[thunderbird-archive] NAMESPACE CHECKS FAILED — archiving is disabled:');
      for (const b of blockers) console.error('  - ' + b);
    } else {
      console.log('[thunderbird-archive] namespace checks passed');
    }
  });
  server.start().catch(console.error);
}
