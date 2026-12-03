// Phase 2 gate: 100 bursts recorded and replayed identically.
// Runs the real recorder on simulator captures, tars, untars, parses, and
// compares every sample bit for bit; then the same through SigmfPlayer.
//   node tests/sigmf_test.mjs
import assert from 'node:assert/strict';
import { SimSdr } from '../web/js/device/sim.js';
import { SigmfRecorder, parseRecording, tar, untar } from '../web/js/record/sigmf.js';
import { SigmfPlayer } from '../web/js/device/player.js';

// -0 and 0 are the same sample; deepEqual would treat them as different
const sameIq = (a, b, msg) => {
  assert.equal(a.length, b.length, msg);
  for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) assert.fail(`${msg}: sample ${j}: ${a[j]} != ${b[j]}`);
};

const sdr = new SimSdr({ paced: false }); await sdr.connect();
const rec = new SigmfRecorder(); rec.onChange = () => {}; rec.start();
const originals = [];
for (let k = 0; k < 100; k++) {
  const cap = await sdr.capture({ frequency: 2402 + (k % 3) * 24, rate: 16e6, fft: 512 });
  originals.push({ iq: cap.iq.slice(), freq: cap.frequency });
  assert.ok(rec.push(cap));
}
rec.stop();
assert.equal(rec.count, 100);
const { name, bytes } = rec.toArchive('gate');
assert.equal(name, 'gate.sigmf');

// tar round-trips
const entries = untar(bytes);
assert.deepEqual(entries.map(e => e.name).sort(), ['gate.sigmf-data', 'gate.sigmf-meta']);

// parse → bit-identical bursts, correct per-burst frequency
const { meta, bursts } = parseRecording([{ name, bytes }]);
assert.equal(meta.global['core:datatype'], 'ci8');
assert.equal(meta.global['core:sample_rate'], 16e6);
assert.equal(bursts.length, 100);
bursts.forEach((b, k) => {
  assert.equal(b.centerHz, originals[k].freq * 1e6);
  sameIq(b.iq, originals[k].iq, `burst ${k} must replay bit-identically`);
});

// the player serves the same bursts in order
const player = new SigmfPlayer([{ name, bytes }]);
await player.connect();
for (let k = 0; k < 100; k++) {
  const cap = await player.capture({ fft: 512 });
  assert.equal(cap.frequency, originals[k].freq);
  sameIq(cap.iq, originals[k].iq, `player burst ${k}`);
}

// a rate change stops the recorder instead of corrupting the file
rec.start();
assert.ok(rec.push(await sdr.capture({ rate: 16e6 })));
assert.equal(rec.push(await sdr.capture({ rate: 80e6 })), false);
assert.equal(rec.recording, false);

// mixed-pair input works too
const pair = untar(tar(entries));
assert.equal(parseRecording(pair).bursts.length, 100);
console.log('sigmf ok: 100 bursts bit-identical through archive and player');

// prepare/commit split (what record-on-decode uses): a prepared burst is not
// in the file until committed, commit order sets sample_start, and a prepared
// burst can be dropped without a trace.
{
  const r = new SigmfRecorder(); r.onChange = () => {}; r.start();
  const mk = f => ({ iq: Float32Array.from({ length: 8 }, () => 0.1), rate: 16e6, bits: 8, frequency: f, captureUs: 1, gain: {} });
  const a = r.prepare(mk(2402)), b = r.prepare(mk(2426)), c = r.prepare(mk(2480));
  assert.equal(r.count, 0, 'prepare appends nothing');
  r.commit(a); r.commit(c);                 // keep a and c, drop b
  assert.equal(r.count, 2);
  const { bytes, name } = r.toArchive('rod');
  const { meta, bursts } = parseRecording([{ name, bytes }]);
  assert.equal(bursts.length, 2);
  assert.deepEqual(meta.captures.map(x => x['core:sample_start']), [0, 4], 'sample_start follows commit order');
  assert.deepEqual(bursts.map(x => x.centerHz / 1e6), [2402, 2480], 'dropped burst left no gap');
  console.log('record-on-decode ok: prepare/commit keeps 2 of 3, no gap');
}
