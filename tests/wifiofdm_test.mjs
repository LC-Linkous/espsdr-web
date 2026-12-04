// Phase 6 gate: the 802.11a/g OFDM L-SIG decoder on the committed 12 dB
// fixture (independent Python synth). L-SIG parity holds for ≥90% of detected
// OFDM packets, decoded rate + length + airtime match ground truth, and a
// noise-only burst yields nothing.
//   node tests/wifiofdm_test.mjs [fixture-base]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parseRecording } from '../web/js/record/sigmf.js';
import { airtimeUs } from '../web/js/decode/ieee80211g.js';
import { decodeFrame } from '../web/js/decode/pipeline.js';

// --- unit checks ---
// airtime: a 6 Mbit/s, 100-byte frame → 16+8·100+6 = 822 bits / 24 N_DBPS =
// 35 symbols → 20 + 35·4 = 160 µs. 54 Mbit/s is much shorter.
assert.equal(airtimeUs(6, 100), 160, '6 Mbit/s 100 B airtime');
assert.ok(airtimeUs(54, 100) < airtimeUs(6, 100), 'faster rate → less airtime');
assert.equal(airtimeUs(999, 100), null, 'unknown rate → no airtime');

// --- the gate ---
const base = resolve(dirname(new URL(import.meta.url).pathname), '..', process.argv[2] || 'fixtures/wifiofdm_12db');
const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(base + '.sigmf')) }]);
const expected = JSON.parse(readFileSync(base + '.expected.json')).packets;
assert.equal(bursts.length, expected.length);

let detected = 0, parityOk = 0, rateLenOk = 0, wrong = 0, noisePackets = 0;
const all = [];
bursts.forEach((b, k) => {
  const r = decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz, t: k * 0.05 }, 'wifi-ofdm');
  detected += r.detections;
  const e = expected[k];
  const p = r.packets.find(p => p.channel === e.channel) || r.packets[0];
  if (p) {
    all.push(p);
    parityOk++;                                           // only parity-valid packets are emitted
    if (p.rateMbps === e.rate && p.len === e.length && p.airtimeUs === e.airtime_us && p.airtimeUs === airtimeUs(e.rate, e.length)) rateLenOk++;
    else wrong++;
  }
});

// Gate wording from the roadmap: L-SIG parity ≥90% of detected OFDM packets.
assert.ok(detected >= bursts.length * 0.95, `most frames detected: ${detected}/${bursts.length}`);
assert.ok(parityOk >= Math.ceil(detected * 0.90), `L-SIG parity on ≥90% of detected: ${parityOk}/${detected}`);
assert.equal(wrong, 0, 'an emitted frame must match ground truth (rate + length + airtime) exactly');
assert.ok(rateLenOk >= Math.ceil(bursts.length * 0.90), `rate+length+airtime correct: ${rateLenOk}/${bursts.length}`);
assert.ok(all.every(p => p.crcOk && !p.truncated), 'emitted frames are marked valid');
assert.ok(all.every(p => Number.isFinite(p.snrDb) && Number.isFinite(p.rssiDbfs)), 'every frame has SNR/RSSI');
assert.ok(all.every(p => p.decoder === 'wifi-ofdm'), 'engine tags the decoder id');

// a pure-noise burst (reuse the first burst's rate/center but zero IQ) → nothing
const zero = decodeFrame({ iq: new Float32Array(bursts[0].iq.length), rateHz: bursts[0].rate, centerHz: bursts[0].centerHz, t: 0 }, 'wifi-ofdm');
noisePackets = zero.packets.length;
assert.equal(noisePackets, 0, 'silent burst yields no OFDM packet');

console.log(`wifi-ofdm ok: ${detected} detected, parity ${parityOk}/${detected}, rate+len+airtime ${rateLenOk}/${bursts.length}, 0 wrong, 0 on silence`);
