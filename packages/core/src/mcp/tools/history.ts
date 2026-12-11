import { z } from 'zod';
import type { ToolRegistry } from '../registry.js';
import type { OursClient } from '@ours.network/sdk';

import { runTool, type McpTextResult, type OursClientProvider } from '../tool.js';

const historyQuery = {
  peer_cid: z.string().min(1).optional().describe('Authenticated peer principal CID to filter by (alone: every identity of that principal).'),
  peer_identity: z.string().min(1).optional().describe('Remote identity name within peer_cid; only valid together with peer_cid.'),
  direction: z.enum(['in', 'out']).optional().describe('Filter by inbound or outbound direction.'),
  before_seq: z.number().int().positive().optional().describe('Return items with seq below this pagination cursor.'),
  limit: z.number().int().min(1).max(200).optional().describe('Page size from 1 to 200 (default 50).'),
};

function pageResult<T>(page: { items: T[]; next_cursor: number | null }, format?: 'json'): McpTextResult {
  const payload = { count: page.items.length, items: page.items, next_cursor: page.next_cursor };
  return {
    content: [{ type: 'text', text: format === 'json' ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

function itemResult<T>(item: T | null): McpTextResult {
  const payload = { item };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

export function registerHistoryTools(server: ToolRegistry, clientFor: OursClientProvider): void {
  server.tool('bound')(
    'list_history',
    'Search persistent message history for the bound identity, newest first. Filter by ' +
      'authenticated peer principal CID (optionally one remote identity of it) and/or direction, and paginate with before_seq. ' +
      'Returns message bodies, read/delivery state, reply metadata, and next_cursor. Read-only.',
    { ...historyQuery, format: z.literal('json').optional().describe('Return compact JSON text for explicit machine parsing.') },
    async ({ format, ...query }, extra) => runTool(clientFor(extra), (c) => c.listHistory(query), (page) => pageResult(page, format)),
  );

  server.tool('bound')(
    'get_history_item',
    'Look up one persistent message-history item by exact wire_id for the bound identity. ' +
      'Returns null when it is not present. Read-only.',
    { wire_id: z.string().min(1).describe('Exact message wire_id.') },
    async ({ wire_id }, extra) => runTool(clientFor(extra), (c) => c.getHistoryItem({ wire_id }), itemResult),
  );

  server.tool('bound')(
    'list_files',
    'Search persistent file history for the bound identity, newest first. Filter by ' +
      'authenticated peer principal CID (optionally one remote identity of it) and/or direction, and paginate with before_seq. ' +
      'Returns metadata and blob provenance, never file bytes. Read-only.',
    historyQuery,
    async (query, extra) => runTool(clientFor(extra), (c) => c.listFiles(query), pageResult),
  );

  server.tool('bound')(
    'get_file_info',
    'Look up one persistent file-history item by exact wire_id for the bound identity. ' +
      'Returns metadata only, or null when absent. Use save_file to stream its bytes to a chosen path.',
    { wire_id: z.string().min(1).describe('Exact file wire_id.') },
    async ({ wire_id }, extra) => runTool(clientFor(extra), (c) => c.getFileInfo({ wire_id }), itemResult),
  );
}
