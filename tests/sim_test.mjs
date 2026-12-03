// The simulator is the "Try without hardware" path and CI's stand-in for a
// board: check it still behaves like an S3 burst receiver.
//   node tests/sim_test.mjs
import { SimSdr } from '../web/js/device/sim.js';
import assert from 'node:assert/strict';

const sdr = new SimSdr({ paced: false });
const info = await sdr.connect();
assert.equal(info.identity, 'S3SDR 6 burst 16380');
assert.deepEqual(info.rates, [80e6, 40e6, 16e6]);
assert.deepEqual(info.bandwidth, [14, 62, 1, 0]);

for (const rate of info.rates) {
  const c = await sdr.capture({ rate, fft: 2048 });
  assert.equal(c.iq.length, 2 * 16380, 'a burst is 16 380 samples');
  assert.equal(c.spectrum.length, 2048);
  assert.ok(c.iq.every(v => v >= -1 && v <= 1), 'samples stay in ±1');
  assert.ok(Math.abs(c.captureUs - 16380 / rate * 1e6) <= 1);
}

// The 2.4 GHz band has signals; 5 GHz is quiet noise (no 5 GHz model yet).
// Packets are random, so a single burst can be empty: take the best of five.
const best = async opts => { let b = null; for (let k = 0; k < 5; k++) { const c = await sdr.capture(opts); if (!b || c.peakDb > b.peakDb) b = c; } return b; };
const busy = await best({ frequency: 2442 });
const quiet = await sdr.capture({ frequency: 5500 });
assert.ok(busy.peakDb > quiet.peakDb + 10, `2.4 GHz should out-peak 5 GHz noise (${busy.peakDb.toFixed(0)} vs ${quiet.peakDb.toFixed(0)})`);

// Manual gain far past full scale clips (in at least one of five bursts —
// packets are random); hardware AGC never does.
let clipped = false;
for (let k = 0; k < 5 && !clipped; k++) {
  const hot = await sdr.capture({ frequency: 2437, gainMode: 'MANUAL', gain: 60 });
  clipped = hot.iq.some(v => v <= -1 || v >= 127 / 128);
}
assert.ok(clipped, 'gain 60 on a busy channel should clip within five bursts');
const agc = await sdr.capture({ frequency: 2437, gainMode: 'HARDWARE' });
assert.ok(agc.iq.every(v => Math.abs(v) < 0.95), 'AGC keeps the burst under full scale');

// Narrowing the analog filter sinks the band edges relative to the centre.
const open_ = await sdr.capture({ frequency: 2442, rate: 80e6, bandwidth: 0, fft: 2048 });
const narrow = await sdr.capture({ frequency: 2442, rate: 80e6, bandwidth: 16, fft: 2048 });
const edge = ps => { let s = 0; for (let i = 0; i < 64; i++) s += ps[i] + ps[ps.length - 1 - i]; return s / 128; };
assert.ok(edge(narrow.spectrum) < edge(open_.spectrum) - 6, 'a 16 MHz filter should drop the 80 MHz band edges');

await sdr.disconnect();

// Paced mode models the serial link: an 8-bit burst takes ~164 ms (byte count
// over 2 Mbaud), independent of sample rate — the audit's point.
const paced = new SimSdr(); await paced.connect();
const t0 = Date.now(); await paced.capture({ rate: 80e6, bits: 8 }); const ms80 = Date.now() - t0;
const t1 = Date.now(); await paced.capture({ rate: 16e6, bits: 8 }); const ms16 = Date.now() - t1;
assert.ok(ms80 > 120 && ms80 < 220, `paced 8-bit burst ~164 ms, got ${ms80}`);
assert.ok(Math.abs(ms80 - ms16) < 40, `rate must not change transfer time (${ms80} vs ${ms16} ms)`);
await paced.disconnect();

console.log(`sim ok · paced 8-bit burst ${ms80} ms (${(1000 / ms80).toFixed(1)} bursts/s, like hardware)`);
