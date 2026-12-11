// Owner M1: the native session guard acquires with a pre-existing guard file at
// 0644/0664. No permission-bit refusal. The shared guard DIRECTORY is not
// re-moded here: it is the live per-user /tmp/ours-<uid>/session-guards, and
// acquireSessionGuard itself chmods it (an ordinary creation step, not a check),
// so its incoming mode cannot cause a refusal.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { acquireSessionGuard } from '../src/session-guard.ts';

const uid = process.getuid();
const base = join(`/tmp/ours-${uid}`, 'session-guards');
for (const fileMode of [0o644, 0o664]) {
  const recordPath = `/tmp/m1-session-guard-${randomUUID()}.json`;
  const guardPath = join(base, `${createHash('sha256').update(recordPath).digest('hex')}.guard`);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  writeFileSync(guardPath, ''); chmodSync(guardPath, fileMode);
  const release = acquireSessionGuard(recordPath);
  assert.equal(typeof release, 'function', `guard file ${fileMode.toString(8)} is acquired`);
  release();
  // A second acquisition after release also succeeds (no stale refusal).
  acquireSessionGuard(recordPath)();
  if (existsSync(guardPath)) rmSync(guardPath);
}
console.log('PASS M1: session guard acquires with 0644/0664 guard files');
