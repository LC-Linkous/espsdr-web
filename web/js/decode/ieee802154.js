'use strict';

/*
 * ieee802154.js — IEEE 802.15.4 (2.4 GHz O-QPSK) decoder: the PHY that Zigbee
 * and Thread ride on. One burst in, zero or more MAC frames out.
 *
 * PHY: 2 Mchip/s O-QPSK with half-sine pulses (i.e. MSK), DSSS with a 32-chip
 * PN sequence per 4-bit symbol (62.5 ksym/s → 250 kb/s). 16 channels, 11–26,
 * at 2405 + 5·(ch−11) MHz.
 *
 * Pipeline per channel inside the span:
 *   channelize to 4 MS/s (2 samples/chip, ~1.5 MHz cutoff for the 2 MHz
 *   signal) → FM discriminator (MSK demodulates like FSK, and the
 *   discriminator is immune to carrier offset once the per-symbol mean is
 *   removed) → slide the preamble correlator to find chip timing and frame
 *   start → read the SFD (0xA7) → despread each 32-chip symbol by correlating
 *   against the 16 reference patterns → PHR (length) → PSDU → FCS (CRC-16).
 *
 * Honesty: a frame whose FCS fails is counted, never reported as valid; a
 * frame whose length runs past the end of the burst is marked truncated.
 *
 * The reference chip patterns are produced by running each PN sequence through
 * this file's own modulator + discriminator, so detection is self-consistent;
 * tools/synth_802154.py is an independent implementation of the same PHY, so
 * the CI round trip exercises both. Real-hardware recordings are the final
 * check on the O-QPSK conventions (chip polarity, I/Q order).
 */

import { channelize, fmDemod } from './dsp.js';
import { dissectZigbeeNwk } from './zigbee.js';
import { dissect6LoWPAN } from './thread.js';

// A decoded data frame's MAC payload is either Zigbee NWK or Thread 6LoWPAN
// (or neither — plain 802.15.4). Try both; their dispatch bytes barely overlap.
function dissectUpper(payload) {
  if (!payload || !payload.length) return null;
  return dissectZigbeeNwk(payload) || dissect6LoWPAN(payload) || null;
}

export const Z154_CHANNELS = Array.from({ length: 16 }, (_, k) => ({ ch: k + 11, mhz: 2405 + 5 * k }));
const OUT_RATE = 4e6, SPS = 2, CUTOFF = 1.5e6;
const CHIPS_PER_SYM = 32;

// --- 32-chip PN table: symbol 0, rotations by 4 chips for 1–7, Q-chip
// inversion for 8–15 (the standard's construction). ---
const S0 = '11011001110000110101001000101110'.split('').map(Number);
const rotR = (a, n) => { n %= a.length; return a.slice(a.length - n).concat(a.slice(0, a.length - n)); };
export const CHIP_SEQ = (() => {
  const t = [];
  for (let k = 0; k < 8; k++) t[k] = rotR(S0, 4 * k);
  for (let k = 0; k < 8; k++) t[k + 8] = t[k].map((c, i) => (i % 2 ? c ^ 1 : c));
  return t;
})();

// --- half-sine O-QPSK (MSK) modulator, for the reference patterns ---
function modChips(chips) {
  const n = chips.length, L = n * SPS + 2 * SPS;
  const I = new Float64Array(L), Q = new Float64Array(L);
  const p = t => Math.sin(Math.PI * t / (2 * SPS));
  for (let k = 0; k < n; k++) {
    const a = chips[k] ? 1 : -1, arr = (k % 2 === 0) ? I : Q;
    for (let t = 0; t < 2 * SPS; t++) { const idx = k * SPS + t; if (idx < L) arr[idx] += a * p(t); }
  }
  return { I, Q };
}
function demodIQ(I, Q) {
  const n = I.length, d = new Float64Array(n);
  for (let k = 1; k < n; k++) d[k] = Math.atan2(I[k - 1] * Q[k] - Q[k - 1] * I[k], I[k - 1] * I[k] + Q[k - 1] * Q[k]);
  return d;
}
const REF = CHIP_SEQ.map(ch => { const { I, Q } = modChips(ch); const d = demodIQ(I, Q); const o = new Float64Array(32); for (let c = 0; c < 32; c++) o[c] = d[c * SPS + 1] || 0; return o; });

// FCS: CRC-16 (ITU-T, reflected poly 0x8408, init 0) over the MAC frame.
export function fcs154(bytes) {
  let crc = 0;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1; }
  return crc & 0xffff;
}

// Despread nSyms symbols from discriminator d starting at sample `start`.
function despread(d, start, nSyms) {
  const syms = [];
  for (let s = 0; s < nSyms; s++) {
    let m = 0; const soft = new Float64Array(32);
    for (let c = 0; c < 32; c++) { const v = d[start + (s * 32 + c) * SPS] || 0; soft[c] = v; m += v; }
    m /= 32;
    let best = 0, bv = -1e9;
    for (let sym = 0; sym < 16; sym++) { let cc = 0; for (let c = 0; c < 32; c++) cc += (soft[c] - m) * REF[sym][c]; if (cc > bv) { bv = cc; best = sym; } }
    syms.push(best);
  }
  return syms;
}
// Correlation score of the symbol at `start` against REF[0] (preamble detector).
function preScore(d, start) {
  let m = 0; const soft = new Float64Array(32);
  for (let c = 0; c < 32; c++) { const v = d[start + c * SPS] || 0; soft[c] = v; m += v; }
  m /= 32;
  let cc = 0, e = 0; for (let c = 0; c < 32; c++) { const x = soft[c] - m; cc += x * REF[0][c]; e += x * x; }
  return e > 0 ? cc / Math.sqrt(e) : 0;        // normalized, ~sqrt(32) on a clean preamble symbol
}

function parseMac(psdu) {
  if (psdu.length < 3) return {};
  const fcf = psdu[0] | (psdu[1] << 8);
  const type = fcf & 0x7, destMode = (fcf >> 10) & 0x3, srcMode = (fcf >> 14) & 0x3, panComp = (fcf >> 6) & 1;
  const typeName = ['Beacon', 'Data', 'Ack', 'MAC command', '4', '5', '6', '7'][type];
  const out = { frameType: type, type: typeName, seq: psdu[2], security: (fcf >> 3) & 1 };
  let o = 3;
  const addr = (mode) => {
    if (mode === 2) { const a = psdu[o] | (psdu[o + 1] << 8); o += 2; return '0x' + a.toString(16).padStart(4, '0'); }
    if (mode === 3) { const h = [...psdu.slice(o, o + 8)].reverse().map(b => b.toString(16).padStart(2, '0')).join(':'); o += 8; return h; }
    return null;
  };
  if (destMode) { out.destPan = '0x' + ((psdu[o] | (psdu[o + 1] << 8)) >>> 0).toString(16).padStart(4, '0'); o += 2; out.dest = addr(destMode); }
  if (srcMode) { if (!panComp) { out.srcPan = '0x' + ((psdu[o] | (psdu[o + 1] << 8)) >>> 0).toString(16).padStart(4, '0'); o += 2; } out.src = addr(srcMode); }
  out.payloadOffset = o;
  return out;
}

/**
 * @param {{iq,rateHz,centerHz,t}} frame
 * @param {import('./pipeline.js').DecodeContext} [ctx]
 */
export function decode802154(frame, ctx, { maxFrames = 8 } = {}) {
  const { iq, rateHz, centerHz, t } = frame;
  const packets = []; let detections = 0, crcFails = 0;
  if (rateHz % OUT_RATE !== 0) return { packets, detections, crcFails };
  for (const { ch, mhz } of Z154_CHANNELS) {
    const off = mhz * 1e6 - centerHz;
    if (Math.abs(off) > rateHz / 2 - 1.2e6) continue;          // channel not wholly in span
    const { i, q } = ctx ? ctx.channel(off, OUT_RATE, CUTOFF) : channelize(iq, rateHz, off, OUT_RATE, CUTOFF);
    const d = fmDemod(i, q);
    const found = scan(d, i, q);
    detections += found.detections; crcFails += found.crcFails;
    for (const p of found.packets) {
      p.t = t; p.channel = ch; p.mhz = mhz;
      packets.push(p);
      if (packets.length >= maxFrames) return { packets, detections, crcFails };
    }
  }
  return { packets, detections, crcFails };
}

function scan(d, ci, cq) {
  const packets = []; let detections = 0, crcFails = 0;
  const symSamp = CHIPS_PER_SYM * SPS;                         // 64 samples per symbol
  const THRESH = 4.0;                                          // normalized preamble-corr threshold
  const noise = noiseFloorPow(ci, cq);
  const end = d.length - symSamp;
  for (let start = 1; start < end; start++) {
    // cheap gate: two consecutive preamble symbols correlate strongly
    if (preScore(d, start) < THRESH) continue;
    if (start + symSamp < end && preScore(d, start + symSamp) < THRESH) continue;
    // walk forward over the zero-preamble to the SFD (symbols 7 then 10)
    let pos = start, steps = 0, locked = false;
    while (steps++ < 16 && pos + 2 * symSamp < d.length) {
      const two = despread(d, pos, 2);
      if (two[0] === 7 && two[1] === 10) { pos += 2 * symSamp; locked = true; break; }
      if (two[0] !== 0) break;                                 // not preamble anymore, give up this candidate
      pos += symSamp;
    }
    if (!locked) continue;
    detections++;
    const r = readFrame(d, pos, ci, cq, noise);
    if (r && (r.crcOk || r.truncated)) { packets.push(r); start = r.endSample || (pos + symSamp); }
    else if (r && !r.crcOk) crcFails++;
    start += symSamp;                                           // past this candidate either way
  }
  return { packets, detections, crcFails };
}

function readFrame(d, pos, ci, cq, noise) {
  const symSamp = CHIPS_PER_SYM * SPS;
  if (pos + 2 * symSamp >= d.length) return null;
  const phr = despread(d, pos, 2); const len = phr[0] | (phr[1] << 4);
  pos += 2 * symSamp;
  if (len < 2 || len > 127) return { crcOk: false, len, start: pos };
  const need = len * 2 * symSamp;
  const s0 = pos - 6 * symSamp;                                // include SHR for power/SNR
  if (pos + need >= d.length) {                                 // runs past the burst
    return { crcOk: false, truncated: true, len, ...measure(ci, cq, s0, (len + 7) * symSamp, noise) };
  }
  const bodySyms = despread(d, pos, len * 2);
  const bytes = []; for (let b = 0; b < len; b++) bytes.push(bodySyms[2 * b] | (bodySyms[2 * b + 1] << 4));
  const psdu = bytes.slice(0, len - 2), rxCrc = bytes[len - 2] | (bytes[len - 1] << 8);
  const crcOk = fcs154(psdu) === rxCrc;
  const endSample = pos + need;
  if (!crcOk) return { crcOk: false, len, endSample };
  const mac = parseMac(psdu);
  const payload = psdu.slice(mac.payloadOffset || psdu.length);
  const upper = mac.frameType === 1 ? dissectUpper(payload) : null;   // only data frames carry NWK/6LoWPAN
  const addr = mac.src && mac.dest ? `${mac.src} → ${mac.dest}` : (mac.src || mac.dest || '—');
  const fields = {
    proto: upper ? upper.proto : '802.15.4',
    seq: mac.seq,
    summary: upper ? upper.summary
      : [mac.destPan && `PAN ${mac.destPan}`, mac.security && 'secured'].filter(Boolean).join(' · '),
  };
  return {
    crcOk: true, truncated: false, len, endSample,
    ...mac, addr, fields, upper,
    raw: psdu.map(b => b.toString(16).padStart(2, '0')).join(''),
    crc: rxCrc,
    ...measure(ci, cq, s0, (len + 7) * symSamp, noise),
  };
}

// --- power / SNR, same idea as the BLE decoder ---
function noiseFloorPow(i, q) {
  const B = 128, pows = [];
  for (let b = 0; b + B <= i.length; b += B) { let p = 0; for (let k = b; k < b + B; k++) p += i[k] * i[k] + q[k] * q[k]; pows.push(p / B); }
  if (!pows.length) return 1e-12;
  pows.sort((a, b) => a - b);
  return Math.max(pows[Math.floor(pows.length * 0.15)], 1e-12);
}
function measure(i, q, s0, nSamp, noisePow) {
  const a = Math.max(0, s0), b = Math.min(i.length, s0 + nSamp);
  let p = 0; for (let k = a; k < b; k++) p += i[k] * i[k] + q[k] * q[k];
  const sig = b > a ? p / (b - a) : 0;
  return {
    rssiDbfs: +(10 * Math.log10(Math.max(sig, 1e-12))).toFixed(1),
    snrDb: +(10 * Math.log10(Math.max(sig - noisePow, 1e-12) / noisePow)).toFixed(1),
  };
}
