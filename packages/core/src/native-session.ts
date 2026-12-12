import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, readlinkSync, unwatchFile, watchFile } from 'node:fs';

import { attachOursClient } from '@ours.network/sdk';
import type { OursClient } from '@ours.network/sdk';

import { applicationIdentityConfigPath } from './application-identities.js';
import { validateHostProfile } from './host-profile.js';
import type { HostProfile } from './host-profile.js';
import { acquireSessionGuard } from './session-guard.js';

const RECORD_VERSION = 1 as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type NativeSessionRecord = Readonly<{
  version: typeof RECORD_VERSION;
  ownerInstanceId: string;
  state: 'active' | 'pending' | 'ended';
  activation?: string;
}>;

export type NativeIdentityHarness = 'claude-code' | 'codex';
export type NativeOwnerSelection = { activation?: string; existing?: boolean };
const ACTIVATION = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|p-[0-9a-f]{64})$/;

/** One process as seen from outside: its parent, a start marker, its executable and argv. */
export type ClaudeProcessView = { parent: number; start: string; exe: string; argv: string[] };
/** The host facts the Claude activation proof reads; injectable so every platform branch is testable. */
export type ClaudeProcessProbe = { boot(): string | undefined; process(pid: number): ClaudeProcessView | undefined };

const statField = (stat: string, index: number) => stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[index];
const linuxProbe: ClaudeProcessProbe = {
  boot() { const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); return UUID.test(id) ? id : undefined; },
  process(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return { parent: Number(statField(stat, 1)), start: statField(stat, 19) ?? '', exe: readlinkSync(`/proc/${pid}/exe`),
        argv: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) };
    } catch { return undefined; }
  },
};
// macOS has no /proc. ps reports the parent, the start time and the full argv; the boot time fixes the incarnation.
const darwinProbe: ClaudeProcessProbe = {
  boot() {
    try { return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2000 }).trim() || undefined; }
    catch { return undefined; }
  },
  process(pid) {
    try {
      const ps = (field: string) => execFileSync('/bin/ps', ['-ww', '-o', `${field}=`, '-p', String(pid)],
        { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' } }).trim();
      const args = ps('args');
      return { parent: Number(ps('ppid')), start: ps('lstart'), exe: ps('comm'), argv: args ? args.split(/\s+/) : [] };
    } catch { return undefined; }
  },
};

const base = (path: string) => path.replace(/ \(deleted\)$/, '').split('/').at(-1) ?? '';
/**
 * A Claude Code runtime, however it was installed: the npm launcher (claude / claude.exe), the native installer's
 * versioned binary (~/.local/share/claude/versions/<version>, started as `claude`), an SDK-bundled binary, or the
 * older JavaScript CLI run by Node.
 */
export function isClaudeProcess(view: Pick<ClaudeProcessView, 'exe' | 'argv'>): boolean {
  const exe = view.exe.replace(/ \(deleted\)$/, '');
  if (/^claude(?:\.exe)?$/.test(base(exe)) || /\/claude\/versions\/[^/]+$/.test(exe)) return true;
  const [first = '', second = ''] = view.argv;
  if (/^(?:node|bun)(?:\.exe)?$/.test(base(exe)) || /^(?:node|bun)$/.test(base(first)))
    return /\/@anthropic-ai\/claude-code\/cli\.m?js$/.test(second);
  // A shell or interpreter named on argv[0] is never the runtime itself.
  if (/^(?:sh|bash|dash|zsh|fish|env|timeout|python3?)$/.test(base(exe))) return false;
  return /^claude(?:\.exe)?$/.test(base(first));
}

/**
 * Assert the activation supplied by Fleet or derive it from the nearest Claude ancestor's process incarnation.
 * Only the nearest Claude counts: a process nested in another Claude session never inherits the outer activation.
 */
export function nativeSessionActivation(env: NodeJS.ProcessEnv = process.env,
  probe: ClaudeProcessProbe | undefined = process.platform === 'linux' ? linuxProbe : process.platform === 'darwin' ? darwinProbe : undefined,
  start = process.ppid): string | undefined {
  const explicit = env.OURS_NATIVE_ACTIVATION;
  if (explicit !== undefined) {
    if (!ACTIVATION.test(explicit)) throw new Error('Invalid native activation identifier.');
    return explicit;
  }
  if (!probe) return undefined;
  try {
    const boot = probe.boot();
    if (!boot) return undefined;
    for (let pid = start, depth = 0; pid > 1 && depth < 16; depth++) {
      const view = probe.process(pid);
      if (!view) return undefined;
      if (isClaudeProcess(view)) {
        if (!view.start) return undefined;
        return 'p-' + createHash('sha256').update(JSON.stringify([boot, pid, view.start])).digest('hex');
      }
      pid = view.parent;
    }
  } catch { /* the runtime's process incarnation could not be verified */ }
  return undefined;
}

/**
 * The activation proof of one known Claude process, the same value its own hooks and MCP server derive. Used when
 * the host's Claude CLI names the process of a session (its agent roster), to adopt a session that joined before
 * activation proofs existed. Undefined unless that pid is a Claude runtime now.
 */
export function claudeProcessActivation(pid: number,
  probe: ClaudeProcessProbe | undefined = process.platform === 'linux' ? linuxProbe : process.platform === 'darwin' ? darwinProbe : undefined): string | undefined {
  if (!probe || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const boot = probe.boot();
    const view = probe.process(pid);
    if (!boot || !view?.start || !isClaudeProcess(view)) return undefined;
    return 'p-' + createHash('sha256').update(JSON.stringify([boot, pid, view.start])).digest('hex');
  } catch { return undefined; }
}

/**
 * The Claude session an MCP server or hook serves: the host-set CLAUDE_CODE_SESSION_ID. A runtime Fleet hosts for one
 * exact session also carries that session's UUID as OURS_FLEET_HOSTED_SESSION, and then serves no other session.
 */
export function nativeClaudeSession(env: NodeJS.ProcessEnv = process.env): string {
  const session = (env.CLAUDE_CODE_SESSION_ID ?? '').trim();
  if (!session) throw new Error('Native session metadata is missing or invalid for this host-profile tool call.');
  const hosted = env.OURS_FLEET_HOSTED_SESSION;
  if (hosted !== undefined && hosted !== session)
    throw new Error('This Fleet-hosted Claude runtime belongs to another session; nothing was done.');
  return session;
}

export function requireClaudeActivation(env: NodeJS.ProcessEnv = process.env): string {
  const activation = nativeSessionActivation(env);
  if (!activation) throw new Error('Claude activation could not be verified.');
  return activation;
}

/** The SDK is the sole session-to-identity authority; this only derives its stable lookup handle. */
export function nativeIdentityHandle(
  profile: HostProfile, harness: NativeIdentityHarness, nativeSessionId: string, env: NodeJS.ProcessEnv = process.env,
): string {
  const harnessProfile = resolve(harness === 'claude-code'
    ? env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
    : env.CODEX_HOME || join(homedir(), '.codex'));
  return 's-' + createHash('sha256').update(JSON.stringify([
    profile.expectedInstanceId, harness, harnessProfile, selector(nativeSessionId),
  ])).digest('hex');
}

export async function keepNativeSessionIdentity(
  client: Pick<OursClient, 'ensureSessionIdentity' | 'currentIdentity'>, profile: HostProfile,
  harness: NativeIdentityHarness, nativeSessionId: string, env: NodeJS.ProcessEnv = process.env,
) {
  const request = { harness, sessionHandle: nativeIdentityHandle(profile, harness, nativeSessionId, env), persistent: true };
  const identity = await client.ensureSessionIdentity(request);
  const current = await client.currentIdentity();
  if (identity.temporary || current.temporary || current.name !== identity.name || current.principalCid !== identity.principalCid
      || current.principal !== 'default' || current.type !== 'agent')
    throw new Error('The kept native identity could not be verified.');
  return current;
}

type CachedClient = Readonly<{
  ownerInstanceId: string;
  promise: Promise<OursClient>;
}>;

const clients = new Map<string, CachedClient>();
const operations = new Map<string, Promise<void>>();

function selector(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.trim() !== value || value.includes('\0')) {
    throw new Error('Native session metadata is missing or invalid for this host-profile tool call.');
  }
  return value;
}

export function nativeSessionRecordPath(hostRecordRoot: string, instanceId: string, nativeSessionId: string): string {
  if (!hostRecordRoot || !hostRecordRoot.startsWith('/') || resolve(hostRecordRoot) !== hostRecordRoot) {
    throw new Error('Native session host record root must be a normalized absolute path.');
  }
  if (!UUID.test(instanceId)) throw new Error('Native session daemon instance must be a lowercase UUID.');
  const hash = createHash('sha256').update(selector(nativeSessionId), 'utf8').digest('hex');
  return join(hostRecordRoot, 'sessions', instanceId, `${hash}.json`);
}

function parseRecord(text: string, path: string): NativeSessionRecord {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) {
    throw new Error(`Invalid native session record at ${path}: ${String(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid native session record at ${path}: expected an object.`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (!['ownerInstanceId,state,version', 'activation,ownerInstanceId,state,version'].includes(keys.join(',')) ||
      record.version !== RECORD_VERSION ||
      (record.activation !== undefined && (typeof record.activation !== 'string' || !ACTIVATION.test(record.activation))) ||
      typeof record.ownerInstanceId !== 'string' || !UUID.test(record.ownerInstanceId) ||
      !['active', 'pending', 'ended'].includes(String(record.state))) {
    throw new Error(`Invalid native session record at ${path}.`);
  }
  return record as NativeSessionRecord;
}

async function readRecord(path: string): Promise<NativeSessionRecord | null> {
  try {
    return parseRecord(await readFile(path, 'utf8'), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeRecord(path: string, record: NativeSessionRecord): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    try { await unlink(temporary); } catch { /* absent */ }
    throw error;
  }
}

async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const predecessor = operations.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = predecessor.catch(() => {}).then(() => gate);
  operations.set(key, tail);
  await predecessor.catch(() => {});
  let releaseGuard: (() => void) | undefined;
  try {
    releaseGuard = acquireSessionGuard(key);
    return await operation();
  } finally {
    try { releaseGuard?.(); } finally {
      release();
      if (operations.get(key) === tail) operations.delete(key);
    }
  }
}

function attach(profile: HostProfile, ownerInstanceId: string): Promise<OursClient> {
  return attachOursClient({
    endpoint: profile.endpoint,
    expectedInstanceId: profile.expectedInstanceId,
    credentialPath: profile.credentialPath,
    sessionMode: 'external',
    leaseToken: ownerInstanceId,
    env: {},
  });
}

function cachedClient(path: string, profile: HostProfile, ownerInstanceId: string): Promise<OursClient> {
  const cached = clients.get(path);
  if (cached?.ownerInstanceId === ownerInstanceId) return cached.promise;
  if (cached) {
    clients.delete(path);
    void cached.promise.then((client) => client.close()).catch(() => {});
  }
  const promise = attach(profile, ownerInstanceId);
  const next = { ownerInstanceId, promise };
  clients.set(path, next);
  void promise.catch(() => { if (clients.get(path) === next) clients.delete(path); });
  return promise;
}

/** Stop an attached MCP watcher when a separate hook retires its exact owner. */
export function observeNativeOwnerEnd(
  profile: HostProfile, nativeSessionId: string, expected: OursClient, ended: () => void,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  const path = nativeSessionRecordPath(dirname(applicationIdentityConfigPath(env)), profile.expectedInstanceId, nativeSessionId);
  const cached = clients.get(path);
  if (!cached) { ended(); return () => {}; }
  let stopped = false;
  const stop = () => { stopped = true; unwatchFile(path, verify); };
  const verify = () => {
    void Promise.all([readRecord(path), cached.promise]).then(([record, client]) => {
      if (stopped || (client === expected && record?.state === 'active' && record.ownerInstanceId === cached.ownerInstanceId)) return;
      stop();
      if (client === expected && clients.get(path) === cached) clients.delete(path);
      ended();
      void expected.close().catch(() => {});
    }).catch(() => {});
  };
  watchFile(path, { persistent: false, interval: 1000 }, verify);
  verify();
  return stop;
}

async function releaseOwner(path: string, profile: HostProfile, ownerInstanceId: string): Promise<void> {
  const cached = clients.get(path);
  const client = cached?.ownerInstanceId === ownerInstanceId
    ? await cached.promise
    : await attach(profile, ownerInstanceId);
  try {
    await client.releaseLease();
  } finally {
    if (cached?.ownerInstanceId !== ownerInstanceId) await client.close();
  }
}

async function finishPending(path: string, profile: HostProfile, ownerInstanceId: string): Promise<void> {
  await releaseOwner(path, profile, ownerInstanceId);
  const current = await readRecord(path);
  if (current?.state === 'pending' && current.ownerInstanceId === ownerInstanceId) {
    await writeRecord(path, { ...current, state: 'ended' });
  }
  const cached = clients.get(path);
  if (cached?.ownerInstanceId === ownerInstanceId) {
    clients.delete(path);
    void cached.promise.then((client) => client.close()).catch(() => {});
  }
}

/** Attach or recover the owner for one native Codex/Claude logical session. */
export async function nativeClientFor(
  profileValue: HostProfile,
  nativeSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  selection: NativeOwnerSelection = {},
): Promise<OursClient> {
  return nativeClientForAtRoot(profileValue, nativeSessionId, dirname(applicationIdentityConfigPath(env)), selection);
}

export async function nativeClientForAtRoot(
  profileValue: HostProfile,
  nativeSessionId: string,
  hostRecordRoot: string,
  selection: NativeOwnerSelection = {},
): Promise<OursClient> {
  const profile = validateHostProfile(profileValue);
  const path = nativeSessionRecordPath(hostRecordRoot, profile.expectedInstanceId, nativeSessionId);
  return serialized(path, async () => {
    if (selection.activation !== undefined && !ACTIVATION.test(selection.activation))
      throw new Error('Invalid native activation identifier.');
    let record = await readRecord(path);
    if (record?.activation && !selection.activation) throw new Error('Claude activation could not be verified.');
    if (selection.existing && record?.state !== 'active') throw new Error('Native activation has ended.');
    if (record?.state === 'active' && record.activation && record.activation !== selection.activation)
      throw new Error('Another native activation owns this session.');
    if (record?.state === 'pending') {
      await finishPending(path, profile, record.ownerInstanceId);
      record = await readRecord(path);
    }
    if (record?.state === 'ended' && record.activation && record.activation === selection.activation)
      throw new Error('Native activation has ended.');
    if (record?.state === 'active') {
      if (!record.activation && selection.activation)
        await writeRecord(path, { ...record, activation: selection.activation });
      return cachedClient(path, profile, record.ownerInstanceId);
    }

    const ownerInstanceId = randomUUID();
    await writeRecord(path, { version: RECORD_VERSION, ownerInstanceId, state: 'active',
      ...(selection.activation ? { activation: selection.activation } : {}) });
    return cachedClient(path, profile, ownerInstanceId);
  });
}

/** Persist terminal intent and release exactly the owner captured by that intent. */
export async function endNativeSession(
  profileValue: HostProfile,
  nativeSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  activation?: string,
): Promise<void> {
  return endNativeSessionAtRoot(profileValue, nativeSessionId, dirname(applicationIdentityConfigPath(env)), activation);
}

export async function endNativeSessionAtRoot(
  profileValue: HostProfile,
  nativeSessionId: string,
  hostRecordRoot: string,
  activation?: string,
): Promise<void> {
  const profile = validateHostProfile(profileValue);
  const path = nativeSessionRecordPath(hostRecordRoot, profile.expectedInstanceId, nativeSessionId);
  await serialized(path, async () => {
    let record = await readRecord(path);
    if (record === null || record.state === 'ended') return;
    if (record.activation !== activation) return;
    if (record.state === 'active') {
      record = { ...record, state: 'pending' };
      await writeRecord(path, record);
    }
    await finishPending(path, profile, record.ownerInstanceId);
  });
}

/** Reclaim a stale owner only while the host independently confirms the exact session is inactive. */
export async function retireInactiveNativeSession(
  profileValue: HostProfile, nativeSessionId: string, verifyInactive: () => Promise<boolean>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const profile = validateHostProfile(profileValue);
  const path = nativeSessionRecordPath(dirname(applicationIdentityConfigPath(env)), profile.expectedInstanceId, nativeSessionId);
  await serialized(path, async () => {
    if (!await verifyInactive()) throw new Error('The native session is active.');
    const record = await readRecord(path);
    if (!record || record.state === 'ended') return;
    if (record.state === 'active') await writeRecord(path, { ...record, state: 'pending' });
    await finishPending(path, profile, record.ownerInstanceId);
  });
}
