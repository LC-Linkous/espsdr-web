// Phase 4 gate: the 802.15.4 O-QPSK/DSSS decoder on the committed 15 dB
// fixture (independent Python synth). >=99% decoded, every field matches
// ground truth, nothing invalid shown as valid.
//   node tests/ieee802154_test.mjs [fixture-base]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parseRecording } from '../web/js/record/sigmf.js';
import { decode802154, fcs154, CHIP_SEQ } from '../web/js/decode/ieee802154.js';
import { decodeFrame } from '../web/js/decode/pipeline.js';

// --- unit checks ---
// PN table structure: near-orthogonal (max cross-correlation <= 16 of 32)
let maxCross = 0;
for (let a = 0; a < 16; a++) for (let b = 0; b < 16; b++) if (a !== b) {
  let c = 0; for (let k = 0; k < 32; k++) c += CHIP_SEQ[a][k] === CHIP_SEQ[b][k] ? 1 : -1;
  maxCross = Math.max(maxCross, Math.abs(c));
}
assert.ok(maxCross <= 16, `PN sequences near-orthogonal, max cross ${maxCross}`);
// FCS: a known MAC frame + its FCS validates to zero residue
const f = [0x61, 0x88, 0x2a, 0xcd, 0xab, 0xff, 0xff, 0x34, 0x12];
const c = fcs154(f); assert.ok(fcs154([...f, c & 0xff, c >> 8]) === 0, 'appending the FCS gives zero residue');

// --- the gate ---
const base = resolve(dirname(new URL(import.meta.url).pathname), '..', process.argv[2] || 'fixtures/ieee802154_15db');
const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(base + '.sigmf')) }]);
const expected = JSON.parse(readFileSync(base + '.expected.json')).packets;
assert.equal(bursts.length, expected.length);

let ok = 0, wrong = 0, det = 0;
const all = [];
bursts.forEach((b, k) => {
  const r = decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz, t: k * 0.05 }, 'ieee802154');
  det += r.detections;
  const e = expected[k];
  for (const p of r.packets) {
    if (!p.crcOk) continue;
    all.push(p);
    const match = p.raw === e.raw && p.channel === e.channel && p.dest === e.dest && p.src === e.src
      && p.destPan === e.destPan && p.seq === e.seq && p.type === e.type;
    if (match) ok++; else wrong++;
  }
});
assert.equal(wrong, 0, 'a valid frame must match ground truth exactly');
assert.ok(ok >= Math.ceil(bursts.length * 0.99), `gate: >=99% decode, got ${ok}/${bursts.length}`);
assert.ok(all.every(p => Number.isFinite(p.snrDb) && Number.isFinite(p.rssiDbfs)), 'every frame has SNR/RSSI');

// off → nothing; the engine tags the decoder id
assert.equal(decodeFrame({ iq: bursts[0].iq, rateHz: bursts[0].rate, centerHz: bursts[0].centerHz, t: 0 }, 'off').packets.length, 0);
assert.ok(decodeFrame({ iq: bursts[0].iq, rateHz: bursts[0].rate, centerHz: bursts[0].centerHz, t: 0 }, 'ieee802154').packets.every(p => p.decoder === 'ieee802154'));

console.log(`ieee802154 ok: ${ok}/${bursts.length} decoded, ${det} detections, 0 wrong; PN max-cross ${maxCross}`);
