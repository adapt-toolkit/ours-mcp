import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { ApplicationIdentityStore, filterApplicationIdentities } from '../dist/application-identities.js';

const id = (name) => createHash('sha256').update(name).digest('hex').slice(0, 32);
const ids = (...names) => names.map(id).sort();
const root = mkdtempSync(join(tmpdir(), 'ours-mcp-identities-'));
const path = join(root, 'nested', 'config.json');
const alpha = new ApplicationIdentityStore(join(root, 'daemon-a'), { path });
const beta = new ApplicationIdentityStore(join(root, 'daemon-b'), { path });

assert.deepEqual(await alpha.list(), [], 'a fresh install does not seed daemon-global identities');
await alpha.add(id('Zed'));
await alpha.add(id('Alice'));
await alpha.add(id('Alice'));
await beta.add(id('Bob'));
assert.deepEqual(await alpha.list(), ids('Alice', 'Zed'));
assert.deepEqual(await beta.list(), ids('Bob'), 'identity lists are scoped by selected daemon state directory');
assert.deepEqual(
  await filterApplicationIdentities(alpha, [{ id: id('daemon-only'), name: 'daemon-only' }, { id: id('Zed'), name: 'renamed since' }]),
  [{ id: id('Zed'), name: 'renamed since' }],
  'the notification watch filter selects only the client bookkeeping agent IDs',
);

await alpha.remove(id('missing'));
await alpha.remove(id('Alice'));
assert.deepEqual(await alpha.list(), ids('Zed'), 'remove is idempotent and preserves other identities');
await assert.rejects(alpha.add('Zed'), /by agent ID/, 'a name is not an identity here');
assert.equal(statSync(path).mode & 0o777, 0o600, 'application config is private');
assert.doesNotMatch(readFileSync(path, 'utf8'), /\.tmp/, 'the committed file is complete JSON, not a temp path');

writeFileSync(path, JSON.stringify({ version: 2, daemons: {} }));
await assert.rejects(alpha.list(), /Unsupported ours-mcp application identity config version/);
chmodSync(path, 0o600);

console.log('application-identities: all passed');

const oldPath = join(root, 'old-version-one.json');
writeFileSync(oldPath, JSON.stringify({ version: 1, daemons: { [join(root, 'legacy')]: { identities: ['Legacy'] } } }), { mode: 0o600 });
const firstInstance = '6d1e0b1a-cba2-4d33-9389-7d1787ea325f';
const secondInstance = '72b7c2d2-b9ce-4e35-9f38-a1f6ab8ce2aa';
const first = new ApplicationIdentityStore({ instanceId: firstInstance }, { path: oldPath });
const second = new ApplicationIdentityStore({ instanceId: secondInstance }, { path: oldPath });
assert.deepEqual(await first.list(), [], 'old version-1 daemon rows remain readable without an instances map');
await first.add(id('External-Alice'));
await second.add(id('External-Bob'));
await first.remove(id('External-Alice'));
assert.deepEqual(await first.list(), [], 'instance identity removal affects only that instance');
assert.deepEqual(await second.list(), ids('External-Bob'), 'instance UUIDs retain independent identity lists');
const migrated = JSON.parse(readFileSync(oldPath, 'utf8'));
assert.deepEqual(migrated.daemons[join(root, 'legacy')].identities, ['Legacy'], 'instance edits do not alter legacy daemon rows');
assert.ok(Object.hasOwn(migrated.instances, secondInstance), 'instance UUID is used as a data key without path resolution');
console.log('application-identities external instances: passed');
