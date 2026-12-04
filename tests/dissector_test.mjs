// Zigbee NWK and Thread 6LoWPAN dissectors on crafted MAC payloads.
//   node tests/dissector_test.mjs
import assert from 'node:assert/strict';
import { dissectZigbeeNwk } from '../web/js/decode/zigbee.js';
import { dissect6LoWPAN } from '../web/js/decode/thread.js';

// Zigbee NWK data: FC=0x0208 (type data, version 2, security), dst 0x1234, src 0x5678, radius 30, seq 7
const znwk = [0x08, 0x02, 0x34, 0x12, 0x78, 0x56, 30, 7, 0xaa, 0xbb];
const z = dissectZigbeeNwk(znwk);
assert.ok(z, 'Zigbee NWK recognised');
assert.equal(z.proto, 'Zigbee');
assert.equal(z.dst, '0x1234'); assert.equal(z.src, '0x5678');
assert.equal(z.radius, 30); assert.equal(z.nwkSeq, 7);
assert.equal(z.security, true); assert.equal(z.nwkType, 'data');

// wrong protocol version is rejected (not Zigbee PRO)
assert.equal(dissectZigbeeNwk([0x00, 0x00, 1, 2, 3, 4, 5, 6]), null);
assert.equal(dissectZigbeeNwk([0x08]), null, 'too short');

// Thread 6LoWPAN: IPHC (0x6x), mesh header (0x8x), uncompressed (0x41), fragment
assert.equal(dissect6LoWPAN([0x6b, 0x00]).dispatch, 'IPHC compressed IPv6');
assert.equal(dissect6LoWPAN([0x41]).dispatch, 'Uncompressed IPv6');
const mesh = dissect6LoWPAN([0xba, 0x3c]);
assert.equal(mesh.dispatch, 'Mesh header'); assert.equal(mesh.hopsLeft, 0xa);
assert.equal(dissect6LoWPAN([0xc3, 0, 0]).dispatch, 'Fragment (first)');
assert.equal(dissect6LoWPAN([0x00]), null, 'unknown dispatch');
assert.equal(dissect6LoWPAN([]), null);

// the two barely overlap: a Zigbee FC byte (~0x08) is not a 6LoWPAN dispatch,
// and a 6LoWPAN IPHC byte (0x6b) is not Zigbee PRO (version nibble != 2)
assert.equal(dissect6LoWPAN([0x08, 0x02, 0, 0, 0, 0, 0, 0]), null);
assert.equal(dissectZigbeeNwk([0x6b, 0, 0, 0, 0, 0, 0, 0]), null);

console.log('dissectors ok: Zigbee NWK + Thread 6LoWPAN parsed, no cross-match');
