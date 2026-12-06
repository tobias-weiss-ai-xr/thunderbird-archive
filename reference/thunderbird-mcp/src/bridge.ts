// src/types/bridge.ts
// Shared types for the Thunderbird HTTP polling bridge and the MCP tool registry.
//
// A BridgeRequest is what an MCP tool hands to communicateWithThunderbird; the
// Thunderbird extension posts a BridgeResponse back over HTTP. Tool handlers
// always resolve to a BridgeResponse-shaped object ({ success, error?, ... }).

/**
 * Action + payload sent from an MCP tool to the Thunderbird extension.
 * The `action` names the endpoint the extension should run (e.g. 'fetchEmails').
 */
export interface BridgeRequest {
  action: string;
  // Payload is intentionally loosely typed: it varies per action (emailId,
  // folderId, to/cc/bcc, ...). Tool handlers and the extension agree on shape.
  [key: string]: any;
}

/**
 * Response the Thunderbird extension (or a tool handler) returns.
 * `success` is always present; `error` carries the human-readable failure when
 * success is false.
 */
export interface BridgeResponse {
  success: boolean;
  error?: string;
  // Result payload is intentionally loosely typed: it varies per action
  // (emails, events, contacts, folders, data, ...).
  [key: string]: any;
}

/**
 * Message-id type used to correlate a queued request with its response
 * (e.g. `msg-1710000000000-abc123def`).
 */
export type MessageId = string;

/**
 * A single MCP tool definition. Kept structural so each src/tools/*.ts file can
 * declare plain arrays of these and index.ts registers them all with FastMCP.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters?: Record<string, any>;
  handler: (params?: any) => Promise<any>;
}
