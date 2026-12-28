// Pure unit test for list_contacts line rendering (dist/contacts.js): every
// contact renders as its label, its address and its actor type, plus how it
// introduced itself when I call it something else, and its bio.
import { buildContactLines } from '../dist/contacts.js';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log('  ✓', m)) : (fail++, console.log('  ✗ FAIL:', m)); };

const address = (id, cid) => `${id.repeat(32)}@${cid.repeat(64)}`;
const row = (over) => ({ name: 'Planner', introducedAs: 'Planner', principalName: 'vitaly@macbook', type: 'agent', bio: '', address: address('1', 'A'), ...over });

const lines = buildContactLines([
  row({}),
  row({ address: address('2', 'B'), principalName: 'alice@laptop' }),
  row({ name: 'My helper', type: 'printer', address: address('3', 'B'), bio: 'Plans\n  work.' }),
  row({ name: 'x@y', introducedAs: 'x@y', bio: 'é'.repeat(5000) }),
]);

ok(lines.length === 4, 'one entry per contact');
ok(lines[0] === `• Planner @ vitaly@macbook — ${address('1', 'A')} (agent)`, 'label, address and type; an empty bio adds nothing');
ok(lines[1].startsWith('• Planner @ alice@laptop') && lines[1].includes(address('2', 'B')), 'two contacts with one name keep it and differ by address');
ok(lines[2] === `• My helper @ vitaly@macbook — ${address('3', 'B')} (printer), introduced as "Planner"\n    Bio: Plans work.`, 'my own name, the introduced name and the bio');
ok(lines[3].includes('x@y @ vitaly@macbook') && lines[3].length < 420, 'a name with @ works and a long bio is shortened');

console.log(`\ncontact-lines: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
