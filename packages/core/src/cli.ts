#!/usr/bin/env node

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { attachOursClient } from '@ours.network/sdk';
import type { NotificationEvent } from '@ours.network/sdk';

import { ApplicationIdentityStore, filterApplicationIdentities } from './application-identities.js';
import { hostProfileFromEnv } from './host-profile.js';
import { nativeClientFor, endNativeSession, nativeSessionActivation, requireClaudeActivation } from './native-session.js';
import { identityNamed, type WatchedIdentity } from './watch-identities.js';
import type { ConnectorOptions } from './connector.js';

declare const __OURS_VERSION__: string;
const VERSION = typeof __OURS_VERSION__ !== 'undefined' ? __OURS_VERSION__ : '0.0.0-dev';

const out = (value: string): void => { process.stdout.write(`${value}\n`); };
const err = (value: string): void => { process.stderr.write(`${value}\n`); };

const validPid = (value: number): boolean => Number.isInteger(value) && value > 1;
const configuredPid = Number(process.env.OURS_CLIENT_PID);
const CLIENT_PID = validPid(configuredPid)
  ? configuredPid
  : validPid(process.ppid) ? process.ppid : process.pid;
const LEASE_TOKEN = (process.env.CLAUDE_CODE_SESSION_ID ?? '').trim() || `ours-mcp:${CLIENT_PID}`;
const BIND_IDENTITY = (process.env.OURS_BIND_IDENTITY ?? '').trim() || undefined;

const DAEMON_COMMANDS = new Set([
  'start',
  'stop',
  'restart',
  'serve',
  'run',
  'status',
  'install-service',
  'uninstall-service',
]);

function rejectApplicationFlag(args: string[]): void {
  if (args.some((arg) => arg === '--application' || arg.startsWith('--application='))) {
    throw new Error(
      '`--application` is no longer supported. ours-mcp connects to one coherently selected shared daemon; ' +
      'configure ~/.ours-client/profile.json with the gateway URL.',
    );
  }
}

async function runProxy(): Promise<void> {
  const moduleUrl = new URL('./connector.js', import.meta.url);
  const { runConnector } = await import(moduleUrl.href) as {
    runConnector(options: ConnectorOptions): Promise<void>;
  };
  await runConnector({
    leaseToken: LEASE_TOKEN,
    clientPid: CLIENT_PID,
    version: VERSION,
    bindIdentity: BIND_IDENTITY,
  });
}

async function runSessionEnd(): Promise<void> {
  const profile = hostProfileFromEnv(process.env);
    let payload: unknown;
    try { payload = JSON.parse(readFileSync(0, 'utf8')); } catch {
      throw new Error('SessionEnd requires valid hook JSON on stdin.');
    }
    const sessionId = (payload as { session_id?: unknown } | null)?.session_id;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('SessionEnd hook input must contain a non-empty session_id.');
    }
  const harness = process.env.OURS_NATIVE_HARNESS;
  const activation = harness === 'codex' ? undefined
    : harness === 'claude-code' || process.env.CLAUDE_CODE_SESSION_ID?.trim()
      ? requireClaudeActivation() : nativeSessionActivation();
  await endNativeSession(profile, sessionId, process.env, activation);
}

function jsonNotification(identity: WatchedIdentity, event: NotificationEvent): string {
  return JSON.stringify({ identity: identity.name, agent_id: identity.id, ...event });
}

async function watchIdentity(
  client: Awaited<ReturnType<typeof attachOursClient>>,
  identity: WatchedIdentity,
  signal: AbortSignal,
): Promise<void> {
  for await (const event of client.watchNotifications(identity.id, { kinds: ['inbound'], signal })) {
    out(jsonNotification(identity, event));
  }
}

async function runWatch(args: string[]): Promise<void> {
  if (args.length > 1 || args[0]?.startsWith('-')) {
    throw new Error('Usage: ours-mcp watch [identity]');
  }
  const profile = hostProfileFromEnv(process.env);
  const identities = new ApplicationIdentityStore({ instanceId: profile.expectedInstanceId });
  await identities.list();
  const client = await nativeClientFor(profile, (process.env.CLAUDE_CODE_SESSION_ID ?? '').trim(), process.env,
    { activation: requireClaudeActivation() });
  const requested = args[0]?.trim();
  const watched: WatchedIdentity[] = requested
    ? [await identityNamed(client, requested)]
    : await filterApplicationIdentities(identities, await client.identities());

  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  process.once('SIGTERM', () => abort.abort());
  err(`ours-mcp watch: ${watched.length === 0 ? 'no application identities' : `watching ${watched.map((row) => row.name).join(', ')}`}`);
  try {
    await Promise.all(watched.map((row) => watchIdentity(client, row, abort.signal)));
  } finally {
    await client.close();
  }
}

function usage(): void {
  out(`ours-mcp ${VERSION} — MCP adapter for the shared ours daemon`);
  out('');
  out('Usage: ours-mcp <command> [options]');
  out('  verify-client-profile validate the shared gateway profile (no network access)');
  out('  proxy                 run the stdio MCP server (never starts a daemon)');
  out('  session-end           release this harness session and clean up its temporary identities');
  out('  watch [identity]      stream inbound JSON Lines; without a name, only ours-mcp identities');
  out('  start|stop|restart|serve|status');
  out('  install-service|uninstall-service');
  out('                        compatibility aliases for `ours-daemon <command>`');
  out('  version               print the ours-mcp package version');
  out('');
  out('Daemon administration uses @ours.network/daemon; API commands use @ours.network/cli:');
  out('  ours-daemon config setup');
  out('  ours identity --help');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  rejectApplicationFlag(args);
  const command = args.shift() ?? 'help';

  if (DAEMON_COMMANDS.has(command)) {
    throw new Error('Server lifecycle commands are not client operations. Manage the server with ours-install server; configure clients with ours-install client.');
  }

  switch (command) {
    case 'verify-client-profile':
      if (args.length) throw new Error('Usage: ours-mcp verify-client-profile');
      hostProfileFromEnv(process.env);
      out('ours.gateway-client-profile-v1');
      return;
    case 'proxy':
      if (args.length) throw new Error('Usage: ours-mcp proxy');
      await runProxy();
      return;
    case 'session-end':
      if (args.length) throw new Error('Usage: ours-mcp session-end');
      await runSessionEnd();
      return;
    case 'watch':
      await runWatch(args);
      return;
    case 'setup':
      throw new Error('ours-mcp no longer owns daemon configuration. Run `ours-daemon config setup` instead.');
    case 'define-local-identity-file':
    case 'voice-setup':
    case 'voice-status':
    case 'stt-setup':
    case 'stt-status':
      throw new Error(`ours-mcp ${command} moved to the \`ours\` CLI. Run \`ours --help\` for the typed replacement.`);
    case 'version':
    case '--version':
    case '-v':
      out(VERSION);
      return;
    case 'help':
    case '--help':
    case '-h':
      usage();
      return;
    default:
      throw new Error(`Unknown command ${JSON.stringify(command)}. Run \`ours-mcp --help\`.`);
  }
}

function isInvokedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const invokedDirectly = isInvokedDirectly();
if (invokedDirectly) {
  main().catch((error) => {
    err(`ours-mcp error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
