// Phase 6 gate: the 802.11a/g OFDM L-SIG decoder on the committed 12 dB
// fixture (independent Python synth). L-SIG parity holds for ≥90% of detected
// OFDM packets, decoded rate + length + airtime match ground truth, and a
// noise-only burst yields nothing.
//   node tests/wifiofdm_test.mjs [fixture-base]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parseRecording } from '../web/js/record/sigmf.js';
import { airtimeUs, WIFI5_CHANNELS, mergeWide } from '../web/js/decode/ieee80211g.js';
import { channelize } from '../web/js/decode/dsp.js';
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

// --- 5 GHz: the same frames, presented as if the capture were centred on a 5 GHz channel ---
{
  const b = bursts[0], e = expected[0];
  const chMHz = { 1: 2412, 6: 2437, 11: 2462 }[e.channel];
  const at5 = decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz - chMHz * 1e6 + 5180e6, t: 0 }, 'wifi-ofdm');
  assert.equal(at5.packets.length, 1, 'a frame on a 5 GHz channel is decoded');
  assert.equal(at5.packets[0].channel, 36); assert.equal(at5.packets[0].mhz, 5180);
  assert.equal(at5.packets[0].rateMbps, e.rate); assert.equal(at5.packets[0].len, e.length);
  assert.equal(at5.packets[0].width, 20);
  assert.equal(WIFI5_CHANNELS.length, 25); assert.deepEqual(WIFI5_CHANNELS[0], { ch: 36, mhz: 5180 }); assert.deepEqual(WIFI5_CHANNELS.at(-1), { ch: 165, mhz: 5825 });

  // --- a 40 MHz frame: the same 20 MHz preamble on two neighbouring channels at once ---
  // Build it from the fixture: bring the frame to 40 MS/s, then place one copy 10 MHz
  // below the centre and one 10 MHz above, as a 40 MHz transmitter's legacy header is.
  const base20 = channelize(b.iq, b.rate, chMHz * 1e6 - b.centerHz, 20e6, 9e6);          // the frame alone, at baseband
  const n = base20.i.length, up = new Float32Array(n * 4);
  const taps = Array.from({ length: 31 }, (_, k) => { const x = (k - 15) / 2; return (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * (0.54 - 0.46 * Math.cos(2 * Math.PI * k / 30)); });
  for (let m = 0; m < 2 * n; m++) {                       // interpolate by 2 (zero-stuff + windowed sinc)
    let re = 0, im = 0;
    for (let k = 0; k < 31; k++) { const src = m - k + 15; if (src < 0 || src >= 2 * n || src % 2) continue; re += base20.i[src / 2] * taps[k]; im += base20.q[src / 2] * taps[k]; }
    for (const sign of [-1, 1]) {                         // copies at -10 and +10 MHz of a 40 MS/s capture
      const th = sign * 2 * Math.PI * 10e6 / 40e6 * m, c = Math.cos(th), sn = Math.sin(th);
      up[2 * m] += (re * c - im * sn) * 0.5; up[2 * m + 1] += (re * sn + im * c) * 0.5;
    }
  }
  const wide = decodeFrame({ iq: up, rateHz: 40e6, centerHz: 5190e6, t: 0 }, 'wifi-ofdm');
  assert.equal(wide.packets.length, 1, 'two copies of one header on channels 36 and 40 are one frame');
  assert.equal(wide.packets[0].width, 40); assert.equal(wide.packets[0].channel, '36–40');
  assert.equal(wide.packets[0].rateMbps, e.rate); assert.equal(wide.packets[0].len, e.length);
  assert.match(wide.packets[0].type, / · 40 MHz$/);
}

// --- mergeWide on its own: what does and does not count as one frame ---
{
  const pk = (channel, mhz, over = {}) => ({ channel, mhz, type: 'OFDM 24M', rateMbps: 24, len: 300, start: 500, rssiDbfs: -30, width: 20, fields: { summary: 's' }, ...over });
  const four = mergeWide([pk(48, 5240), pk(36, 5180, { rssiDbfs: -20 }), pk(44, 5220, { start: 503 }), pk(40, 5200)]);
  assert.equal(four.length, 1); assert.equal(four[0].width, 80); assert.equal(four[0].channel, '36–48'); assert.equal(four[0].rssiDbfs, -20, 'the strongest copy is kept');
  assert.equal(mergeWide([pk(36, 5180), pk(40, 5200, { len: 301 })]).length, 2, 'different length: two frames');
  assert.equal(mergeWide([pk(36, 5180), pk(40, 5200, { start: 900 })]).length, 2, 'different instant: two frames');
  assert.equal(mergeWide([pk(36, 5180), pk(44, 5220)]).length, 2, 'not neighbours: two frames');
  assert.equal(mergeWide([pk(1, 2412), pk(6, 2437)]).length, 2, '2.4 GHz channels are 25 MHz apart and never merge');
  assert.deepEqual(mergeWide([]), []);
}

console.log(`wifi-ofdm ok: ${detected} detected, parity ${parityOk}/${detected}, rate+len+airtime ${rateLenOk}/${bursts.length}, 0 wrong, 0 on silence`);
