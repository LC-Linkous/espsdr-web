'use strict';

/*
 * dsp.js — the few DSP steps every burst decoder shares.
 *
 * channelize(): mix a sub-channel of the wide capture down to baseband and
 * decimate it to a rate the demodulator likes (4 MS/s for BLE). Mixing is a
 * phasor recurrence; the decimating FIR is a Kaiser-windowed sinc computed
 * only at output points, so an 80 MS/s burst costs well under a million
 * multiplies per channel.
 *
 * fmDemod(): per-sample frequency (rad/sample) via the conjugate-product
 * discriminator. A GFSK bit slicer works on its sign against a local mean,
 * which also absorbs carrier frequency offset.
 */

const tapsCache = new Map();

/** Kaiser-windowed low-pass, cutoff as a fraction of the input rate. */
export function lowpassTaps(cutoff, n, beta = 6) {
  const key = `${cutoff}|${n}|${beta}`;
  if (tapsCache.has(key)) return tapsCache.get(key);
  const i0 = x => {                      // modified Bessel I0
    let s = 1, t = 1;
    for (let k = 1; k < 25; k++) { t *= (x / (2 * k)) ** 2; s += t; }
    return s;
  };
  const taps = new Float32Array(n), m = (n - 1) / 2;
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const x = k - m;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = i0(beta * Math.sqrt(1 - (x / m) ** 2)) / i0(beta);
    taps[k] = sinc * w; sum += taps[k];
  }
  for (let k = 0; k < n; k++) taps[k] /= sum;
  tapsCache.set(key, taps);
  return taps;
}

/**
 * Mix iq (interleaved Float32, sample rate `rate`) by -offsetHz and decimate
 * to outRate. Returns {i, q, rate} as separate Float32Arrays.
 * rate must be an integer multiple of outRate.
 */
export function channelize(iq, rate, offsetHz, outRate, cutoffHz = 0.65e6) {
  const dec = Math.round(rate / outRate);
  if (Math.abs(rate / outRate - dec) > 1e-6) throw new Error(`rate ${rate} is not a multiple of ${outRate}`);
  const n = iq.length / 2;

  // mix to baseband
  const mi = new Float32Array(n), mq = new Float32Array(n);
  const w = -2 * Math.PI * offsetHz / rate;
  const cr = Math.cos(w), ci = Math.sin(w);
  let re = 1, im = 0;
  for (let j = 0; j < n; j++) {
    const a = iq[2 * j], b = iq[2 * j + 1];
    mi[j] = a * re - b * im;
    mq[j] = a * im + b * re;
    const r2 = re * cr - im * ci; im = re * ci + im * cr; re = r2;
    if ((j & 1023) === 1023) { const g = 1 / Math.hypot(re, im); re *= g; im *= g; }
  }

  // FIR decimate. Default cutoff 0.65 MHz ≈ the 99% bandwidth of 1 Msym/s
  // GFSK (BLE) — wider lets in noise that pushes the discriminator over the
  // FM threshold. Wideband PHYs (802.15.4 is ~2 MHz) pass a larger cutoffHz.
  const cutoff = cutoffHz / rate;
  const taps = lowpassTaps(cutoff, Math.min(401, Math.round(3.2 / cutoff) | 1));
  const half = (taps.length - 1) >> 1;
  const outN = Math.floor(n / dec);
  const oi = new Float32Array(outN), oq = new Float32Array(outN);
  for (let k = 0; k < outN; k++) {
    const c = k * dec;
    let si = 0, sq = 0;
    const a = Math.max(0, c - half), b = Math.min(n - 1, c + half);
    for (let j = a; j <= b; j++) { const t = taps[j - c + half]; si += mi[j] * t; sq += mq[j] * t; }
    oi[k] = si; oq[k] = sq;
  }
  return { i: oi, q: oq, rate: outRate };
}

/** Frequency discriminator: d[k] = angle(x[k] · conj(x[k-1])), rad/sample. */
export function fmDemod(i, q) {
  const n = i.length, d = new Float32Array(n);
  for (let k = 1; k < n; k++) {
    d[k] = Math.atan2(i[k - 1] * q[k] - q[k - 1] * i[k], i[k - 1] * i[k] + q[k - 1] * q[k]);
  }
  d[0] = d[1] || 0;
  return d;
}

/** Mean of d over [a, b). */
export function mean(d, a, b) {
  let s = 0; for (let k = a; k < b; k++) s += d[k];
  return s / (b - a);
}
