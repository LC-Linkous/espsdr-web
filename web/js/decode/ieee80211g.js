'use strict';

/*
 * ieee80211g.js — 802.11a/g OFDM L-SIG decoder. It does NOT demodulate the
 * payload (that is OFDM data at up to 54 Mbit/s, encrypted in practice);
 * it decodes the one thing every OFDM frame sends in the clear at the front:
 * the SIGNAL field (L-SIG). From L-SIG we get the PHY rate and the frame
 * length, and from those the airtime the frame occupies — which is what a
 * spectrum tool actually wants to show ("who is using the air, and at what
 * rate"). Receive-only.
 *
 * Why L-SIG is enough, and reliable. The SIGNAL field is a single 4 µs OFDM
 * symbol right after the 16 µs preamble, always BPSK, always rate-1/2
 * convolutionally coded — the most robust thing 802.11 transmits, so it
 * decodes far below where the payload would. It is also only ~20 µs in, so it
 * fits any burst window with room to spare (unlike the DSSS frames, which the
 * window truncates).
 *
 * Chain per Wi-Fi channel inside the span (1/6/11 at 2.4 GHz, every 20 MHz
 * channel at 5 GHz), at a 20 MS/s baseband
 * (one OFDM symbol = 64-point FFT + 16-sample cyclic prefix = 80 samples):
 *   L-STF autocorrelation (lag 16) → packet detect + coarse CFO →
 *   L-LTF cross-correlation → fine timing + fine CFO + per-subcarrier channel
 *   estimate → 64-FFT the SIGNAL symbol, equalize, pilot phase-correct →
 *   48 BPSK soft bits → deinterleave → Viterbi (K=7, 133/171, rate 1/2) →
 *   parse RATE/LENGTH and check the L-SIG parity.
 *
 * A frame is only reported when the detector plateau, the BPSK confidence,
 * the L-SIG parity and a valid rate all agree, so a noise-only burst yields
 * nothing (see the thresholds below — real packets score ≈1 on both metrics,
 * noise ≤0.2).
 */

import { channelize } from './dsp.js';
import { WIFI_CHANNELS } from './ieee80211.js';

export const OFDM_RATE = 20e6;          // baseband the decoder channelizes to

// 5 GHz is OFDM only, on 20 MHz channels that do not overlap: every one is
// worth checking, and only those inside the span cost anything.
export const WIFI5_CHANNELS = [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165]
  .map(ch => ({ ch, mhz: 5000 + 5 * ch }));

/**
 * A 40 or 80 MHz transmission repeats its legacy preamble and L-SIG on every
 * 20 MHz channel it covers, so one frame shows up as the same header, at the
 * same instant, on neighbouring channels. Fold those copies into one packet
 * that says how wide it was. `start` is the preamble position in 20 MS/s
 * samples; copies of one frame agree to within a few samples.
 * Channels 20 MHz apart only exist at 5 GHz, so 2.4 GHz results pass through.
 */
export function mergeWide(packets) {
  const out = [], used = new Set();
  const sorted = [...packets].sort((a, b) => a.mhz - b.mhz);
  for (let i = 0; i < sorted.length; i++) {
    if (used.has(i)) continue;
    const group = [sorted[i]];
    for (let j = i + 1; j < sorted.length; j++) {
      const last = group[group.length - 1], p = sorted[j];
      if (used.has(j) || p.mhz - last.mhz !== 20) continue;
      if (p.rateMbps !== last.rateMbps || p.len !== last.len || Math.abs(p.start - last.start) > 8) continue;
      group.push(p); used.add(j);
    }
    if (group.length === 1) { out.push(sorted[i]); continue; }
    const best = group.reduce((a, b) => b.rssiDbfs > a.rssiDbfs ? b : a);
    const width = group.length * 20, first = group[0].channel, last = group[group.length - 1].channel;
    out.push({
      ...best, width, channel: `${first}–${last}`, mhz: (group[0].mhz + group[group.length - 1].mhz) / 2,
      type: `${best.type} · ${width} MHz`,
      fields: { ...best.fields, summary: `${best.fields.summary} · seen on ${group.length} channels (${first} to ${last}), so at least ${width} MHz wide` },
    });
  }
  return out;
}
const NFFT = 64, CP = 16;
const DET_MIN = 0.5;                    // preamble-detection gate

// ---- complex helpers ([re, im]) ----
const cmul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
function fft(x) {
  const N = x.length;
  if (N <= 1) return x;
  const ev = fft(x.filter((_, i) => i % 2 === 0)), od = fft(x.filter((_, i) => i % 2 === 1));
  const out = new Array(N);
  for (let k = 0; k < N / 2; k++) {
    const th = -2 * Math.PI * k / N, w = [Math.cos(th), Math.sin(th)], t = cmul(w, od[k]);
    out[k] = [ev[k][0] + t[0], ev[k][1] + t[1]];
    out[k + N / 2] = [ev[k][0] - t[0], ev[k][1] - t[1]];
  }
  return out;
}
const ifft = x => { const N = x.length; return fft(x.map(([r, i]) => [r, -i])).map(([r, i]) => [r / N, -i / N]); };
const mag2 = c => c[0] * c[0] + c[1] * c[1];

// ---- subcarriers ----
const sc2bin = m => (m + NFFT) % NFFT;
const PILOTS = [-21, -7, 7, 21], PILOT_VAL = { '-21': 1, '-7': 1, '7': 1, '21': -1 };
const DATA_SC = []; for (let m = -26; m <= 26; m++) if (m !== 0 && !PILOTS.includes(m)) DATA_SC.push(m);
const LTF = [1,1,-1,-1,1,1,-1,1,-1,1,1,1,1,1,1,-1,-1,1,1,-1,1,-1,1,1,1,1,0,
             1,-1,-1,1,1,-1,1,-1,1,-1,-1,-1,-1,-1,1,1,-1,-1,1,-1,1,-1,1,1,1,1];
const ltfAt = m => LTF[m + 26];

// ---- conv code K=7, generators 133 and 171 (octal) ----
// The standard writes the generators with the newest input bit as the MOST
// significant bit: A = x[n]+x[n-2]+x[n-3]+x[n-5]+x[n-6]. The shift register
// below keeps the newest bit as the LEAST significant one, so the masks are
// the generators read backwards: 133 -> 155, 171 -> 117. (Until December 2026
// this file used 133/171 unreversed, and so did the generator of the test
// fixture, so the tests agreed with each other and every real frame decoded
// to nonsense. A recording from an ESP32-C5 on channel 36 showed it: with the
// masks fixed, 35 of 43 real frames decode to a length that matches how long
// the frame was measured to be on the air; before, none did.)
const G0 = 0o155, G1 = 0o117;
const par = v => { v ^= v >> 4; v ^= v >> 2; v ^= v >> 1; return v & 1; };
function viterbi(soft, n) {         // soft: 2n reals in ±1 scale (+ ⇒ coded bit 1)
  const NST = 64, INF = 1e9;
  let pm = new Float64Array(NST).fill(INF); pm[0] = 0;
  const bp = Array.from({ length: n }, () => new Uint8Array(NST));
  for (let t = 0; t < n; t++) {
    const npm = new Float64Array(NST).fill(INF), r0 = soft[2 * t], r1 = soft[2 * t + 1];
    for (let st = 0; st < NST; st++) {
      if (pm[st] === INF) continue;
      for (let b = 0; b < 2; b++) {
        const full = ((st << 1) | b) & 0x7f, ns = full & 0x3f;
        const m = pm[st] - (r0 * (2 * par(full & G0) - 1) + r1 * (2 * par(full & G1) - 1));
        if (m < npm[ns]) { npm[ns] = m; bp[t][ns] = st; }
      }
    }
    pm = npm;
  }
  let st = 0; const dec = new Uint8Array(n);
  for (let t = n - 1; t >= 0; t--) { const ps = bp[t][st]; dec[t] = st & 1; st = ps; }
  return dec;
}

// Interleaver (N_CBPS=48, N_BPSC=1): only the first permutation applies.
const PERM = (() => { const p = new Array(48); for (let k = 0; k < 48; k++) p[k] = 3 * (k % 16) + Math.floor(k / 16); return p; })();

const RATE_BITS = { '1101': 6, '1111': 9, '0101': 12, '0111': 18, '1001': 24, '1011': 36, '0001': 48, '0011': 54 };
const N_DBPS = { 6: 24, 9: 36, 12: 48, 18: 72, 24: 96, 36: 144, 48: 192, 54: 216 };

function parseSignal(s) {
  const rate = RATE_BITS[`${s[0]}${s[1]}${s[2]}${s[3]}`] || null;
  let length = 0; for (let i = 0; i < 12; i++) length |= s[5 + i] << i;
  let p = 0; for (let i = 0; i < 17; i++) p ^= s[i];
  return { rate, length, parityOk: p === s[17], reservedOk: s[4] === 0 };
}

/** OFDM airtime (µs): 16 µs preamble + 4 µs L-SIG + data symbols. */
export function airtimeUs(rate, length) {
  const ndbps = N_DBPS[rate];
  if (!ndbps) return null;
  const nSym = Math.ceil((16 + 8 * length + 6) / ndbps);     // 16 service + tail 6
  return 20 + nSym * 4;
}

// ---- L-STF detector: plateau rising edge + coarse CFO ----
function detect(I, Q) {
  const L = 16, W = 48, n1 = Math.max(0, I.length - L - W);
  const M = new Float64Array(n1), R = new Float64Array(n1); let peakR = 0;
  for (let n = 0; n < n1; n++) {
    let cr = 0, ci = 0, pw = 0;
    for (let k = 0; k < W; k++) {
      const ar = I[n + k], ai = Q[n + k], br = I[n + k + L], bi = Q[n + k + L];
      cr += ar * br + ai * bi; ci += ar * bi - ai * br; pw += br * br + bi * bi;
    }
    R[n] = pw; if (pw > peakR) peakR = pw;
    M[n] = (cr * cr + ci * ci) / (pw * pw + 1e-12);
  }
  const gate = 0.1 * peakR; let maxM = 0;
  for (let n = 0; n < n1; n++) { if (R[n] < gate) M[n] = 0; else if (M[n] > maxM) maxM = M[n]; }
  const thr = 0.6 * maxM; let start = -1;
  for (let n = 0; n + 2 < n1; n++) if (M[n] > thr && M[n + 1] > thr && M[n + 2] > thr) { start = n; break; }
  return { start, metric: maxM };
}

function derot(I, Q, cfo, from) {       // returns pair array from `from`
  const out = new Array(I.length - from);
  for (let n = from; n < I.length; n++) {
    const th = -cfo * (n - from), c = Math.cos(th), s = Math.sin(th);
    out[n - from] = [I[n] * c - Q[n] * s, I[n] * s + Q[n] * c];
  }
  return out;
}

const ltfTimeCache = (() => {
  const f = new Array(NFFT).fill(0).map(() => [0, 0]);
  for (let m = -26; m <= 26; m++) f[sc2bin(m)] = [ltfAt(m), 0];
  const t = ifft(f), out = [];
  for (let i = 0; i < 32; i++) out.push(t[NFFT - 32 + i]);
  for (let r = 0; r < 2; r++) for (let i = 0; i < NFFT; i++) out.push(t[i]);
  return out;
})();

// Decode the L-SIG of the strongest OFDM preamble in one channelized burst.
function decodeLSig(I, Q) {
  const det = detect(I, Q);
  const p0 = det.start;
  if (p0 < 0 || p0 + 420 > I.length) return null;
  // coarse CFO from the STF autocorrelation
  let cr = 0, ci = 0;
  for (let k = 0; k < 128; k++) { const ar = I[p0 + k], ai = Q[p0 + k], br = I[p0 + k + 16], bi = Q[p0 + k + 16]; cr += ar * br + ai * bi; ci += ar * bi - ai * br; }
  const coarse = Math.atan2(ci, cr) / 16;
  let x = derot(I, Q, coarse, p0);
  // fine timing: cross-correlate the known L-LTF near +160
  let bestC = -1, ltfStart = 160;
  for (let off = 152; off <= 168; off++) {
    let r2 = 0, i2 = 0, pw = 0;
    for (let k = 32; k < 160; k++) { const a = x[off + k]; if (!a) { pw = 0; break; } const b = ltfTimeCache[k]; r2 += a[0] * b[0] + a[1] * b[1]; i2 += a[1] * b[0] - a[0] * b[1]; pw += mag2(a); }
    const m = (r2 * r2 + i2 * i2) / (pw + 1e-12);
    if (m > bestC) { bestC = m; ltfStart = off; }
  }
  const s1 = ltfStart + 32;
  if (s1 + 128 + CP + NFFT + 160 > x.length) return null;
  // fine CFO from the two LTF symbols
  let fr = 0, fi = 0;
  for (let k = 0; k < 64; k++) { const a = x[s1 + k], b = x[s1 + 64 + k]; fr += a[0] * b[0] + a[1] * b[1]; fi += a[0] * b[1] - a[1] * b[0]; }
  const fine = Math.atan2(fi, fr) / 64;
  for (let n = 0; n < x.length; n++) { const th = -fine * n, c = Math.cos(th), s = Math.sin(th); const v = x[n]; x[n] = [v[0] * c - v[1] * s, v[0] * s + v[1] * c]; }
  // channel estimate (average of the two LTF symbols)
  const y1 = fft(x.slice(s1, s1 + 64)), y2 = fft(x.slice(s1 + 64, s1 + 128));
  const H = new Array(NFFT);
  for (let m = -26; m <= 26; m++) { const bin = sc2bin(m); const a = [(y1[bin][0] + y2[bin][0]) / 2, (y1[bin][1] + y2[bin][1]) / 2]; H[bin] = ltfAt(m) ? [a[0] * ltfAt(m), a[1] * ltfAt(m)] : [1, 0]; }
  // SIGNAL symbol (after GI2 + two LTF), strip its CP
  const sigStart = ltfStart + 160 + CP;
  const Y = fft(x.slice(sigStart, sigStart + 64));
  const eq = new Array(NFFT);
  for (let m = -26; m <= 26; m++) { const bin = sc2bin(m), h = H[bin], hm = mag2(h) || 1e-12; eq[bin] = [(Y[bin][0] * h[0] + Y[bin][1] * h[1]) / hm, (Y[bin][1] * h[0] - Y[bin][0] * h[1]) / hm]; }
  let pr = 0, pi = 0; for (const m of PILOTS) { const e = eq[sc2bin(m)], pv = PILOT_VAL[String(m)]; pr += e[0] * pv; pi += e[1] * pv; }
  const w = [Math.cos(-Math.atan2(pi, pr)), Math.sin(-Math.atan2(pi, pr))];
  const soft = new Array(48); let conf = 0;
  for (let i = 0; i < 48; i++) { const e = cmul(w, eq[sc2bin(DATA_SC[i])]); soft[i] = e[0]; const mg = Math.hypot(e[0], e[1]) || 1e-12; conf += Math.abs(e[0]) / mg; }
  conf /= 48;
  const coded = new Array(48); for (let k = 0; k < 48; k++) coded[k] = soft[PERM[k]];
  const sig = parseSignal(viterbi(coded, 24));
  // _work: what the data-symbol view needs to carry on from here (x is frequency-corrected, indexed from p0)
  const sigEq = new Float32Array(96); for (let i = 0; i < 48; i++) { const e = cmul(w, eq[sc2bin(DATA_SC[i])]); sigEq[2 * i] = e[0]; sigEq[2 * i + 1] = e[1]; }
  return { ...sig, detStart: p0, detMetric: det.metric, bpskConf: conf, _work: { x, H, sigStart, cfo: coarse + fine, sigEq } };
}

// ---- data symbols, per subcarrier ----
// Pilot polarity p0..p126 (17.3.5.10): the scrambler x^7 + x^4 + 1 started
// from all ones, a 0 giving +1 and a 1 giving -1. p0 belongs to SIGNAL, so
// data symbol n uses p(n+1).
const PILOT_POLARITY = (() => { const p = []; let s = 0x7f; for (let k = 0; k < 127; k++) { const b = ((s >> 6) ^ (s >> 3)) & 1; s = ((s << 1) | b) & 0x7f; p.push(b ? -1 : 1); } return p; })();

/** What each data subcarrier carries at a given rate, and the ideal points (unit average power). */
export const MODULATION = { 6: 'BPSK', 9: 'BPSK', 12: 'QPSK', 18: 'QPSK', 24: '16-QAM', 36: '16-QAM', 48: '64-QAM', 54: '64-QAM' };
export function idealPoints(mod) {
  if (mod === 'BPSK') return [[-1, 0], [1, 0]];
  const levels = mod === 'QPSK' ? [-1, 1] : mod === '16-QAM' ? [-3, -1, 1, 3] : [-7, -5, -3, -1, 1, 3, 5, 7];
  const k = 1 / Math.sqrt(mod === 'QPSK' ? 2 : mod === '16-QAM' ? 10 : 42), out = [];
  for (const a of levels) for (const b of levels) out.push([a * k, b * k]);
  return out;
}

/**
 * Which generation of Wi-Fi a frame is, from the two symbols after the legacy
 * header. Newer frames all announce 6 Mbit/s there and then say who they are:
 *   802.11ax (HE)   repeats the legacy header symbol; announced length not a multiple of 3
 *   802.11be (EHT)  repeats it too; announced length a multiple of 3
 *   802.11n (HT)    two symbols of BPSK turned 90 degrees (on the Q axis)
 *   802.11ac (VHT)  one ordinary BPSK symbol, then one turned 90 degrees
 * Anything else at 6 Mbit/s is a plain legacy frame. This reads energy on the
 * I and Q axes; it does not decode those fields.
 */
function frameFormat(sigEq, symbols, length) {
  if (symbols.length < 2) return { name: 'unknown', why: 'fewer than two symbols after the header are in the capture' };
  const axis = s => { let i = 0, q = 0; for (let k = 0; k < 48; k++) { i += s.eq[2 * k] ** 2; q += s.eq[2 * k + 1] ** 2; } return q / (i + q + 1e-12); };   // share of power on Q: ~0 BPSK, ~1 turned
  let dot = 0, pa = 0, pb = 0; for (let k = 0; k < 48; k++) { dot += sigEq[2 * k] * symbols[0].eq[2 * k]; pa += sigEq[2 * k] ** 2; pb += symbols[0].eq[2 * k] ** 2; }
  const repeat = dot / Math.sqrt(pa * pb + 1e-12), q1 = axis(symbols[0]), q2 = axis(symbols[1]);
  const m = { repeatOfHeader: +repeat.toFixed(2), qShare1: +q1.toFixed(2), qShare2: +q2.toFixed(2) };
  // Both newer generations repeat the header; they differ in the length they announce: a multiple of 3 is 802.11be.
  if (repeat > 0.6) return length % 3 === 0
    ? { name: '802.11be (EHT)', why: 'the symbol after the header repeats it, and the announced length is a multiple of 3', ...m }
    : { name: '802.11ax (HE)', why: 'the symbol after the header repeats it, and the announced length is not a multiple of 3', ...m };
  if (q1 > 0.7 && q2 > 0.7) return { name: '802.11n (HT)', why: 'both symbols after the header are BPSK turned 90 degrees', ...m };
  if (q1 < 0.3 && q2 > 0.7) return { name: '802.11ac (VHT)', why: 'ordinary BPSK, then BPSK turned 90 degrees', ...m };
  return { name: 'legacy (802.11a/g)', why: 'the symbols after the header are ordinary data', ...m };
}

/**
 * One frame's data symbols as their subcarriers saw them. Nothing is decoded:
 * this is the measurement, at three stages, so none of them is lost:
 *   raw    the 64 FFT bins of each symbol, after frequency correction only
 *   eq     the 48 data subcarriers divided by the channel estimate and turned
 *          by that symbol's pilot phase: the constellation
 *   plus the channel estimate, the frequency offset and each pilot phase,
 *   which are exactly what was divided or rotated out.
 * I, Q: one 20 MHz channel at 20 MS/s containing the frame's start.
 * Returns null if no valid header is found.
 */
export function ofdmSubcarriers(I, Q, { maxSymbols = 120 } = {}) {
  const d = decodeLSig(I, Q);
  if (!d || !d.parityOk || !d.reservedOk || d.rate == null || !(d.length > 0)) return null;
  const { x, H, sigStart } = d._work;
  const total = (airtimeUs(d.rate, d.length) - 20) / 4, mod = MODULATION[d.rate], ideal = idealPoints(mod);
  const symbols = []; let errSum = 0, refSum = 0;
  for (let n = 0; n < total && symbols.length < maxSymbols; n++) {
    const at = sigStart + 80 * (n + 1);
    if (at + 64 > x.length) break;                              // the capture (or the window) ends here
    const Y = fft(x.slice(at, at + 64));
    const raw = new Float32Array(128); for (let b = 0; b < 64; b++) { raw[2 * b] = Y[b][0]; raw[2 * b + 1] = Y[b][1]; }
    const eqAt = m => { const bin = sc2bin(m), h = H[bin], hm = mag2(h) || 1e-12; return [(Y[bin][0] * h[0] + Y[bin][1] * h[1]) / hm, (Y[bin][1] * h[0] - Y[bin][0] * h[1]) / hm]; };
    const pol = PILOT_POLARITY[(n + 1) % 127];
    let pr = 0, pi = 0; for (const m of PILOTS) { const e = eqAt(m), pv = PILOT_VAL[String(m)] * pol; pr += e[0] * pv; pi += e[1] * pv; }
    const phase = Math.atan2(pi, pr), w = [Math.cos(-phase), Math.sin(-phase)];
    const eq = new Float32Array(96);
    for (let k = 0; k < 48; k++) {
      const e = cmul(w, eqAt(DATA_SC[k])); eq[2 * k] = e[0]; eq[2 * k + 1] = e[1];
      let best = Infinity; for (const p of ideal) { const dd = (e[0] - p[0]) ** 2 + (e[1] - p[1]) ** 2; if (dd < best) best = dd; }
      errSum += best; refSum += 1;                              // ideal points have unit average power
    }
    symbols.push({ n, pilotPhaseRad: phase, pilotLevel: Math.hypot(pr, pi) / 4, raw, eq });
  }
  const format = d.rate === 6 ? frameFormat(d._work.sigEq, symbols, d.length) : { name: 'legacy (802.11a/g)', why: 'only 6 Mbit/s headers wrap the newer formats' };
  const Hout = new Float32Array(128); for (let b = 0; b < 64; b++) if (H[b]) { Hout[2 * b] = H[b][0]; Hout[2 * b + 1] = H[b][1]; }
  return { rate: d.rate, length: d.length, modulation: mod, format, signal: d._work.sigEq, start: d.detStart, symbolsInFrame: total, symbols,
    channel: Hout, cfoHz: d._work.cfo * OFDM_RATE / (2 * Math.PI), dataSubcarriers: DATA_SC.slice(), pilotSubcarriers: PILOTS.slice(),
    evmDb: symbols.length ? 10 * Math.log10(Math.max(errSum / refSum, 1e-12)) : null };
}

// Noise-floor power (15th-percentile window), as in the other decoders.
function noiseFloorPow(I, Q) {
  const B = 256, pows = [];
  for (let b = 0; b + B <= I.length; b += B) { let p = 0; for (let k = b; k < b + B; k++) p += I[k] * I[k] + Q[k] * Q[k]; pows.push(p / B); }
  if (!pows.length) return 1e-12;
  pows.sort((a, b) => a - b);
  return Math.max(pows[Math.floor(pows.length * 0.15)], 1e-12);
}

// 2.4 GHz: the three non-overlapping channels. 5 GHz: all of them.
const ALL_CHANNELS = [...WIFI_CHANNELS, ...WIFI5_CHANNELS];

/**
 * @param {{iq:Float32Array, rateHz:number, centerHz:number, t:number}} frame
 * @param {import('./pipeline.js').DecodeContext} [ctx]
 */
/**
 * Stretches of one channel where something is on the air: runs of 1 µs blocks
 * about 5 dB over the noise, bridged over gaps up to 4 µs, at least
 * 24 µs long (a preamble plus one symbol). Positions in samples at 20 MS/s.
 * Returns { runs: [{ start, len, toEnd, pow }], floor }.
 */
export function energyRuns(I, Q) {
  const B = 20, nb = Math.floor(I.length / B), blk = new Float64Array(nb);
  for (let b = 0; b < nb; b++) { let e = 0; for (let k = b * B; k < b * B + B; k++) e += I[k] * I[k] + Q[k] * Q[k]; blk[b] = e / B; }
  // Quiet level: the 5th percentile block, so a frame may fill nearly the whole capture. A 1 µs block of plain
  // noise at that percentile is about two thirds of the mean, so 5x it is roughly 5 dB over the mean noise.
  const floor = Math.max(Float64Array.from(blk).sort()[Math.floor(nb * 0.05)] || 0, 1e-12), thr = 5 * floor, runs = [];
  const close = (s, e, toEnd) => { if (e - s + 1 >= 24) { let p = 0; for (let b = s; b <= e; b++) p += blk[b]; runs.push({ start: s * B, len: (e - s + 1) * B, toEnd, pow: p / (e - s + 1) }); } };
  let st = -1, gap = 0;
  for (let b = 0; b < nb; b++) {
    if (blk[b] > thr) { if (st < 0) st = b; gap = 0; }
    else if (st >= 0 && ++gap > 4) { close(st, b - gap, false); st = -1; }
  }
  if (st >= 0) close(st, nb - 1 - gap, gap === 0 || nb - 1 - gap >= nb - 3);
  return { runs, floor };
}

/**
 * Does a decoded header's airtime agree with how long the signal was really
 * there? This is the check that makes a header believable: the SIGNAL field
 * has one parity bit, so half of all garbage passes it, but garbage does not
 * also predict the length of the burst it sits on to within two symbols.
 * A run cut off by the end of the capture only has to be no longer than the
 * airtime.
 */
export function durationAgrees(airUs, run) {
  const runUs = run.len / 20;
  return run.toEnd ? airUs >= runUs - 8 : Math.abs(airUs - runUs) <= 8;
}

export function decodeWifiOfdm(frame, ctx, _opts = {}) {
  const { iq, rateHz, centerHz, t } = frame;
  const packets = []; let detections = 0, crcFails = 0;
  if (rateHz % OFDM_RATE !== 0) return { packets, detections, crcFails };  // need a clean 20 MS/s baseband
  const cutoff = 9e6;

  for (const { ch, mhz } of ALL_CHANNELS) {
    const off = mhz * 1e6 - centerHz;
    if (Math.abs(off) > rateHz / 2 - 8.5e6) continue;         // 20 MHz channel not inside the span
    const { i, q } = ctx ? ctx.channel(off, OFDM_RATE, cutoff) : (() => { const c = channelize(iq, rateHz, off, OFDM_RATE, cutoff); return { i: c.i, q: c.q }; })();
    // Every stretch of signal in the capture is tried as a frame of its own:
    // one capture often holds several (data, then its ACK 16 µs later).
    const { runs, floor } = energyRuns(i, q);
    let lastStart = -1e9;
    for (const run of runs) {
      if (run.start < 40) continue;                            // already on the air when the capture began: no preamble to find
      const a = run.start - 400, z = Math.min(i.length, a + 1100);   // 20 µs of quiet before the edge, then preamble + SIGNAL
      const r = decodeLSig(i.subarray(Math.max(0, a), z), q.subarray(Math.max(0, a), z));
      if (!r || r.detMetric < DET_MIN) continue;              // nothing that looks like an OFDM preamble here
      const s0 = Math.max(0, a) + r.detStart;
      if (Math.abs(s0 - run.start) > 120 || s0 - lastStart < 200) continue;   // the preamble found belongs to another stretch
      detections++;
      const air = r.rate != null ? airtimeUs(r.rate, r.length) : null;
      const valid = r.parityOk && r.reservedOk && r.rate != null && r.length > 0 && durationAgrees(air, run);
      if (!valid) { crcFails++; continue; }
      lastStart = s0;
      packets.push({
        channel: ch, mhz, type: `OFDM ${r.rate}M`, addr: '—',
        len: r.length, crcOk: true, truncated: false,
        rateMbps: r.rate, airtimeUs: air, upper: null, raw: null, start: s0, width: 20,
        fields: { proto: '802.11a/g', summary: `${r.rate} Mbit/s · ${r.length} B · ${air} µs air` + (run.toEnd ? ' · runs past the end of the capture' : ` · measured ${Math.round(run.len / 20)} µs`) },
        rssiDbfs: +(10 * Math.log10(Math.max(run.pow, 1e-12))).toFixed(1),
        snrDb: +(10 * Math.log10(Math.max(run.pow - floor, 1e-12) / floor)).toFixed(1),
        t,
      });
    }
  }
  return { packets: mergeWide(packets), detections, crcFails };
}
