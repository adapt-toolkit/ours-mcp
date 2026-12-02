import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OursError } from '@ours.network/sdk';
import { createManagedOursMcpServer } from '@ours.network/mcp/server';

async function callReadTool(result, { name = 'list_contacts', args = {}, expectedCalls = 1, expectedQuery = args } = {}) {
  const calls = [];
  const expectedMethod = name === 'list_contacts' ? 'listContacts' : 'listHistory';
  const sdk = new Proxy({}, {
    get: (_target, method) => method === 'then' ? undefined : async (...inputs) => {
      calls.push(method);
      assert.equal(method, expectedMethod, 'must use only the already-bound read operation');
      assert.deepEqual(inputs, name === 'list_contacts' ? [] : [expectedQuery]);
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const server = createManagedOursMcpServer(sdk, 'test', {}, {
    admit: async () => () => {},
    fileContext: {
      read: async () => { throw Error('unexpected file read'); },
      write: async () => { throw Error('unexpected file write'); },
      canRead: async () => { throw Error('unexpected file probe'); },
    },
  });
  const client = new Client({ name: 'contacts-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const response = await client.callTool({ name, arguments: args });
    assert.deepEqual(calls, Array(expectedCalls).fill(expectedMethod));
    return response;
  } finally {
    await client.close();
    await server.close();
  }
}

test('bound contacts expose exact SDK names and CIDs while preserving annotated text', async () => {
  const result = await callReadTool({
    contacts: [{ name: 'Peer "One"', container_id: 'A'.repeat(64) }],
    origins: { ['A'.repeat(64)]: 'invite-id' },
    pending: [{ name: 'Pending', container_id: 'B'.repeat(64), queued: 2 }],
    roots: { ['A'.repeat(64)]: { root_name: 'Human', root_cid: 'root-cid', role_id: 'Research' } },
    degraded: [{ cid: 'A'.repeat(64), name: 'Peer "One"', attempts: 1, queued: 3 }],
    renames: { ['A'.repeat(64)]: 'Old Peer' },
  });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, {
    contacts: [{ name: 'Peer "One"', container_id: 'A'.repeat(64) }],
  });
  assert.deepEqual(result.content, [{ type: 'text', text:
    `Contacts (1):\n• Peer "One" — ${'A'.repeat(64)}  [role "Research" of Human]` +
    ' — ⚠ keys pending restore (3 queued)' +
    ' — ⚠ renamed on import (two contacts were named "Old Peer"; do NOT assume the one keeping the bare name is the live one — verify by container id, settle with rename_contact)' +
    `\n\nPending local introductions (1) — approve/reject with respond_to_introduction:\n• Pending — ${'B'.repeat(64)} (2 queued messages)`,
  }]);
});

test('empty contacts expose an empty array and preserve existing text', async () => {
  const result = await callReadTool({ contacts: [], origins: {}, pending: [], roots: {}, degraded: [], renames: {} });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, { contacts: [] });
  assert.deepEqual(result.content, [{ type: 'text', text: 'No contacts yet.' }]);
});

test('binding errors preserve text and isError without contacts or hidden retry', async () => {
  const result = await callReadTool(new OursError('NOT_BOUND', 'No identity bound to this session.'));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: 'No identity bound to this session.' }]);
});

for (const contacts of [[], [{ name: 'Peer "One"\n二', container_id: 'C'.repeat(64) }]]) {
  test(`explicit JSON contacts preserve exact values (${contacts.length} contacts)`, async () => {
    const result = await callReadTool({ contacts, origins: {}, pending: [], roots: {}, degraded: [], renames: {} }, { args: { format: 'json' } });
    const payload = { contacts };
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, payload);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(payload) }]);
    assert.deepEqual(JSON.parse(result.content[0].text), payload);
  });
}

for (const page of [
  { items: [], next_cursor: null },
  { items: [{ seq: 9, text: 'message\n"body"', wire_id: 'D'.repeat(64) }], next_cursor: 9 },
]) {
  for (const format of [undefined, 'json']) {
    test(`history preserves page/cursor and strips format (${page.items.length} items, ${format ?? 'default'})`, async () => {
      const query = { peer_cid: 'C'.repeat(64), before_seq: 10, limit: 1 };
      const args = { ...query, ...(format ? { format } : {}) };
      const result = await callReadTool(page, { name: 'list_history', args, expectedQuery: query });
      const payload = { count: page.items.length, ...page };
      assert.equal(result.isError, false);
      assert.deepEqual(result.structuredContent, payload);
      assert.deepEqual(result.content, [{ type: 'text', text: format ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) }]);
      assert.deepEqual(JSON.parse(result.content[0].text), payload);
    });
  }
}

for (const name of ['list_contacts', 'list_history']) {
  test(`${name} JSON binding error stays an error without prose fallback or retry`, async () => {
    const result = await callReadTool(new OursError('NOT_BOUND', 'No identity bound to this session.'), {
      name, args: { format: 'json' }, expectedQuery: {},
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{ type: 'text', text: 'No identity bound to this session.' }]);
  });
  test(`${name} rejects malformed format before any SDK operation`, async () => {
    const result = await callReadTool(null, { name, args: { format: 'text' }, expectedCalls: 0 });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
  });
}
