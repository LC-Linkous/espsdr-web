// packetSamples: from a wideband burst holding one narrow packet, recover just
// that packet's samples. The synthetic packet is BPSK 2 MHz off the capture
// centre, on for a quarter of the burst, under wideband noise.
//   node tests/constellation_test.mjs
import { packetSamples, packetChannelMHz } from '../web/js/ui/constellation.js';
import assert from 'node:assert/strict';

let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const N = 16380, rate = 16e6, center = 2424, on = [5000, 9000];
const iq = new Float32Array(2 * N);
let sym = 1;
for (let k = 0; k < N; k++) {
  let re = 0.02 * gauss(), im = 0.02 * gauss();
  if (k >= on[0] && k < on[1]) {
    if ((k - on[0]) % 16 === 0) sym = rnd() < 0.5 ? -1 : 1;            // 1 Msym/s BPSK
    const th = 2 * Math.PI * 2e6 / rate * k + 0.7;                       // +2 MHz, arbitrary phase
    re += 0.3 * sym * Math.cos(th); im += 0.3 * sym * Math.sin(th);
  }
  iq[2 * k] = re; iq[2 * k + 1] = im;
}
const frame = { iq, rate, center };
const packet = { decoder: 'ble-adv', channel: 38 };                       // BLE 38 is 2426 MHz: +2 MHz from the centre
assert.equal(packetChannelMHz(packet), 2426);
assert.equal(packetChannelMHz({ decoder: 'wifi-ofdm', channel: 36 }), 5180, '5 GHz channels resolve too');
assert.equal(packetChannelMHz({ decoder: 'wifi-ofdm', channel: '36–40', mhz: 5190 }), 5190, 'a merged frame carries its own centre');
assert.equal(packetChannelMHz({ decoder: 'nope', channel: 1 }), null);

const r = packetSamples(frame, packet);
assert.equal(r.rate, 4e6); assert.equal(r.total, N / 4); assert.equal(r.mhz, 2426);
assert.ok(r.gated, 'the packet was separated from the rest of the capture');
const expectKept = (on[1] - on[0]) / 4;
assert.ok(r.kept > expectKept * 0.85 && r.kept < expectKept * 1.2, `kept ${r.kept} of ~${expectKept} on-air samples`);

// BPSK is two clusters on a line through the origin: nearly all the energy lies along one axis.
let sxx = 0, syy = 0, sxy = 0; const m = r.iq.length / 2;
for (let k = 0; k < m; k++) { const x = r.iq[2 * k], y = r.iq[2 * k + 1]; sxx += x * x; syy += y * y; sxy += x * y; }
const tr = sxx + syy, det = sxx * syy - sxy * sxy, big = tr / 2 + Math.sqrt(tr * tr / 4 - det), small = tr - big;
assert.ok(big / small > 20, `the constellation is a line, not a blob (axis ratio ${(big / small).toFixed(1)})`);
const mags = Array.from({ length: m }, (_, k) => Math.hypot(r.iq[2 * k], r.iq[2 * k + 1])).sort((a, b) => a - b);
assert.ok(mags[Math.floor(m * 0.9)] > 0.7 && mags[Math.floor(m * 0.9)] < 0.9, 'scaled to fill most of the circle');

// The same call on the raw span would have been dominated by noise: 3/4 of the capture is not the packet.
assert.ok(r.kept < r.total * 0.35);
// A capture with nothing on the channel: no gate, the whole channel is shown and said to be ungated.
const quiet = packetSamples({ iq: Float32Array.from({ length: 2 * N }, () => 0.02 * gauss()), rate, center }, packet);
assert.equal(quiet.gated, false); assert.equal(quiet.kept, quiet.total);
assert.equal(packetSamples(frame, { decoder: 'nope' }), null);
assert.equal(packetSamples(null, packet), null);
// A rate the decoder's 4 MS/s does not divide still works, without decimation.
assert.equal(packetSamples({ iq, rate: 10e6, center }, packet).rate, 10e6);
console.log(`constellation ok: ${r.kept} of ${r.total} channel samples kept, axis ratio ${(big / small).toFixed(0)}:1`);
