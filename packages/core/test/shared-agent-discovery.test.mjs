// Regression: per-client bookkeeping must not partition agents sharing a daemon.
// Exercise the real daemon, real SDK clients and both managed/standalone MCP entrypoints.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ApplicationIdentityStore } from '../dist/application-identities.js';
import { createOursMcpServer, createManagedOursMcpServer } from '@ours.network/mcp/server';

const root = mkdtempSync(join(tmpdir(), 'ours-shared-agents-'));
const probe = createServer();
probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const config = join(root, 'daemon.json');
const instanceId = randomUUID();
writeFileSync(config, JSON.stringify({ stateDir: join(root, 'state'), port, apiVisibility: 'owner' }));
const environment = { ...process.env, HOME: root, OURS_CONFIG: config,
  OURS_STATE_DIR: join(root, 'state'), OURS_BROKER_URL: 'ws://127.0.0.1:1',
  OURS_PORT: String(port), OURS_API_VISIBILITY: 'owner', OURS_DAEMON_ID: instanceId };
for (const key of ['OURS_API_TOKEN', 'OURS_TLS_CERT', 'OURS_TLS_KEY', 'OURS_LISTEN_HOST']) delete environment[key];
const daemonCli = process.env.OURS_TEST_DAEMON_CLI ?? fileURLToPath(new URL('../../../node_modules/.bin/ours-daemon', import.meta.url));
// Keep the runtime in its own CLI process, as the deployed daemon runs. The
// protocol runtime has process-scoped broker resources beyond an embedded close.
const daemon = spawn(process.execPath, [daemonCli, 'serve', '--managed'], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
let daemonOutput = '';
for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { daemonOutput = (daemonOutput + chunk).slice(-6000); });
const { OursClient } = await import('@ours.network/sdk');
const sdks = [], connections = [];
const names = ['FleetCoordinator', 'terminal-one', 'terminal-two'];
const managedStore = new ApplicationIdentityStore({ instanceId }, { path: join(root, 'coordinator', 'application.json') });
const terminalStore = new ApplicationIdentityStore({ instanceId }, { path: join(root, 'terminals', 'config.json') });

async function connect(sdk, store, managed) {
  const options = { admit: async () => () => {}, fileContext: {
    read: async () => { throw Error('unexpected file read'); },
    write: async () => { throw Error('unexpected file write'); },
    canRead: async () => false,
  } };
  const server = managed ? createManagedOursMcpServer(sdk, 'test', store, options)
    : createOursMcpServer(sdk, 'test', store);
  const client = new Client({ name: 'shared-agent-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  const result = { client, server };
  connections.push(result);
  return client;
}
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });

try {
  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    assert.equal(daemon.exitCode, null, daemonOutput);
    assert.equal(daemon.signalCode, null, daemonOutput);
    try { ready = (await fetch(`http://127.0.0.1:${port}/selection`, { signal: AbortSignal.timeout(200) })).ok; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, daemonOutput);
  for (const name of names) {
    const sdk = new OursClient({ url: `http://127.0.0.1:${port}`, leaseToken: randomUUID(), clientPid: process.pid,
      credentialPath: join(root, 'state', 'daemon-token') });
    sdks.push(sdk);
    if (name === names[0]) await sdk.createIdentity({ name, type: 'agent' });
    else await sdk.createTemporaryIdentity({ name, type: 'agent' });
  }
  const identities = await Promise.all(sdks.map(sdk => sdk.currentIdentity()));
  await managedStore.add(identities[0].id);
  await terminalStore.add(identities[1].id);
  await terminalStore.add(identities[2].id);
  assert.equal(new Set(identities.map(row => row.principalCid)).size, 1);
  assert.ok(identities.every(row => row.principal === 'default' && row.type === 'agent'));
  assert.deepEqual((await sdks[0].listPrincipals()).map(row => row.handle), ['default']);
  const clients = await Promise.all(sdks.map((sdk, index) => connect(sdk, index === 0 ? managedStore : terminalStore, index === 0)));
  for (let i = 0; i < clients.length; i++) {
    const inventory = await call(clients[i], 'list_identities');
    assert.equal(inventory.isError, false);
    for (const identity of identities) assert.ok(inventory.content[0].text.includes(identity.address), `${names[i]} must discover ${identity.name}`);
    assert.ok(inventory.content[0].text.includes(`${identities[i].address} (agent, principal "default", ${identities[i].principalName})`));
    assert.match(inventory.content[0].text, /this session/);
    assert.deepEqual((await sdks[i].listContacts()).contacts, []);
  }
  for (const [from, to] of [[0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1]]) {
    const text = `${names[from]} to ${names[to]}`;
    const sent = await call(clients[from], 'send_message', { contact: names[to], text });
    assert.equal(sent.isError, false, JSON.stringify(sent));
    const received = await call(clients[to], 'get_messages');
    assert.equal(received.isError, false);
    assert.ok(JSON.stringify(received).includes(text));
  }
  for (let i = 0; i < sdks.length; i++) {
    assert.equal((await sdks[i].currentIdentity()).address, identities[i].address, 'discovery and messaging must preserve binding');
    assert.deepEqual((await sdks[i].listContacts()).contacts, [], 'same-Principal mail must not manufacture contacts');
  }
  const forbidden = await call(clients[0], 'choose_identity', { name: names[1] });
  assert.equal(forbidden.isError, true, 'managed discovery does not grant another identity binding');
  const emptyStore = new ApplicationIdentityStore({ instanceId }, { path: join(root, 'empty.json') });
  const freshClient = await connect(sdks[1], emptyStore, false);
  const freshInventory = await call(freshClient, 'list_identities');
  for (const identity of identities) assert.ok(freshInventory.content[0].text.includes(identity.address), 'empty client bookkeeping must not hide existing peers');
  console.log('PASS shared agent discovery: one default Principal, managed + two terminal agents, symmetric discovery and six direct deliveries, unchanged bindings/contacts');
} finally {
  for (const { client, server } of connections) { await client.close(); await server.close(); }
  for (const sdk of sdks) await sdk.close();
  if (daemon.exitCode === null && daemon.signalCode === null) {
    let timer;
    const stopped = once(daemon, 'exit');
    daemon.kill('SIGTERM');
    try { await Promise.race([stopped, new Promise(resolve => { timer = setTimeout(resolve, 7000); })]); }
    finally { clearTimeout(timer); }
    if (daemon.exitCode === null && daemon.signalCode === null) { daemon.kill('SIGKILL'); await stopped; }
  }
  rmSync(root, { recursive: true, force: true });
}
