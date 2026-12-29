// After a session switches from one agent to another, nothing may act or be
// announced as the first one: not a retried call, not a late read, not a watch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OursError } from '@ours.network/sdk';
// From source: the built server and connector are separate bundles with separate state.
import { createOursMcpServer } from '../src/mcp/server.ts';
import { ArrivalWatcher } from '../src/connector.ts';

const CID = 'A'.repeat(64);
const ID = { Anna: 'a'.repeat(32), Boris: 'b'.repeat(32) };
const nameOf = (id) => Object.keys(ID).find((name) => ID[name] === id);
const notBound = () => { throw new OursError('NOT_BOUND', 'No identity bound to this session.'); };

/** A daemon stand-in with one session: `bound` is what it would act as. */
function daemon(over = {}) {
  const d = {
    bound: null, sent: [], chosen: [],
    sdk: {
      chooseIdentity: async ({ name, id }) => {
        const agentId = id ?? ID[name]; d.chosen.push(id ? `id:${nameOf(id)}` : name); d.bound = agentId;
        return { id: agentId, name: nameOf(agentId), address: `${agentId}@${CID}` };
      },
      currentIdentity: async () => d.bound ? { id: d.bound, name: nameOf(d.bound), address: `${d.bound}@${CID}`, type: 'agent', principal: 'default', principalName: 'u@h' } : notBound(),
      sendMessage: async () => { if (!d.bound) notBound(); d.sent.push(nameOf(d.bound)); return { kind: 'e2e', wireId: 'W' }; },
      removeIdentity: async ({ name }) => { if (d.bound === ID[name]) d.bound = null; return { id: ID[name], name, kind: 'persistent' }; },
      ...over,
    },
  };
  return d;
}
async function session(d, work) {
  const server = createOursMcpServer(d.sdk, 'test', { list: async () => [], has: async () => false, add: async () => {}, remove: async () => {} });
  const client = new Client({ name: 'binding-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  try { await work({ call, server, send: () => call('send_message', { contact: 'Peer', text: 'hi' }) }); }
  finally { await client.close(); await server.close(); }
}

test('after a switch, a lost binding is restored as the second agent only', async () => {
  const d = daemon();
  await session(d, async ({ call, send }) => {
    await call('choose_identity', { name: 'Anna' }); await send();
    await call('choose_identity', { name: 'Boris' });
    d.bound = null; // the daemon restarted
    await send();
    assert.deepEqual(d.sent, ['Anna', 'Boris']);
    assert.deepEqual(d.chosen, ['Anna', 'Boris', 'id:Boris']);
  });
});

test('a slow read of the first agent does not replace the second', async () => {
  let answer; const slow = new Promise((resolve) => { answer = resolve; });
  const d = daemon({ currentIdentity: () => slow });
  await session(d, async ({ call, send }) => {
    d.bound = ID.Anna; await send(); // starts the read
    await call('choose_identity', { name: 'Boris' });
    answer({ id: ID.Anna, name: 'Anna' }); await delay(5);
    d.bound = null; await send();
    assert.deepEqual(d.sent, ['Anna', 'Boris']);
  });
});

test('a call that failed as one agent is not repeated as another', async () => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const d = daemon(); const plain = d.sdk.sendMessage;
  d.sdk.sendMessage = async (args) => { if (args.text !== 'hi' || d.sent.length || d.held) return plain(args); d.held = true; await gate; return notBound(); };
  await session(d, async ({ call, send }) => {
    await call('choose_identity', { name: 'Anna' });
    const pending = send(); await delay(5);
    await call('choose_identity', { name: 'Boris' }); release();
    assert.equal((await pending).isError, true);
    assert.deepEqual(d.sent, []);
  });
});

test('a late automatic recovery does not undo a switch', async () => {
  let release, reached; const gate = new Promise((resolve) => { release = resolve; }), hit = new Promise((resolve) => { reached = resolve; });
  const watched = [];
  const d = daemon({ async *watchNotifications(id, { signal }) {
    watched.push(nameOf(id));
    yield { event: 'message_received', from: `mail of ${nameOf(id)}` };
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  } });
  const choose = d.sdk.chooseIdentity;
  // The recovery request is held before the daemon sees it.
  d.sdk.chooseIdentity = async (args) => { if (args.id) { reached(); await gate; } return choose(args); };
  await session(d, async ({ call, send, server }) => {
    await call('choose_identity', { name: 'Anna' }); d.bound = null; // the daemon restarted
    const first = send(); await hit;
    const announced = [];
    server.server.sendLoggingMessage = async (message) => { announced.push(JSON.stringify(message)); };
    server.server.notification = async (message) => { announced.push(JSON.stringify(message)); };
    const second = call('choose_identity', { name: 'Boris' }); await delay(20);
    const watcher = new ArrivalWatcher(d.sdk, server); const running = watcher.run();
    assert.deepEqual(d.chosen, ['Anna'], 'the switch waits for the recovery');
    release();
    assert.equal((await first).isError, true, 'the first message is not sent as anyone');
    assert.notEqual((await second).isError, true);
    assert.deepEqual(d.chosen, ['Anna', 'id:Anna', 'Boris'], 'the daemon sees the switch last');
    await send();
    assert.equal(d.bound, ID.Boris); assert.deepEqual(d.sent, ['Boris']);
    for (let n = 0; n < 100 && !announced.length; n++) await delay(10);
    watcher.stop(); await running;
    assert.deepEqual(watched, ['Boris']);
    assert.ok(announced.length && announced.every((text) => text.includes('mail of Boris')), announced.join('\n'));
  });
});

test('a repeated message is finished as its own agent before a switch', async () => {
  let release, reached; const gate = new Promise((resolve) => { release = resolve; }), hit = new Promise((resolve) => { reached = resolve; });
  const d = daemon(); const plain = d.sdk.sendMessage;
  d.sdk.sendMessage = async (args) => { if (d.bound && !d.sent.length) { reached(); await gate; } return plain(args); };
  await session(d, async ({ call, send }) => {
    await call('choose_identity', { name: 'Anna' }); d.bound = null;
    const first = send(); await hit;
    const second = call('choose_identity', { name: 'Boris' }); await delay(20); release();
    await Promise.all([first, second]); await send();
    assert.deepEqual(d.sent, ['Anna', 'Boris']);
  });
});

test('of two switches at once the later one stays', async () => {
  const d = daemon(); const choose = d.sdk.chooseIdentity;
  d.sdk.chooseIdentity = async (args) => { if (args.name === 'Anna') await delay(20); return choose(args); };
  await session(d, async ({ call, send }) => {
    await Promise.all([call('choose_identity', { name: 'Anna' }), call('choose_identity', { name: 'Boris' })]);
    d.bound = null; await send();
    assert.deepEqual(d.sent, ['Boris']);
  });
});

test('a refused switch, or removing the agent, leaves nothing to restore', async () => {
  const d = daemon(); const choose = d.sdk.chooseIdentity;
  d.sdk.chooseIdentity = async (args) => { if (args.name === 'Boris') throw new OursError('BOUND_ELSEWHERE', 'in use'); return choose(args); };
  await session(d, async ({ call, send }) => {
    await call('choose_identity', { name: 'Anna' });
    assert.equal((await call('choose_identity', { name: 'Boris' })).isError, true);
    await delay(5); await send();
    assert.deepEqual(d.sent, ['Anna'], 'the first agent is still bound');
    await call('remove_identity', { name: 'Anna' });
    assert.equal((await send()).isError, true);
    assert.deepEqual(d.sent, ['Anna']);
  });
});

test('the arrival watch switches at once and never announces mail of the first agent', async () => {
  const feeds = new Map(); const announced = [];
  const d = daemon({
    async *watchNotifications(id, { signal }) {
      const queue = []; let wake; feeds.set(id, (from) => { queue.push({ event: 'message_received', from }); wake?.(); });
      signal.addEventListener('abort', () => wake?.(), { once: true });
      while (!signal.aborted) { if (queue.length) yield queue.shift(); else await new Promise((resolve) => { wake = resolve; }); }
      // Even a watch that still delivers something after being stopped must stay silent.
      yield { event: 'message_received', from: 'late mail' };
    },
  });
  await session(d, async ({ call, server }) => {
    server.server.sendLoggingMessage = async (message) => { announced.push(JSON.stringify(message)); };
    server.server.notification = async (message) => { announced.push(JSON.stringify(message)); };
    const watcher = new ArrivalWatcher(d.sdk, server); const running = watcher.run();
    const until = async (ready) => { for (let n = 0; n < 200 && !ready(); n++) await delay(10); assert.ok(ready()); };
    await call('choose_identity', { name: 'Anna' }); await until(() => feeds.has(ID.Anna));
    feeds.get(ID.Anna)('for Anna'); await until(() => announced.some((text) => text.includes('for Anna')));
    await call('choose_identity', { name: 'Boris' }); await until(() => feeds.has(ID.Boris));
    feeds.get(ID.Anna)('stale'); feeds.get(ID.Boris)('for Boris');
    await until(() => announced.some((text) => text.includes('for Boris')));
    assert.ok(!announced.some((text) => /stale|late mail/.test(text)), announced.join('\n'));
    watcher.stop(); await running;
  });
});

test('current_identity gives programs the address apart from the text', async () => {
  const d = daemon();
  await session(d, async ({ call }) => {
    await call('choose_identity', { name: 'Anna' });
    assert.deepEqual((await call('current_identity')).structuredContent, { name: 'Anna', address: `${ID.Anna}@${CID}`, type: 'agent', principalName: 'u@h' });
  });
});
