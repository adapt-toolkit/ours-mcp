import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const daemonCli = process.env.OURS_TEST_DAEMON_CLI ?? fileURLToPath(new URL('../../../node_modules/.bin/ours-daemon', import.meta.url));
const cli = process.env.OURS_TEST_MCP_CLI ?? fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
}

async function connectProxy(env, name) {
  const child = spawn('node', [cli, 'proxy'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  child.stderr.on('data', (value) => { stderr += value; });
  child.stdout.on('data', (value) => {
    buffer += value;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const frame = JSON.parse(line);
        if (frame.id !== undefined && pending.has(frame.id)) {
          pending.get(frame.id)(frame);
          pending.delete(frame.id);
        }
      } catch { /* log line */ }
    }
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const initialized = await request('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name, version: '1' },
  });
  assert.ok(initialized.result, stderr);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return {
    child,
    listTools: () => request('tools/list', {}),
    call: (toolName, args = {}, sessionId) => request('tools/call', {
      name: toolName,
      arguments: args,
      ...(sessionId === undefined ? {} : { _meta: { threadId: sessionId } }),
    }),
  };
}

async function stopProxy(proxy) {
  if (!proxy || proxy.child.exitCode !== null) return;
  try { proxy.child.stdin.end(); } catch { /* already closed */ }
  await Promise.race([once(proxy.child, 'exit'), pause(5000)]).catch(() => {});
  if (proxy.child.exitCode === null) {
    proxy.child.kill('SIGKILL');
    assert.fail('gateway-attached proxy must exit on stdin EOF');
  }
  assert.equal(proxy.child.exitCode, 0);
}

async function sessionEnd(env, sessionId) {
  const child = spawn('node', [cli, 'session-end'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (value) => { stderr += value; });
  child.stdin.end(`${JSON.stringify({ session_id: sessionId })}\n`);
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, stderr || `signal=${signal}`);
}

function records(hostState, expectedInstanceId) {
  const directory = join(hostState, 'sessions', expectedInstanceId);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    return { path, value: JSON.parse(readFileSync(path, 'utf8')) };
  });
}

function ownerFor(hostState, expectedInstanceId, ownerInstanceId) {
  return records(hostState, expectedInstanceId).find((row) => row.value.ownerInstanceId === ownerInstanceId);
}

const root = mkdtempSync(join(tmpdir(), 'ours-native-profile-'));
const daemonState = join(root, 'daemon');
// Per-identity state directory: STATE_DIR/identities/<agent ID>. The agent ID of a name is
// remembered from the daemon's table, so a deleted identity's directory can still be checked.
const agentIds = new Map();
const identityState = (name) => {
  for (const row of JSON.parse(readFileSync(join(daemonState, 'identities.json'), 'utf8')).identities) agentIds.set(row.name, row.id);
  assert.ok(agentIds.has(name), `the daemon has or had ${name}`);
  return join(daemonState, 'identities', agentIds.get(name));
};
const hostState = join(root, 'host');
const deliveryState = join(root, 'delivery');
for (const directory of [daemonState, hostState, deliveryState]) mkdirSync(directory, { mode: 0o700 });
const port = await freePort();
const endpoint = `http://127.0.0.1:${port}`;
const expectedInstanceId = randomUUID();
const daemonConfig = join(daemonState, 'daemon-config.json');
const credentialPath = join(hostState, 'daemon-token');
const deliveryPath = join(deliveryState, 'daemon-token');
const profilePath = join(hostState, 'profile.json');
writeFileSync(daemonConfig, JSON.stringify({
  stateDir: daemonState, port, apiVisibility: 'owner', apiTokenDeliveryFiles: [deliveryPath],
}), { mode: 0o600 });
const daemonEnv = {
  ...process.env,
  OURS_CONFIG: daemonConfig,
  OURS_STATE_DIR: daemonState,
  OURS_PORT: String(port),
  OURS_DAEMON_ID: expectedInstanceId,
  OURS_API_VISIBILITY: 'owner',
  OURS_BROKER_URL: 'wss://invalid.local/none',
};
for (const key of ['OURS_API_TOKEN', 'OURS_TLS_CERT', 'OURS_TLS_KEY', 'OURS_LISTEN_HOST']) delete daemonEnv[key];
const daemon = spawn('node', [daemonCli, 'serve', '--managed'], {
  env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'],
});
let daemonOutput = '';
for (const stream of [daemon.stdout, daemon.stderr]) {
  stream.on('data', (value) => { daemonOutput = (daemonOutput + value).slice(-12000); });
}

let proxy;
let gateway;
try {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    assert.equal(daemon.exitCode, null, daemonOutput);
    try {
      const response = await fetch(`${endpoint}/selection`, { signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.json()).instanceId === expectedInstanceId) break;
    } catch { /* booting */ }
    await pause(100);
  }
  assert.equal((await fetch(`${endpoint}/selection`)).status, 200, daemonOutput);
  assert.equal((await fetch(`${endpoint}/mcp`, { method: 'POST' })).status, 404, 'production daemon has no remote MCP route');
  copyFileSync(join(daemonState, 'daemon-token'), credentialPath);
  copyFileSync(join(daemonState, 'daemon-token'), deliveryPath);
  const gatewayPort = await freePort();
  gateway = spawn(process.execPath, [fileURLToPath(new URL('../test-support/prefixed-daemon.mjs', import.meta.url)), String(gatewayPort), endpoint], { stdio: ['ignore', 'pipe', 'inherit'] });
  await Promise.race([
    once(gateway.stdout, 'data'),
    once(gateway, 'exit').then(() => { throw new Error('gateway exited before readiness'); }),
  ]);
  writeFileSync(profilePath, JSON.stringify({ serverUrl: `http://127.0.0.1:${gatewayPort}/base`, endpoint: `http://127.0.0.1:${gatewayPort}/base/daemon`, expectedInstanceId, credentialPath }), { mode: 0o600 });
  const proxyEnv = {
    ...process.env,
    OURS_CONFIG: profilePath,
    OURS_MCP_CONFIG: join(hostState, 'mcp-identities.json'),
  };
  for (const key of Object.keys(proxyEnv)) {
    if (key.startsWith('OURS_') && !['OURS_CONFIG', 'OURS_MCP_CONFIG', 'OURS_TEST_DAEMON_CLI'].includes(key)) delete proxyEnv[key];
  }
  delete proxyEnv.CLAUDE_CODE_SESSION_ID;

  const sessionA = randomUUID();
  const sessionB = randomUUID();
  proxy = await connectProxy(proxyEnv, 'native-profile-first');
  const tools = await proxy.listTools();
  assert.ok(tools.result?.tools?.some((tool) => tool.name === 'list_identities'));
  assert.equal(records(hostState, expectedInstanceId).length, 0, 'initialize and discovery allocate no owner');
  const missing = await proxy.call('list_identities');
  assert.equal(missing.result?.isError, true, JSON.stringify(missing));
  assert.match(JSON.stringify(missing), /Native session metadata is missing or invalid/);

  const permanentA = await proxy.call('create_identity', {
    name: 'NativePermanent', bio: '',
  }, sessionA);
  assert.equal(permanentA.result?.isError, false, JSON.stringify(permanentA));
  const activeA = records(hostState, expectedInstanceId).find((row) => row.value.state === 'active');
  assert.ok(activeA);
  assert.equal(statSync(activeA.path).mode & 0o077, 0, 'native record is private');
  const ownerA = activeA.value.ownerInstanceId;
  const noProof = await connectProxy({ ...proxyEnv, CLAUDE_CODE_SESSION_ID: sessionA }, 'unproven-claude');
  try {
    const refused = await noProof.call('current_identity');
    assert.match(JSON.stringify(refused), /Claude activation could not be verified/);
  } finally { await stopProxy(noProof); }
  const unprovenEnd = spawnSync(process.execPath, [cli, 'session-end'], {
    env: { ...proxyEnv, OURS_NATIVE_HARNESS: 'claude-code' },
    input: JSON.stringify({ session_id: sessionA }), encoding: 'utf8', timeout: 5000,
  });
  assert.notEqual(unprovenEnd.status, 0, 'an unproven Claude end cannot retire a legacy owner');
  assert.match(unprovenEnd.stderr, /Claude activation could not be verified/);
  assert.equal(ownerFor(hostState, expectedInstanceId, ownerA).value.state, 'active');

  const unboundB = await proxy.call('current_identity', {}, sessionB);
  assert.equal(unboundB.result?.isError, false, JSON.stringify(unboundB));
  assert.match(JSON.stringify(unboundB), /No identity bound/);
  const permanentB = await proxy.call('create_identity', {
    name: 'NativeSibling', bio: '',
  }, sessionB);
  assert.equal(permanentB.result?.isError, false, JSON.stringify(permanentB));
  const currentA = await proxy.call('current_identity', {}, sessionA);
  assert.match(JSON.stringify(currentA), /NativePermanent/, 'selector A binding survives selector B calls');

  const switchedTemp = await proxy.call('create_temporary_identity', {
    name: 'SwitchedTemporary', bio: '',
  }, sessionA);
  assert.equal(switchedTemp.result?.isError, false, JSON.stringify(switchedTemp));

  const temporaryA = await proxy.call('create_temporary_identity', {
    name: 'NativeTemporary', bio: '',
  }, sessionA);
  assert.equal(temporaryA.result?.isError, false, JSON.stringify(temporaryA));
  assert.ok(existsSync(identityState('NativeTemporary')));
  const ownerB = records(hostState, expectedInstanceId)
    .find((row) => row.value.state === 'active' && row.value.ownerInstanceId !== ownerA)?.value.ownerInstanceId;
  assert.ok(ownerB && ownerB !== ownerA, 'different selectors use different owner UUIDs');

  await stopProxy(proxy);
  proxy = await connectProxy(proxyEnv, 'native-profile-recycled');
  const recoveredA = await proxy.call('current_identity', {}, sessionA);
  const recoveredB = await proxy.call('current_identity', {}, sessionB);
  assert.match(JSON.stringify(recoveredA), /NativeTemporary/, 'MCP recycle recovers selector A owner and binding');
  assert.match(JSON.stringify(recoveredB), /NativeSibling/, 'MCP recycle recovers selector B independently');
  assert.ok(ownerFor(hostState, expectedInstanceId, ownerA));
  assert.ok(ownerFor(hostState, expectedInstanceId, ownerB));

  const savedProfile = readFileSync(profilePath);
  const beforeInvalid = readFileSync(ownerFor(hostState, expectedInstanceId, ownerA).path, 'utf8');
  try {
    for (const invalid of [null, '{}']) {
      if (invalid === null) rmSync(profilePath); else writeFileSync(profilePath, invalid, {mode:0o600});
      const result = spawnSync(process.execPath, [cli, 'session-end'], {
        env: proxyEnv, input: JSON.stringify({session_id:sessionA}), encoding:'utf8', timeout:5000,
      });
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0, 'missing/invalid profile must refuse terminal cleanup');
      assert.equal(readFileSync(ownerFor(hostState, expectedInstanceId, ownerA).path, 'utf8'), beforeInvalid, 'failed profile resolution retains owner state');
      assert.ok(existsSync(identityState('NativeTemporary')), 'invalid profile cannot delete server identity state');
    }
  } finally { writeFileSync(profilePath, savedProfile, {mode:0o600}); }
  await sessionEnd(proxyEnv, sessionA);
  assert.ok(!existsSync(identityState('NativeTemporary')), 'exact SessionEnd removes owned temporary state');
  assert.ok(!existsSync(identityState('SwitchedTemporary')), 'SessionEnd also removes switched-away temporary identities');
  assert.ok(existsSync(identityState('NativePermanent')), 'SessionEnd preserves permanent state');
  assert.ok(existsSync(identityState('NativeSibling')), 'SessionEnd preserves sibling state');
  assert.equal(ownerFor(hostState, expectedInstanceId, ownerA).value.state, 'ended');
  await sessionEnd(proxyEnv, sessionA);
  assert.equal(ownerFor(hostState, expectedInstanceId, ownerA).value.state, 'ended', 'duplicate SessionEnd is idempotent');

  for (const [seed, expected] of [['NativePermanent', 'NativePermanent'], ['Nobody', 'No identity bound'], ['NativeSibling', 'No identity bound']]) {
    const seedSession = randomUUID();
    const seedProxy = await connectProxy({ ...proxyEnv, OURS_BIND_IDENTITY: seed }, 'gateway-seed');
    try {
      const result = await seedProxy.call('current_identity', {}, seedSession);
      assert.equal(result.result?.isError, false, JSON.stringify(result));
      assert.match(JSON.stringify(result), new RegExp(expected), 'seed binds available identity and never evicts another owner');
      const sibling = await proxy.call('current_identity', {}, sessionB);
      assert.match(JSON.stringify(sibling), /NativeSibling/, 'seed refusal preserves the live owner');
      await sessionEnd(proxyEnv, seedSession);
    } finally { await stopProxy(seedProxy); }
  }

  const resumedA = await proxy.call('current_identity', {}, sessionA);
  assert.equal(resumedA.result?.isError, false, JSON.stringify(resumedA));
  assert.match(JSON.stringify(resumedA), /No identity bound/);
  const freshA = JSON.parse(readFileSync(activeA.path, 'utf8'));
  assert.equal(freshA.state, 'active');
  assert.notEqual(freshA.ownerInstanceId, ownerA, 'same-process resume allocates a fresh owner after acknowledged end');
  const stillB = await proxy.call('current_identity', {}, sessionB);
  assert.match(JSON.stringify(stillB), /NativeSibling/, 'ending and resuming selector A does not disturb selector B');

  const pendingSession = randomUUID();
  const chosePending = await proxy.call('choose_identity', { name: 'NativePermanent', force: false }, pendingSession);
  assert.equal(chosePending.result?.isError, false, JSON.stringify(chosePending));
  const pendingTemp = await proxy.call('create_temporary_identity', {
    name: 'PendingTemporary', bio: '',
  }, pendingSession);
  assert.equal(pendingTemp.result?.isError, false, JSON.stringify(pendingTemp));
  assert.ok(existsSync(identityState('PendingTemporary')));
  const pendingRecord = records(hostState, expectedInstanceId)
    .find((row) => row.value.state === 'active' && ![freshA.ownerInstanceId, ownerB].includes(row.value.ownerInstanceId));
  assert.ok(pendingRecord);
  const pendingOwner = pendingRecord.value.ownerInstanceId;
  writeFileSync(pendingRecord.path, `${JSON.stringify({ ...pendingRecord.value, state: 'pending' }, null, 2)}\n`, { mode: 0o600 });
  const recoveredPending = await proxy.call('current_identity', {}, pendingSession);
  assert.match(JSON.stringify(recoveredPending), /No identity bound/);
  assert.ok(!existsSync(identityState('PendingTemporary')), 'pending terminal intent is recovered before successor allocation');
  const pendingFresh = JSON.parse(readFileSync(pendingRecord.path, 'utf8'));
  assert.equal(pendingFresh.state, 'active');
  assert.notEqual(pendingFresh.ownerInstanceId, pendingOwner, 'pending recovery keeps the captured owner immutable');

  const claudeSession = randomUUID();
  const claudeEnv = { ...proxyEnv, CLAUDE_CODE_SESSION_ID: claudeSession, CLAUDE_CONFIG_DIR: join(root, 'claude'),
    OURS_NATIVE_ACTIVATION: randomUUID() };
  const claude = await connectProxy(claudeEnv, 'native-profile-claude-fallback');
  let retainedAddress;
  try {
    const fallback = await claude.call('list_identities');
    assert.equal(fallback.result?.isError, false, JSON.stringify(fallback));
    const identity = await claude.call('current_identity');
    retainedAddress = identity.result?.content?.[0]?.text;
    assert.match(retainedAddress, /Bound to "session-[a-f0-9]+"/);
    assert.doesNotMatch(retainedAddress, /TEMPORARY/);
    const overlapping = await connectProxy({ ...claudeEnv, OURS_NATIVE_ACTIVATION: randomUUID() }, 'overlapping-claude');
    try {
      const refused = await overlapping.call('current_identity');
      assert.match(JSON.stringify(refused), /Another native activation owns this session/);
    } finally { await stopProxy(overlapping); }
    await sessionEnd(claudeEnv, claudeSession);
    const closed = await claude.call('current_identity');
    assert.match(JSON.stringify(closed), /Native activation has ended/, 'a delayed tool call cannot resurrect an ended activation');
  } finally {
    await stopProxy(claude);
  }
  await sessionEnd(claudeEnv, claudeSession);
  const resumedEnv = { ...claudeEnv, OURS_NATIVE_ACTIVATION: randomUUID() };
  const resumedClaude = await connectProxy(resumedEnv, 'resumed-claude');
  try {
    const resumed = await resumedClaude.call('current_identity');
    assert.equal(resumed.result?.content?.[0]?.text, retainedAddress, 'resume rebinds the exact kept identity');
    await sessionEnd(claudeEnv, claudeSession);
    assert.equal((await resumedClaude.call('current_identity')).result?.content?.[0]?.text, retainedAddress,
      'delayed old SessionEnd cannot release the resumed owner');
  } finally { await stopProxy(resumedClaude); }
  await sessionEnd(resumedEnv, claudeSession);

  const containerState = join(root, 'container');
  mkdirSync(join(containerState, '.mcp'), { recursive: true, mode: 0o700 });
  copyFileSync(profilePath, join(containerState, '.mcp/profile.json'));
  copyFileSync(proxyEnv.OURS_MCP_CONFIG, join(containerState, '.mcp/config.json'));
  const containerEntry = fileURLToPath(new URL('../dist/container.js', import.meta.url));
  for (const command of ['version', 'application-identities', 'hook-state', 'watch']) {
    const result = spawnSync(process.execPath, [containerEntry, expectedInstanceId, command], {
      env: { ...proxyEnv, OURS_CONFIG: join(containerState, '.mcp/profile.json'), OURS_MCP_CONFIG: join(containerState, '.mcp/config.json') },
      input: '', encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    if (command === 'application-identities') assert(JSON.parse(result.stdout).includes(agentIds.get('NativePermanent')));
    if (command === 'hook-state') assert(JSON.parse(result.stdout).identities.includes('NativePermanent'));
  }
  console.log('container entrypoint: CLI delegation, application visibility, hook state and watch EOF passed');
  console.log('native-profile-session: lazy allocation, sibling isolation, recycle, exact end, pending recovery, and resume passed');
} finally {
  await stopProxy(proxy);
  if (gateway?.exitCode === null) gateway.kill('SIGTERM');
  if (daemon.exitCode === null) daemon.kill('SIGTERM');
  await Promise.race([once(daemon, 'exit'), pause(7000)]).catch(() => {});
  if (daemon.exitCode === null) daemon.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
}
