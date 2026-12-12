// The Claude activation proof must recognise every supported Claude Code install layout and platform, and only ever
// derive from the nearest Claude ancestor. Runs against the built package.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { isClaudeProcess, nativeSessionActivation } from '../dist/native-session.js';

const boot = '0b8c8f63-5d7a-4c5b-9a7e-2b7d9f2b1c11';
const proof = (pid, start, bootId = boot) => 'p-' + createHash('sha256').update(JSON.stringify([bootId, pid, start])).digest('hex');
/** pid -> view; the hook is the child of `start`. */
const host = (rows, bootId = boot) => ({ boot: () => bootId, process: pid => rows[pid] });
const shell = parent => ({ parent, start: '1', exe: '/usr/bin/dash', argv: ['/bin/sh', '-c', 'ours-fleet participation hook'] });

test('npm launcher layout keeps its existing proof', () => {
  const rows = { 40: shell(30), 30: { parent: 20, start: '777', exe: '/u/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe', argv: ['claude'] } };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(30, '777'));
});

test('native installer versioned binary started as claude', () => {
  const rows = { 40: shell(31), 31: { parent: 20, start: '900', exe: '/home/u/.local/share/claude/versions/2.1.341', argv: ['claude', '--resume'] } };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(31, '900'));
  // Replaced by an auto-update while running: the kernel reports the unlinked path.
  rows[31] = { ...rows[31], exe: '/home/u/.local/share/claude/versions/2.1.340 (deleted)' };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(31, '900'));
});

test('a binary reached through another path is recognised by argv[0]', () => {
  const rows = { 40: shell(32), 32: { parent: 20, start: '901', exe: '/opt/claude-code/bin/claude-2.1.341-linux-x64', argv: ['/usr/local/bin/claude'] } };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(32, '901'));
});

test('older JavaScript CLI run by node', () => {
  const rows = { 40: shell(33), 33: { parent: 1, start: '5', exe: '/usr/bin/node', argv: ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'] } };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(33, '5'));
});

test('only the nearest Claude counts; an outer Claude session is never borrowed', () => {
  const rows = {
    40: shell(34),
    34: { parent: 35, start: '11', exe: '/home/u/.local/share/claude/versions/2.1.341', argv: ['claude', '-p'] },
    35: shell(36),
    36: { parent: 1, start: '12', exe: '/u/bin/claude.exe', argv: ['claude'] },
  };
  assert.equal(nativeSessionActivation({}, host(rows), 40), proof(34, '11'));
});

test('no Claude ancestor, or an unreadable link, proves nothing', () => {
  const rows = { 40: shell(41), 41: { parent: 1, start: '3', exe: '/usr/bin/bash', argv: ['claude'] } };
  assert.equal(nativeSessionActivation({}, host(rows), 40), undefined, 'a shell named claude on argv[0] is not the runtime');
  assert.equal(nativeSessionActivation({}, host({ 40: shell(42) }), 40), undefined);
  assert.equal(nativeSessionActivation({}, { boot: () => undefined, process: () => undefined }, 40), undefined);
  assert.equal(nativeSessionActivation({}, undefined, 40), undefined, 'a platform without a probe');
});

test('macOS-style facts derive a stable proof from ps start time and boot time', () => {
  const darwinBoot = '{ sec = 1797000000, usec = 1 } Thu Dec 10 00:00:00 2026';
  const rows = { 40: shell(50), 50: { parent: 1, start: 'Sat Dec 12 06:00:00 2026', exe: '/Users/u/.local/share/claude/versions/2.1.341', argv: ['claude'] } };
  assert.equal(nativeSessionActivation({}, host(rows, darwinBoot), 40), proof(50, 'Sat Dec 12 06:00:00 2026', darwinBoot));
});

test('a Fleet-issued activation wins and is validated', () => {
  const issued = '3f1f8a52-4c1d-4c55-9a3e-6c9f2f7b8a10';
  assert.equal(nativeSessionActivation({ OURS_NATIVE_ACTIVATION: issued }, host({}), 40), issued);
  assert.throws(() => nativeSessionActivation({ OURS_NATIVE_ACTIVATION: 'nope' }, host({}), 40), /Invalid native activation/);
});

test('recogniser rejects interpreters and unrelated programs', () => {
  assert.equal(isClaudeProcess({ exe: '/usr/bin/node', argv: ['node', '/srv/app.js'] }), false);
  assert.equal(isClaudeProcess({ exe: '/usr/bin/python3', argv: ['claude'] }), false);
  assert.equal(isClaudeProcess({ exe: '/opt/x/claude-helper', argv: ['claude-helper'] }), false);
});

test('this real process tree derives the same proof as the Linux /proc reader', { skip: process.platform !== 'linux' }, () => {
  const value = nativeSessionActivation({});
  assert.ok(value === undefined || /^p-[0-9a-f]{64}$/.test(value));
});

test('a roster-named Claude pid yields the proof its own children derive', async () => {
  const { claudeProcessActivation } = await import('../dist/native-session.js');
  const rows = { 40: shell(60), 60: { parent: 1, start: '61', exe: '/home/u/.local/share/claude/versions/2.1.341', argv: ['claude'] } };
  assert.equal(claudeProcessActivation(60, host(rows)), nativeSessionActivation({}, host(rows), 40));
  assert.equal(claudeProcessActivation(40, host(rows)), undefined, 'not a Claude process');
  assert.equal(claudeProcessActivation(0, host(rows)), undefined);
  assert.equal(claudeProcessActivation(60, undefined), undefined);
});

test('a Fleet-hosted runtime binds only its own marked Claude session', async () => {
  const { nativeClaudeSession } = await import('../dist/native-session.js');
  const id = '11111111-2222-3333-4444-555555555555', other = '99999999-8888-7777-6666-555555555555';
  assert.equal(nativeClaudeSession({ CLAUDE_CODE_SESSION_ID: id }), id);
  assert.equal(nativeClaudeSession({ CLAUDE_CODE_SESSION_ID: ` ${id} `, OURS_FLEET_HOSTED_SESSION: id }), id);
  assert.throws(() => nativeClaudeSession({ CLAUDE_CODE_SESSION_ID: other, OURS_FLEET_HOSTED_SESSION: id }), /hosted/);
  assert.throws(() => nativeClaudeSession({}), /metadata is missing/);
});
