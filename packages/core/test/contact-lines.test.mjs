// Pure unit test for list_contacts line rendering (dist/contacts.js): every
// contact renders as its display name, its address name@<principal CID> and
// its actor type. No root/role tag exists any more.
import { buildContactLines, contactAddress } from '../dist/contacts.js';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log('  ✓', m)) : (fail++, console.log('  ✗ FAIL:', m)); };

const A = 'A'.repeat(64);
const B = 'B'.repeat(64);

const lines = buildContactLines([
  { name: 'Planner', principalCid: A, remoteName: 'planner', remoteType: 'agent' },
  { name: 'Messenger', principalCid: B, remoteName: 'messenger', remoteType: 'application' },
  { name: 'Bot', principalCid: B, remoteName: 'bot', remoteType: 'printer' },
]);

ok(lines.length === 3, 'one line per contact');
ok(lines[0] === `• Planner — planner@${A} (agent)`, 'display name, address and type');
ok(lines[1] === `• Messenger — messenger@${B} (application)`, 'application type renders verbatim');
ok(lines[2] === `• Bot — bot@${B} (printer)`, 'a non-standard type renders verbatim');
ok(lines[1] !== lines[2] && lines[1].includes(B) && lines[2].includes(B), 'two identities of one principal stay distinct');
ok(!lines.some((l) => /role|root|DUPLICATE|restore/i.test(l)), 'no root tag, duplicate or restore markers');
ok(contactAddress({ principalCid: A, remoteName: 'x@y' }) === `x@y@${A}`, 'address is name@cid (parsed on the last @)');

console.log(`\ncontact-lines: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
