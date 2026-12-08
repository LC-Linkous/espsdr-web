// The per-subcarrier view of a Wi-Fi OFDM frame and the "nothing normalised"
// packet export, on the synthetic fixture (whose payloads are real BPSK, QPSK,
// 16-QAM and 64-QAM with pilots).
//   node tests/ofdm_constellation_test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.document = { querySelector: () => null };
const { parseRecording } = await import('../web/js/record/sigmf.js');
const { decodeFrame } = await import('../web/js/decode/pipeline.js');
const { idealPoints, MODULATION } = await import('../web/js/decode/ieee80211g.js');
const { ofdmPoints, packetExport, packetSamples } = await import('../web/js/ui/constellation.js');

// ideal constellations: right sizes, unit average power
for (const [mod, n] of [['BPSK', 2], ['QPSK', 4], ['16-QAM', 16], ['64-QAM', 64]]) {
  const p = idealPoints(mod); assert.equal(p.length, n);
  assert.ok(Math.abs(p.reduce((s, c) => s + c[0] ** 2 + c[1] ** 2, 0) / n - 1) < 1e-9, `${mod} has unit power`);
}
assert.equal(MODULATION[6], 'BPSK'); assert.equal(MODULATION[18], 'QPSK'); assert.equal(MODULATION[36], '16-QAM'); assert.equal(MODULATION[54], '64-QAM');

const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(new URL('../fixtures/wifiofdm_12db.sigmf', import.meta.url))) }]);
const seen = {}; let exported = null;
bursts.forEach((b, seq) => {
  const frame = { seq, iq: b.iq, rate: b.rate, center: b.centerHz / 1e6 };
  for (const p of decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz, t: 0 }, 'wifi-ofdm').packets) {
    p.decoder = 'wifi-ofdm'; p.burst = seq;
    const o = ofdmPoints(frame, p);
    assert.ok(o, `burst ${seq}: the frame is found again`);
    const s = o.sub; (seen[s.modulation] ||= []).push(s.evmDb);
    assert.equal(s.modulation, MODULATION[p.rateMbps]); assert.equal(s.format.name, 'legacy (802.11a/g)');
    assert.ok(s.symbols.length >= 1 && s.symbols.length <= s.symbolsInFrame);
    assert.equal(o.iq.length, s.symbols.length * 96); assert.equal(o.ideal.length, idealPoints(s.modulation).length * 2);
    // sparse constellations at 12 dB: the points sit on the ideal ones (64-QAM cannot at this SNR, by design of the fixture)
    if (s.modulation === 'BPSK' || s.modulation === 'QPSK') assert.ok(s.evmDb < -7, `${s.modulation} error ${s.evmDb.toFixed(1)} dB`);
    if (s.modulation === 'BPSK') { let onI = 0, onQ = 0; for (const y of s.symbols) for (let k = 0; k < 48; k++) { onI += y.eq[2 * k] ** 2; onQ += y.eq[2 * k + 1] ** 2; } assert.ok(onI > 4 * onQ, 'BPSK lies along the I axis'); }
    if (!exported && s.modulation === '16-QAM' && s.symbols.length >= 3) exported = { frame, p, o };
  }
});
assert.deepEqual(Object.keys(seen).sort(), ['16-QAM', '64-QAM', 'BPSK', 'QPSK']);

// ---- the export: every stage, nothing scaled or corrected away ----
const { frame, p, o } = exported, x = packetExport(frame, p, { version: 'test' });
assert.equal(x.kind, 'packet-samples'); assert.equal(x.packet.rateMbps, p.rateMbps); assert.ok(!('raw' in x.packet));
// 1. capture samples are the board's samples, untouched
const c0 = x.capture.firstSample;
for (const k of [0, 1, 200, x.capture.samples.length - 1]) assert.ok(Math.abs(x.capture.samples[k] - frame.iq[2 * c0 + k]) < 1e-6, 'capture samples are exactly what was captured');
assert.equal(x.capture.sampleRateHz, frame.rate); assert.equal(x.capture.fullScale, 1);
// 2. channel samples are not the plot's scaled ones: multiplying by the listed factor gives the plot
const ps = packetSamples(frame, p, Infinity);
const k0 = ps.keptIndex[0] - x.channel.firstSample;
assert.ok(Math.abs(x.channel.samples[2 * k0] * x.gate.plotScale - ps.iq[0]) < 1e-4 && x.gate.plotScale !== 1, 'the scatter is the channel samples times plotScale');
assert.equal(x.gate.keptSamples, ps.kept);
// 3. OFDM: equalised = raw bin / channel estimate, turned by the pilot phase. All three are in the file.
const y = x.ofdm.symbols[1], m = x.ofdm.dataSubcarriers[10], bin = (m + 64) % 64;
const [rr, ri] = [y.rawBins[2 * bin], y.rawBins[2 * bin + 1]], [hr, hi] = [x.ofdm.channelEstimate[2 * bin], x.ofdm.channelEstimate[2 * bin + 1]];
const hm = hr * hr + hi * hi, er = (rr * hr + ri * hi) / hm, ei = (ri * hr - rr * hi) / hm, c = Math.cos(-y.pilotPhaseRad), s = Math.sin(-y.pilotPhaseRad);
assert.ok(Math.abs(er * c - ei * s - y.equalised[20]) < 1e-3 && Math.abs(er * s + ei * c - y.equalised[21]) < 1e-3, 'equalised can be rebuilt from the raw bins, the channel estimate and the pilot phase');
assert.ok(Math.abs(y.equalised[20] * x.ofdm.plotScale - o.iq[96 + 20]) < 1e-4, 'the plotted point is the equalised one times plotScale');
assert.equal(x.ofdm.modulation, '16-QAM'); assert.equal(x.ofdm.idealPoints.length, 16); assert.equal(x.ofdm.symbols[0].rawBins.length, 128);
assert.ok(JSON.stringify(x).length < 3e6);
// a packet that is not OFDM: no ofdm section, the rest still there
assert.equal(ofdmPoints(frame, { ...p, decoder: 'ble-adv' }), null);
console.log(`ofdm constellation ok: ${Object.entries(seen).map(([k, v]) => `${k} ×${v.length} (${Math.max(...v).toFixed(0)} dB worst)`).join(', ')}; export rebuilds every stage`);
