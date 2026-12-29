import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('host hooks filter API metadata through local identities without remote MCP', async () => {
  const { readHostHookState } = await import('../dist/host-hooks.mjs');
  const root = mkdtempSync(join(tmpdir(), 'ours-hook-api-'));
  const id = '12345678-1234-1234-1234-123456789abc';
  const applicationPath = join(root, 'custom.json');
  writeFileSync(applicationPath, JSON.stringify({ version: 1, daemons: {}, instances: { [id]: { identities: ['1'.repeat(32)] } } }));
  let closed = 0;
  try {
    const state = await readHostHookState({ profile: { expectedInstanceId: id }, nativeSessionId: 'chat', applicationPath, clientFor: async () => ({
      unread: async () => ({ identities: [{ id: '1'.repeat(32), name: 'Visible', count: 1, recent: [{ from: 'sender', text: 'secret' }] }, { id: '2'.repeat(32), name: 'Hidden', count: 1 }] }),
      listIdentities: async () => [{ id: '1'.repeat(32), name: 'Visible', session: 'mine' }, { id: '2'.repeat(32), name: 'Hidden', session: 'other-live' }],
      close: async () => { closed++; },
    }) });
    assert.deepEqual(state.identities, ['Visible']);
    assert.deepEqual(state.bindings, ['Visible']);
    assert.equal(state.unread.identities.length, 1);
    assert.ok(!JSON.stringify(state).includes('secret'));
    assert.equal(closed, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('host hooks attach with the caller activation, so an activation-fenced session is read, never re-owned', async () => {
  const { readHostHookState } = await import('../dist/host-hooks.mjs');
  const root = mkdtempSync(join(tmpdir(), 'ours-hook-activation-'));
  const id = '12345678-1234-1234-1234-123456789abc';
  const applicationPath = join(root, 'custom.json');
  writeFileSync(applicationPath, JSON.stringify({ version: 1, daemons: {}, instances: { [id]: { identities: [] } } }));
  const seen = [];
  try {
    await readHostHookState({ profile: { expectedInstanceId: id }, nativeSessionId: 'chat', applicationPath, selection: { activation: 'act-1' },
      clientFor: async (_profile, _session, _root, selection) => { seen.push(selection); return { unread: async () => ({}), listIdentities: async () => [], close: async () => {} }; } });
    await readHostHookState({ profile: { expectedInstanceId: id }, nativeSessionId: 'chat', applicationPath,
      clientFor: async (_profile, _session, _root, selection) => { seen.push(selection); return { unread: async () => ({}), listIdentities: async () => [], close: async () => {} }; } });
    assert.deepEqual(seen, [{ activation: 'act-1' }, {}]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
