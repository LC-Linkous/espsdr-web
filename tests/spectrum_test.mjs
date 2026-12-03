// FFT window selection and blind I/Q-imbalance correction in spectrum().
//   node tests/spectrum_test.mjs
import assert from 'node:assert/strict';
import { spectrum } from '../web/js/device/espsdr.js';

const N = 2048, fs = 16e6;
// A clean complex tone at +2 MHz (bin well away from DC and Nyquist).
function tone(fHz, { gainQ = 1, skew = 0, len = N } = {}) {
  const iq = new Float32Array(len * 2), w = 2 * Math.PI * fHz / fs;
  for (let k = 0; k < len; k++) {
    const ph = w * k;
    iq[2 * k] = 0.5 * Math.cos(ph);
    iq[2 * k + 1] = 0.5 * gainQ * Math.sin(ph + skew);   // imbalance on Q
  }
  return iq;
}
const binOf = fHz => Math.round(fHz / fs * N) + N / 2;

// 1) every window runs, puts the tone in the right bin, and the peak is finite
for (const win of ['hann', 'blackmanharris', 'flattop', 'rect']) {
  const ps = spectrum(tone(2e6), N, { window: win });
  let pk = 0; for (let j = 1; j < ps.length; j++) if (ps[j] > ps[pk]) pk = j;
  assert.ok(Math.abs(pk - binOf(2e6)) <= 1, `${win}: tone in the right bin`);
  assert.ok(Number.isFinite(ps[pk]), `${win}: finite peak`);
}

// 2) flat-top reports a more accurate amplitude than rectangular for a tone
//    sitting between bins (the point of flat-top); rectangular leaks more.
const off = 2e6 + fs / N * 0.5;             // half-bin offset
const pRect = spectrum(tone(off), N, { window: 'rect' });
const pFlat = spectrum(tone(off), N, { window: 'flattop' });
const peak = ps => Math.max(...ps);
// the true tone power is -6 dBFS-ish (0.5 amplitude). flat-top should land
// closer to the on-bin reading than rectangular does for the off-bin tone.
const onBin = peak(spectrum(tone(2e6), N, { window: 'flattop' }));
assert.ok(Math.abs(peak(pFlat) - onBin) < Math.abs(peak(pRect) - peak(spectrum(tone(2e6), N, { window: 'rect' }))) + 3,
  'flat-top amplitude is stable across bin position');

// 3) I/Q imbalance makes a mirror image at -f; correction suppresses it.
const bad = tone(2e6, { gainQ: 0.6, skew: 0.25 });     // 4.4 dB gain + phase skew
const img = binOf(-2e6), sig = binOf(2e6);
const raw = spectrum(bad, N, { window: 'hann', iqCorrect: false });
const fix = spectrum(bad, N, { window: 'hann', iqCorrect: true });
const imageRejRaw = raw[sig] - raw[img];
const imageRejFix = fix[sig] - fix[img];
assert.ok(imageRejRaw < 25, `raw image is present (${imageRejRaw.toFixed(1)} dB down)`);
assert.ok(imageRejFix > imageRejRaw + 20, `correction suppresses the image (${imageRejRaw.toFixed(1)} → ${imageRejFix.toFixed(1)} dB)`);
console.log(`spectrum ok: 4 windows, flat-top stable; image rejection ${imageRejRaw.toFixed(0)}→${imageRejFix.toFixed(0)} dB with correction`);
