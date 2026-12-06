// src/index.ts
// Thunderbird MCP Server - FastMCP implementation (entry point only).
//
// This file wires the pieces together: it creates the FastMCP server, registers
// the tool groups from src/tools/*.ts, and starts the HTTP bridge + MCP protocol
// server. All tool definitions, the no-mock bridge and the shared types live in
// their own modules (see src/AGENTS.md for the structure).

import { FastMCP, jsonSchemaAdapter } from 'fastmcp';
import type { Content } from 'fastmcp';
import { emailTools } from './tools/email.ts';
import { calendarTools } from './tools/calendar.ts';
import { contactTools } from './tools/contacts.ts';
import { automationTools } from './tools/automation.ts';
import { aiTools } from './tools/ai.ts';
import { startHTTPServer } from './bridge/http.ts';
import type { ToolDefinition } from './types/bridge.ts';

export { NOT_CONNECTED_ERROR, startHTTPServer, stopHTTPServer, communicateWithThunderbird } from './bridge/http.ts';

// Initialize FastMCP server
const server = new FastMCP({
  name: 'thunderbird-mcp',
  version: '1.0.0'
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

// Register all tool groups.
for (const tool of [...emailTools, ...calendarTools, ...contactTools, ...automationTools, ...aiTools]) {
  addTool(tool);
}

// Start HTTP server if enabled (not during tests)
if (process.env.ENABLE_HTTP_SERVER === 'true') {
  startHTTPServer();
}

// Start the MCP server only when this file is the entry point. Importing the
// module (e.g. from tests) must stay side-effect free.
if (import.meta.main) {
  server.start().catch(console.error);
}
