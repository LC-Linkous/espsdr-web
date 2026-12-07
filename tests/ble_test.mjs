// Phase 3 gate: >=99 % of the synthetic 15 dB fixture decodes, every decoded
// field matches the generator's ground truth, and nothing invalid is ever
// shown as valid.
//   node tests/ble_test.mjs [fixture-base]      (default fixtures/ble_adv_15db)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parseRecording } from '../web/js/record/sigmf.js';
import { decodeBle, whitenBits, crc24, parseAdFields } from '../web/js/decode/ble.js';
import { decodeFrame } from '../web/js/decode/pipeline.js';
import { toPcap, toJson } from '../web/js/decode/export.js';

// ---- unit checks: the spec plumbing ----
// The whitening sequence itself, against the published one for channel 37
// (the bytes every from-scratch BLE advertiser XORs with): 8D D2 57 A1 3D A7 66 B0.
{
  const w = whitenBits(new Array(64).fill(0), 37), bytes = [];
  for (let i = 0; i < 8; i++) { let v = 0; for (let k = 0; k < 8; k++) v |= w[i * 8 + k] << k; bytes.push(v); }
  assert.deepEqual(bytes, [0x8d, 0xd2, 0x57, 0xa1, 0x3d, 0xa7, 0x66, 0xb0], 'channel 37 whitening sequence');
}
// whitening is an XOR stream: applying it twice is the identity
const bits = Uint8Array.from({ length: 64 }, (_, k) => (k * 7) & 1);
const w = whitenBits(bits.slice(), 37);
assert.notDeepEqual(w, bits);
assert.deepEqual(whitenBits(w.slice(), 37), bits);
// CRC-24 is linear with a known check: crc(x) changes when any bit flips
const pdu = Uint8Array.from([0x40, 0x06, 1, 2, 3, 4, 5, 6]);
const c1 = crc24(pdu); pdu[3] ^= 0x10;
assert.notEqual(crc24(pdu), c1);
// AD parsing
const ad = parseAdFields(Uint8Array.from([2, 0x01, 0x06, 5, 0x09, 0x74, 0x65, 0x73, 0x74, 4, 0xff, 0xe5, 0x02, 0x01]));
assert.equal(ad.name, 'test');
assert.equal(ad.company, 'Espressif');

// ---- the gate ----
const base = resolve(dirname(new URL(import.meta.url).pathname), '..',
  process.argv[2] || 'fixtures/ble_adv_15db');
const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(base + '.sigmf')) }]);
const expected = JSON.parse(readFileSync(base + '.expected.json')).packets;
assert.equal(bursts.length, expected.length);

let ok = 0, wrong = 0, det = 0;
const all = [];
bursts.forEach((b, k) => {
  const r = decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz, t: k * 0.05 }, 'ble-adv');
  det += r.detections;
  const e = expected[k];
  for (const p of r.packets) {
    if (!p.crcOk) continue;
    all.push(p);
    const match = p.addr === e.addr && p.type === e.type && p.channel === e.channel
      && (!e.name || p.fields.name === e.name) && (!e.company || p.fields.company === e.company);
    if (match) ok++; else wrong++;
  }
});
assert.equal(wrong, 0, 'a CRC-valid packet must match the ground truth exactly');
assert.ok(det >= bursts.length, `every burst holds a packet; detected ${det}/${bursts.length}`);
assert.ok(ok >= Math.ceil(bursts.length * 0.99), `gate: >=99% decode, got ${ok}/${bursts.length}`);

// per-packet SNR/RSSI: every valid packet carries finite numbers, and the
// measured SNR tracks the fixture's generated in-channel SNR (15 dB) within a
// couple dB — an independent check that the measurement is right.
assert.ok(all.every(p => Number.isFinite(p.snrDb) && Number.isFinite(p.rssiDbfs)), 'every packet has SNR and RSSI');
const meanSnr = all.reduce((a, p) => a + p.snrDb, 0) / all.length;
assert.ok(Math.abs(meanSnr - 15) < 3, `mean SNR should track the 15 dB fixture, got ${meanSnr.toFixed(1)}`);

// a decoder that is off reports nothing
const quiet = decodeFrame({ iq: bursts[0].iq, rateHz: bursts[0].rate, centerHz: bursts[0].centerHz, t: 0 }, 'off');
assert.equal(quiet.packets.length, 0);

// ---- exports hold together ----
const js = JSON.parse(toJson(all));
assert.equal(js.count, all.length);
const { bytes } = toPcap(all, 'ble-adv');
const dv = new DataView(bytes.buffer);
assert.equal(dv.getUint32(0, true), 0xa1b2c3d4);
assert.equal(dv.getUint32(20, true), 251);           // LINKTYPE_BLUETOOTH_LE_LL
// first record: AA in air order, then the PDU, then 3 CRC bytes
assert.deepEqual([...bytes.subarray(40, 44)], [0xd6, 0xbe, 0x89, 0x8e]);
const len0 = dv.getUint32(32, true);
assert.equal(len0, 4 + all[0].raw.length / 2 + 3);

console.log(`ble ok: ${ok}/${bursts.length} decoded, ${det} detections, 0 wrong; pcap ${bytes.length} B`);
