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

const contact = (name, id, cid, over = {}) => ({ name, introducedAs: name, principalName: 'u@h', principalCid: cid, agentId: id, address: `${id}@${cid}`, type: 'agent', bio: '', ...over });
const ONE = '1'.repeat(32), BOT = '2'.repeat(32);

test('default bound contacts render label, address and type without structured content', async () => {
  const result = await callReadTool({
    contacts: [
      contact('Peer "One"', ONE, 'A'.repeat(64)),
      contact('Bot', BOT, 'A'.repeat(64), { type: 'application' }),
    ],
    origins: {},
  });
  assert.equal(result.isError, false);
  assert.equal(Object.hasOwn(result, 'structuredContent'), false);
  assert.deepEqual(result, { isError: false, content: [{ type: 'text', text:
    `Contacts (2):\n• Peer "One" @ u@h — ${ONE}@${'A'.repeat(64)} (agent)\n• Bot @ u@h — ${BOT}@${'A'.repeat(64)} (application)`,
  }] });
});

test('default empty contacts preserve existing text without structured content', async () => {
  const result = await callReadTool({ contacts: [], origins: {} });
  assert.equal(result.isError, false);
  assert.equal(Object.hasOwn(result, 'structuredContent'), false);
  assert.deepEqual(result, { isError: false, content: [{ type: 'text', text: 'No contacts yet.' }] });
});

test('binding errors preserve text and isError without contacts or hidden retry', async () => {
  const result = await callReadTool(new OursError('NOT_BOUND', 'No identity bound to this session.'));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: 'No identity bound to this session.' }]);
});

const C = 'C'.repeat(64);
for (const [contacts, expected] of [
  [[], []],
  [[contact('Peer "One"\n二', ONE, C, { type: 'human', bio: 'Says hi', introducedAs: 'One' })],
   [{ name: 'Peer "One"\n二', introduced_as: 'One', principal_name: 'u@h', address: `${ONE}@${C}`, agent_id: ONE, principal_cid: C, type: 'human', bio: 'Says hi' }]],
]) {
  test(`explicit JSON contacts carry every contact field (${contacts.length} contacts)`, async () => {
    const result = await callReadTool({ contacts, origins: {} }, { args: { format: 'json' } });
    const payload = { contacts: expected };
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

test('add_contact reports the names of an invite only after the inviter confirmed it', async () => {
  const added = { contactName: 'Helper', agentName: 'Trent', principalName: 'u@h', address: `${ONE}@${'A'.repeat(64)}` };
  const outcomes = [
    [{ existing: true, confirmed: false }, /not confirmed yet/, /Trent|Helper/],
    [{ existing: false, confirmed: false }, /not confirmed yet/, /Trent|Helper/],
    [{ existing: true, confirmed: true }, /Already a contact: "Helper".*introduces itself as "Trent"/, /not confirmed/],
    [{ existing: false, confirmed: true }, /Added contact "Helper"/, /not confirmed/],
  ];
  for (const [state, says, never] of outcomes) {
    const waits = [];
    const server = createManagedOursMcpServer({ addContact: async (args) => { waits.push(args.wait_ms); return { ...added, ...state }; } }, 'test', {}, {
      admit: async () => () => {}, fileContext: { read: async () => {}, write: async () => {}, canRead: async () => {} },
    });
    const client = new Client({ name: 'add-contact-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    try {
      const result = await client.callTool({ name: 'add_contact', arguments: { invite: 'x' } });
      assert.match(result.content[0].text, says);
      assert.doesNotMatch(result.content[0].text, never);
      assert.equal(result.structuredContent.confirmed, state.confirmed);
      assert.ok(waits[0] > 0 && waits[0] <= 30000);
    } finally { await client.close(); await server.close(); }
  }
});
