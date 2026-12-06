// BurstStore: recent captures fall off a ring, captures that decoded are kept
// longer, and a kept burst survives until enough newer ones push it out.
//   node tests/bursts_test.mjs
import { BurstStore } from '../web/js/ui/bursts.js';
import assert from 'node:assert/strict';

const s = new BurstStore({ recent: 4, kept: 3 });
const f = seq => ({ seq, iq: new Float32Array(2), bins: new Float32Array(1) });
for (let i = 0; i < 4; i++) s.add(f(i));
assert.ok(s.has(0) && s.has(3));
assert.equal(s.keep(1).seq, 1, 'a capture that decoded is promoted');
for (let i = 4; i < 10; i++) s.add(f(i));
assert.ok(!s.has(0) && !s.has(2) && !s.has(5), 'undecided captures fall off the ring');
assert.ok(s.has(1), 'the kept one outlives the ring');
assert.equal(s.get(1).seq, 1);
assert.equal(s.keep(0), null, 'a capture that has gone cannot be kept');
assert.equal(s.get(99), null);

// The kept set evicts its oldest; asking for a burst again makes it the newest.
s.keep(7); s.keep(8);                 // kept: 1, 7, 8
s.keep(1);                            // kept: 7, 8, 1
s.keep(9);                            // kept: 8, 1, 9  (7 evicted)
assert.ok(!s.has(7) && s.has(8) && s.has(1) && s.has(9));
assert.ok(s.size <= 4 + 3);
s.clear(); assert.equal(s.size, 0); assert.ok(!s.has(1));
console.log('bursts ok: ring of recent captures, decoded ones kept, oldest evicted');
