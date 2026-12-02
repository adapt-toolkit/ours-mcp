import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachOursClient } from '@ours.network/sdk';
import { nativeSessionRecordPath } from '../dist/host-client.js';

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
const faultPath=join(root,'gateway-faults.json');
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
  gateway = spawn(process.execPath, [fileURLToPath(new URL('../test-support/prefixed-daemon.mjs', import.meta.url)), String(gatewayPort), endpoint, faultPath], { stdio: ['ignore', 'pipe', 'inherit'] });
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
  delete proxyEnv.FLEET_OURS_MANAGED;

  const sessionA = randomUUID();
  const sessionB = randomUUID();
  proxy = await connectProxy(proxyEnv, 'native-profile-first');
  const tools = await proxy.listTools();
  assert.ok(tools.result?.tools?.some((tool) => tool.name === 'list_identities'));
  assert.equal(records(hostState, expectedInstanceId).length, 0, 'initialize and discovery allocate no owner');
  const missing = await proxy.call('list_identities');
  assert.equal(missing.result?.isError, true, JSON.stringify(missing));
  assert.match(JSON.stringify(missing), /Native session metadata is missing or invalid/);

  const permanentA = await proxy.call('create_root_identity', {
    name: 'NativePermanent', bio: '', expose_local: false, local_auto_accept: true,
  }, sessionA);
  assert.equal(permanentA.result?.isError, false, JSON.stringify(permanentA));
  const activeA = records(hostState, expectedInstanceId).find((row) => row.value.state === 'active');
  assert.ok(activeA);
  assert.equal(statSync(activeA.path).mode & 0o077, 0, 'native record is private');
  const ownerA = activeA.value.ownerInstanceId;

  const unboundB = await proxy.call('current_identity', {}, sessionB);
  assert.equal(unboundB.result?.isError, false, JSON.stringify(unboundB));
  assert.match(JSON.stringify(unboundB), /No identity bound/);
  const permanentB = await proxy.call('create_identity', {
    name: 'NativeSibling', bio: '', expose_local: false, local_auto_accept: true,
  }, sessionB);
  assert.equal(permanentB.result?.isError, false, JSON.stringify(permanentB));
  const currentA = await proxy.call('current_identity', {}, sessionA);
  assert.match(JSON.stringify(currentA), /NativePermanent/, 'selector A binding survives selector B calls');

  const switchedTemp = await proxy.call('create_temporary_identity', {
    name: 'SwitchedTemporary', bio: '', expose_local: false, local_auto_accept: true,
  }, sessionA);
  assert.equal(switchedTemp.result?.isError, false, JSON.stringify(switchedTemp));

  const temporaryA = await proxy.call('create_temporary_identity', {
    name: 'NativeTemporary', bio: '', expose_local: false, local_auto_accept: true,
  }, sessionA);
  assert.equal(temporaryA.result?.isError, false, JSON.stringify(temporaryA));
  assert.ok(existsSync(join(daemonState, 'NativeTemporary')));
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
      assert.ok(existsSync(join(daemonState, 'NativeTemporary')), 'invalid profile cannot delete server identity state');
    }
  } finally { writeFileSync(profilePath, savedProfile, {mode:0o600}); }
  await sessionEnd(proxyEnv, sessionA);
  assert.ok(!existsSync(join(daemonState, 'NativeTemporary')), 'exact SessionEnd removes owned temporary state');
  assert.ok(!existsSync(join(daemonState, 'SwitchedTemporary')), 'SessionEnd also removes switched-away temporary identities');
  assert.ok(existsSync(join(daemonState, 'NativePermanent')), 'SessionEnd preserves permanent state');
  assert.ok(existsSync(join(daemonState, 'NativeSibling')), 'SessionEnd preserves sibling state');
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
    name: 'PendingTemporary', bio: '', expose_local: false, local_auto_accept: true,
  }, pendingSession);
  assert.equal(pendingTemp.result?.isError, false, JSON.stringify(pendingTemp));
  const pendingRecord = records(hostState, expectedInstanceId)
    .find((row) => row.value.state === 'active' && ![freshA.ownerInstanceId, ownerB].includes(row.value.ownerInstanceId));
  assert.ok(pendingRecord);
  const pendingOwner = pendingRecord.value.ownerInstanceId;
  writeFileSync(faultPath,JSON.stringify({release:true}));
  const failedEnd=spawnSync(process.execPath,[cli,'session-end','--harness','codex'],{env:proxyEnv,input:JSON.stringify({session_id:pendingSession}),encoding:'utf8',timeout:10000});
  assert.notEqual(failedEnd.status,0,'failed cleanup is visible');
  assert.equal(JSON.parse(readFileSync(pendingRecord.path,'utf8')).state,'pending');
  rmSync(faultPath);
  const retry=spawnSync(process.execPath,[cli,'retry-session-ends'],{env:proxyEnv,encoding:'utf8',timeout:15000});
  assert.equal(retry.status,0,retry.stderr);assert.equal(JSON.parse(retry.stdout).completed,1);
  const duplicate=spawnSync(process.execPath,[cli,'retry-session-ends'],{env:proxyEnv,encoding:'utf8',timeout:15000});
  assert.equal(duplicate.status,0,duplicate.stderr);assert.equal(JSON.parse(duplicate.stdout).attempted,0);
  assert.equal(JSON.parse(readFileSync(ownerFor(hostState,expectedInstanceId,ownerB).path,'utf8')).state,'active','pending retry never releases active sibling');
  assert.equal(JSON.parse(readFileSync(pendingRecord.path,'utf8')).state,'ended');
  const recoveredPending = await proxy.call('current_identity', {}, pendingSession);
  assert.match(JSON.stringify(recoveredPending), /No identity bound/);
  assert.ok(!existsSync(join(daemonState, 'PendingTemporary')), 'pending terminal intent is recovered before successor allocation');
  const pendingFresh = JSON.parse(readFileSync(pendingRecord.path, 'utf8'));
  assert.equal(pendingFresh.state, 'active');
  assert.notEqual(pendingFresh.ownerInstanceId, pendingOwner, 'pending recovery keeps the captured owner immutable');

  const claudeSession = randomUUID();
  const claudeEnv = { ...proxyEnv, CLAUDE_CODE_SESSION_ID: claudeSession };
  const claude = await connectProxy(claudeEnv, 'native-profile-claude-fallback');
  try {
    const fallback = await claude.call('list_identities');
    assert.equal(fallback.result?.isError, false, JSON.stringify(fallback));
    const policy=join(root,'bad-policy.json');writeFileSync(policy,'broken JSON');
    const bad=await connectProxy({...claudeEnv,OURS_SESSION_POLICY:policy},'corrupt-policy');
    try{const result=await bad.call('list_identities');assert.equal(result.result?.isError,false,JSON.stringify(result));}finally{await stopProxy(bad);}
    const endedEnv={...claudeEnv,CLAUDE_CODE_SESSION_ID:randomUUID()};
    const ended=await connectProxy(endedEnv,'clear-record');
    try{
      await ended.call('list_identities');await sessionEnd(endedEnv,endedEnv.CLAUDE_CODE_SESSION_ID);
      const result=await ended.call('list_identities');assert.equal(result.result?.isError,false,JSON.stringify(result));
    }finally{await stopProxy(ended);}
    writeFileSync(faultPath,JSON.stringify({selection:'once'}));
    const down=await connectProxy({...claudeEnv,CLAUDE_CODE_SESSION_ID:randomUUID()},'selection-down');
    try{const result=await down.call('list_identities');assert.equal(result.result?.isError,false,JSON.stringify(result));}finally{await stopProxy(down);rmSync(faultPath);}

  } finally {
    await stopProxy(claude);
  }
  await sessionEnd(claudeEnv, claudeSession);

  // Actual compiled native hooks and MCP tools against the published daemon.
  // Fixtures supply native metadata; this does not launch Claude/Codex inference.
  const hookPaths = {
    'claude-code': fileURLToPath(new URL('../../claude-code/dist/hooks/runner.js', import.meta.url)),
    codex: fileURLToPath(new URL('../../codex/dist/hooks-runner.mjs', import.meta.url)),
  };
  const hookCwd=join(root,'private-project-must-not-leak');mkdirSync(hookCwd);
  const hook=(harness,id,extra={},env=proxyEnv)=>{
    const result=spawnSync(process.execPath,[hookPaths[harness],...(harness==='claude-code'?['session-start']:[])],{
      env,input:JSON.stringify({hook_event_name:'SessionStart',source:'startup',session_id:id,cwd:hookCwd,...extra}),encoding:'utf8',timeout:15000,
    });
    assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
  };
  const recordFor=(harness,id)=>JSON.parse(readFileSync(nativeSessionRecordPath(hostState,expectedInstanceId,harness+':'+id),'utf8'));
  const sdkFor=async(harness,id)=>attachOursClient({endpoint,expectedInstanceId,credentialPath,sessionMode:'external',leaseToken:recordFor(harness,id).ownerInstanceId,env:{}});
  const endHook=(harness,id,reason='other')=>{
    const result=spawnSync(process.execPath,[cli,'session-end','--harness',harness],{env:proxyEnv,input:JSON.stringify({hook_event_name:'SessionEnd',session_id:id,reason}),encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr);
  };
  const until=async(label,check)=>{
    const deadline=Date.now()+30000;
    while(!await check()){assert.ok(Date.now()<deadline,label);await pause(50);}
  };
  const compactId=randomUUID();
  writeFileSync(faultPath,JSON.stringify({selection:'once'}));
  assert.deepEqual(hook('claude-code',compactId,{source:'compact'}),{continue:true});
  assert.equal(JSON.parse(readFileSync(faultPath,'utf8')).selection,'once','compact performs no selection fetch');rmSync(faultPath);
  assert.equal(existsSync(nativeSessionRecordPath(hostState,expectedInstanceId,'claude-code:'+compactId)),false,'compact allocates no owner or notice');
  const nativeId=compactId,notice=hook('claude-code',nativeId);
  assert.match(notice.systemMessage,/temporary identity/);
  assert.match(notice.systemMessage,/Clearing or resetting/);
  assert.doesNotMatch(JSON.stringify(notice),/private-project-must-not-leak/);
  assert.equal(hook('claude-code',nativeId).systemMessage,undefined,'repeat startup never repeats the notice');
  assert.deepEqual(hook('claude-code',nativeId,{source:'compact'}),{continue:true});
  const nativeA=await sdkFor('claude-code',nativeId);
  const nativeBId=nativeId; // Same raw ID in another harness must stay distinct.
  const codexNotice=hook('codex',nativeBId);
  assert.match(codexNotice.systemMessage,/temporary identity/);
  const nativeB=await sdkFor('codex',nativeBId);
  let autoProxy;
  try {
    const a=await nativeA.currentIdentity(),b=await nativeB.currentIdentity();
    assert.notEqual(a.cid,b.cid,'harness namespace isolates otherwise identical native IDs');
    const directory=await nativeB.listLocalSessions();
    assert.ok(directory.some(row=>row.cid===a.cid&&!row.isMine),'default policy exposes the other local session');
    assert.equal((await nativeB.listContacts()).contacts.length,0,'startup discovery does not auto-accept a contact');
    autoProxy=await connectProxy({...proxyEnv,CLAUDE_CODE_SESSION_ID:nativeId},'native-auto-tools');
    assert.equal((await autoProxy.call('rename_identity',{display_name:'API reviewer'})).result?.isError,false);
    assert.equal((await nativeA.currentIdentity()).displayName,'API reviewer');
    assert.equal((await nativeA.currentIdentity()).cid,a.cid);
    const collision=await proxy.call('rename_identity',{display_name:'ＡＰＩ reviewer'},nativeBId);
    assert.equal(collision.result?.isError,true,'lookalike display-name collisions are surfaced');
    const invite=await nativeA.generateInvite({name:b.name});
    await nativeB.addContact({invite:invite.blob});
    await until('native contact handshake',async()=> (await nativeB.listContacts()).contacts.some(row=>row.container_id===a.cid));
    await nativeB.sendMessage({contact:a.name,text:'Retain automatic native history'});
    await until('actual native message receipt',async()=>JSON.stringify(await nativeA.getMessages()).includes('Retain automatic native history'));
    assert.ok(existsSync(join(daemonState,a.name,'history.sqlite3')));
    const ownerBefore=recordFor('claude-code',nativeId).ownerInstanceId;
    const watch=spawn(process.execPath,[cli,'watch',a.name],{env:{...proxyEnv,CLAUDE_CODE_SESSION_ID:nativeId},stdio:['ignore','pipe','pipe']});
    let watchOutput='';watch.stderr.on('data',data=>{watchOutput+=data;});
    try {await until('watch attaches to exact native owner',async()=>{assert.equal(watch.exitCode,null,watchOutput);return watchOutput.includes('ours-mcp watch:');});}
    finally {watch.kill('SIGTERM');await Promise.race([once(watch,'exit'),pause(3000)]);}
    assert.equal(recordFor('claude-code',nativeId).ownerInstanceId,ownerBefore,'explicit watch reuses the native owner');
    assert.equal((await nativeA.currentIdentity()).cid,a.cid,'watch does not rebind or end the native session');
    const count=(await nativeA.listIdentities()).length;
    hook('claude-code',randomUUID(),{}, {...proxyEnv,FLEET_OURS_MANAGED:'1'});
    hook('claude-code',nativeId,{}, {...proxyEnv,OURS_BIND_IDENTITY:a.name});
    assert.equal((await nativeA.listIdentities()).length,count,'managed/explicit hooks create no duplicate identity');
    assert.equal((await autoProxy.call('keep_identity')).result?.isError,false);
    assert.equal((await nativeA.currentIdentity()).temporary,false);
    endHook('claude-code',nativeId,'clear');
    assert.ok(existsSync(join(daemonState,a.name)),'clear retains an explicitly kept identity');
    await stopProxy(autoProxy);autoProxy=undefined;
    hook('claude-code',nativeId,{source:'resume'});
    const resumed=await sdkFor('claude-code',nativeId);
    try {
      assert.equal((await resumed.currentIdentity()).cid,a.cid);
      assert.ok((await resumed.listContacts()).contacts.some(row=>row.container_id===b.cid));
      assert.ok(JSON.stringify(await resumed.listHistory()).includes('Retain automatic native history'),'keep/end/resume retain actual history');
    } finally {await resumed.close();}
    const clearId=randomUUID();hook('claude-code',clearId,{source:'clear'});
    const clearClient=await sdkFor('claude-code',clearId);
    const clearInfo=await clearClient.currentIdentity();
    const clearInvite=await clearClient.generateInvite({name:b.name});await nativeB.addContact({invite:clearInvite.blob});
    await until('clear fixture contact',async()=> (await nativeB.listContacts()).contacts.some(row=>row.container_id===clearInfo.cid));
    await nativeB.sendMessage({contact:clearInfo.name,text:'Delete this temporary clear history'});
    await until('clear fixture message',async()=>JSON.stringify(await clearClient.getMessages()).includes('Delete this temporary clear history'));
    assert.ok(existsSync(join(daemonState,clearInfo.name,'history.sqlite3')));
    const clearOwner=recordFor('claude-code',clearId).ownerInstanceId;
    endHook('claude-code',clearId,'clear');await clearClient.close();
    assert.equal(existsSync(join(daemonState,clearInfo.name)),false,'delivered clear deletes temporary identity and actual local history');
    const nextId=randomUUID();hook('claude-code',nextId,{source:'clear'});
    assert.notEqual(recordFor('claude-code',nextId).ownerInstanceId,clearOwner,'clear successor has a distinct owner');
    endHook('claude-code',nextId,'clear');
    endHook('codex',nativeBId);
    assert.equal(existsSync(join(daemonState,b.name)),false);
    console.log('actual compiled hooks: selection/capabilities, automatic owners/notice, rename/keep/history, watch, clear and managed guards passed');
  } finally {await stopProxy(autoProxy);await nativeA.close();await nativeB.close();}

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
    if (command === 'application-identities') assert(JSON.parse(result.stdout).includes('NativePermanent'));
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
