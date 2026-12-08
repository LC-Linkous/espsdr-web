// The sniffer firmware's frame lines, as the page reads them: parsing,
// recognising the signal source's packets (built from the firmware's own
// vectors), describing other frames, and the tallies.
//   node tests/sniffer_test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseFrameLine, describe, SniffTally } from '../web/js/decode/sniffer.js';

const v = JSON.parse(readFileSync(new URL('../fixtures/xwsrc_vectors.json', import.meta.url), 'utf8'));
const src = readFileSync(new URL('../firmware/sniffer/main/main.c', import.meta.url), 'utf8');
assert.ok(src.includes('"F %c %" PRId64 " %u %d %u %u %u "'), 'the line format this test assumes is the one the firmware prints');

// ---- the signal source's three packets, as the sniffer would print them ----
const z = parseFrameLine(`F Z 1000000 15 -41 200 0 15 ${v.z154_tx_buffer.slice(2)}`);     // the transmit buffer without its length byte
assert.equal(z.kind, 'Z'); assert.equal(z.channel, 15); assert.equal(z.rssiDbm, -41); assert.equal(z.cut, false);
assert.equal(z.source.id, v.record.id & 255); assert.equal(z.source.seq, v.record.seq & 0xffff);
const b = parseFrameLine(`F B 1100000 0 -55 3 1 25 c65544332211${v.ble_adv_data}`);
assert.equal(b.source.kind, 'ble'); assert.equal(b.source.id, v.record.id); assert.equal(b.source.seq, v.record.seq); assert.equal(b.channel, null);
const w = parseFrameLine(`F W 1200000 6 -38 0 0 40 ${v.wifi_frame}`);
assert.equal(w.source.kind, 'wifi'); assert.equal(w.source.id, v.record.id); assert.equal(w.cut, true, '36 of 40 bytes: the checksum is not included');
assert.match(describe(w).what, /signal source 4660, packet/);

// ---- other people's frames ----
const beacon = parseFrameLine('F W 5 11 -70 0 0 200 80000000ffffffffffff0a0b0c0d0e0f0a0b0c0d0e0f0000');
assert.equal(beacon.source, null); assert.deepEqual(describe(beacon), { what: 'beacon', from: '0a:0b:0c:0d:0e:0f' });
assert.equal(describe(parseFrameLine('F W 5 11 -70 0 0 14 d4000000aabbccddeeff')).what, 'ACK');
assert.equal(describe(parseFrameLine('F W 5 11 -70 0 0 14 d4000000aabbccddeeff')).from, null, 'an ACK names no sender');
const adv = parseFrameLine('F B 9 0 -80 0 0 9 0102030405c0020106');
assert.deepEqual(describe(adv), { what: 'ADV_IND', from: 'c0:05:04:03:02:01' });
assert.equal(describe(parseFrameLine('F Z 9 20 -60 180 0 12 4188013412ffff0100aa')).what, 'data, PAN 1234');

// ---- lines that are not frames ----
for (const bad of ['OK BLE', 'F X 1 1 1 1 1 1 00', 'F W 1 1 -1 0 0 3 0g', 'F W 1 1 -1 0 0 3 000', '']) assert.equal(parseFrameLine(bad), null, JSON.stringify(bad));

// ---- tallies: counts only ----
const t = new SniffTally();
for (const f of [z, b, w, beacon, adv]) t.add(f);
for (let k = 1; k <= 8; k += 2) t.add(parseFrameLine(`F Z ${2000000 + k} 15 ${-40 - k} 200 0 15 0108ef5857ffff5834${((0xcdef + k) & 255).toString(16).padStart(2, '0')}${((0xcdef + k) >> 8).toString(16)}fc0f`));
const s = t.summary();
assert.equal(s.frames, 9); assert.deepEqual(s.byKind, { W: 2, B: 2, Z: 5 }); assert.equal(s.otherSenders, 2);
const zs = s.sources.find(x => x.kind === '802.15.4');
assert.equal(zs.packets, 5); assert.equal(zs.seen, 5); assert.equal(zs.span, 8, 'sequence numbers 0, 1, 3, 5, 7 after the first'); assert.equal(zs.share, 0.625);
assert.equal(zs.medianRssiDbm, -43); assert.equal(zs.sentPowerDbm, -4); assert.deepEqual(zs.byChannel, { 15: 5 });
assert.ok(!JSON.stringify(s).includes('0a:0b'), 'no addresses in the summary');
console.log('sniffer_test: frame lines parse, source packets are recognised from the firmware\'s own bytes, tallies hold counts only');
