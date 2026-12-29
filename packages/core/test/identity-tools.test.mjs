// Identity tools against the principal-identity SDK contract: every identity the
// connector creates has type "agent"; `principal` is optional and only forwarded
// when given; identities render with their address, type and principal.
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOursMcpServer } from '@ours.network/mcp/server';

const P = 'A'.repeat(64);
const Q = 'B'.repeat(64);
const idOf = (name) => createHash('sha256').update(name).digest('hex').slice(0, 32);

function store(initial = []) {
  const names = new Set(initial);
  return {
    names,
    list: async () => [...names],
    has: async (n) => names.has(n),
    add: async (n) => { names.add(n); },
    remove: async (n) => { names.delete(n); },
  };
}

async function connect(sdk, identities = store()) {
  // runTool learns the bound name once through currentIdentity after a success.
  const server = createOursMcpServer({ currentIdentity: async () => ({ id: idOf('x'), name: 'x' }), ...sdk }, 'test', identities);
  const client = new Client({ name: 'identity-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  return { client, identities, close: async () => { await client.close(); await server.close(); } };
}

const info = (name, principal = 'default', principalCid = P) => ({ id: idOf(name), name, type: 'agent', principal, principalName: 'u@h', principalCid, address: `${idOf(name)}@${principalCid}` });

test('create_identity passes type agent and no principal by default', async () => {
  const calls = [];
  const c = await connect({ createIdentity: async (args) => { calls.push(args); return { info: info(args.name) }; } });
  try {
    const r = await c.client.callTool({ name: 'create_identity', arguments: { name: 'alice' } });
    assert.equal(r.isError, false);
    assert.deepEqual(calls, [{ name: 'alice', type: 'agent', bio: '' }]);
    assert.match(r.content[0].text, new RegExp(`^Created identity "alice" \\(${idOf('alice')}@${P}, type agent\\) in principal "default" and bound it`));
    assert.ok(c.identities.names.has(idOf('alice')));
  } finally { await c.close(); }
});

test('create_identity forwards an explicit principal', async () => {
  const calls = [];
  const c = await connect({ createIdentity: async (args) => { calls.push(args); return { info: info(args.name, 'secure', Q) }; } });
  try {
    const r = await c.client.callTool({ name: 'create_identity', arguments: { name: 'bob', principal: 'secure' } });
    assert.equal(r.isError, false);
    assert.deepEqual(calls, [{ name: 'bob', type: 'agent', bio: '', principal: 'secure' }]);
    assert.match(r.content[0].text, new RegExp(`${idOf('bob')}@${Q}, type agent\\) in principal "secure"`));
  } finally { await c.close(); }
});

test('create_temporary_identity passes type agent and the optional principal', async () => {
  const calls = [];
  const c = await connect({ createTemporaryIdentity: async (args) => { calls.push(args); return { info: info(args.name ?? 'tmp-1', args.principal ?? 'default') }; } });
  try {
    assert.equal((await c.client.callTool({ name: 'create_temporary_identity', arguments: { name: 't1' } })).isError, false);
    const r = await c.client.callTool({ name: 'create_temporary_identity', arguments: { principal: 'secure' } });
    assert.equal(r.isError, false);
    assert.deepEqual(calls, [
      { name: 't1', type: 'agent', bio: '' },
      { name: undefined, type: 'agent', bio: '', principal: 'secure' },
    ]);
    assert.match(r.content[0].text, new RegExp(`^Created TEMPORARY identity "tmp-1" \\(${idOf('tmp-1')}@${P}, type agent\\) in principal "secure"`));
  } finally { await c.close(); }
});

test('identity tool schemas: no local-book arguments, optional principal', async () => {
  const c = await connect({});
  try {
    const tools = Object.fromEntries((await c.client.listTools()).tools.map((t) => [t.name, t]));
    for (const name of ['create_identity', 'create_temporary_identity']) {
      const props = Object.keys(tools[name].inputSchema.properties).sort();
      assert.deepEqual(props, name === 'create_identity' ? ['bio', 'name', 'principal'] : ['bio', 'name', 'principal']);
      assert.ok(!(tools[name].inputSchema.required ?? []).includes('principal'));
      assert.doesNotMatch(tools[name].description, /root|role|delegat|contact book/i);
    }
    assert.deepEqual(Object.keys(tools.define_local_identity_file.inputSchema.properties).sort(), ['force', 'name', 'overwrite', 'path']);
  } finally { await c.close(); }
});

test('list_identities discovers daemon identities outside this client bookkeeping list', async () => {
  const c = await connect({
    listIdentities: async () => [
      { ...info('alice'), exposed: false, temporary: false, session: 'mine' },
      { ...info('svc', 'secure', Q), type: 'application', exposed: true, temporary: false, session: null },
      { ...info('hidden'), exposed: false, temporary: false, session: null },
    ],
  }, store([idOf('alice'), idOf('svc')]));
  try {
    const r = await c.client.callTool({ name: 'list_identities', arguments: {} });
    assert.equal(r.content[0].text,
      `Identities (3):\n• alice — ${idOf('alice')}@${P} (agent, principal "default", u@h)  ← this session\n` +
      `• svc — ${idOf('svc')}@${Q} (application, principal "secure", u@h)\n` +
      `• hidden — ${idOf('hidden')}@${P} (agent, principal "default", u@h)`);
  } finally { await c.close(); }
});

test('current_identity reports address, type and principal', async () => {
  const c = await connect({
    currentIdentity: async () => ({ ...info('alice'), temporary: false, bio: '', persona: '' }),
  });
  try {
    const r = await c.client.callTool({ name: 'current_identity', arguments: {} });
    assert.equal(r.isError, false);
    assert.equal(r.content[0].text, `Bound to "alice" (${idOf('alice')}@${P}, type agent, principal "default", u@h).`);
  } finally { await c.close(); }
});
