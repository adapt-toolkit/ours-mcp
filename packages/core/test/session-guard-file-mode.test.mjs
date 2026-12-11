// Owner M1: the native session guard acquires with a pre-existing guard file at
// 0644/0664 inside a 0755/0775 guard directory. No permission-bit refusal.
// Runs in an owned temporary guard root, never the live /tmp/ours-<uid> tree.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSessionGuard } from '../src/session-guard.ts';

const root = mkdtempSync(join(tmpdir(), 'm1-session-guard-'));
try {
  for (const [fileMode, dirMode] of [[0o644, 0o755], [0o664, 0o775]]) {
    const base = join(root, 'session-guards');
    const recordPath = `/tmp/m1-session-guard-${randomUUID()}.json`;
    const guardPath = join(base, `${createHash('sha256').update(recordPath).digest('hex')}.guard`);
    mkdirSync(base, { recursive: true }); chmodSync(base, dirMode);
    writeFileSync(guardPath, ''); chmodSync(guardPath, fileMode);
    const release = acquireSessionGuard(recordPath, root);
    assert.equal(typeof release, 'function', `guard file ${fileMode.toString(8)} in dir ${dirMode.toString(8)} is acquired`);
    release();
    // A second acquisition after release also succeeds (no stale refusal).
    acquireSessionGuard(recordPath, root)();
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log('PASS M1: session guard acquires with 0644/0664 guard files in 0755/0775 directories');
