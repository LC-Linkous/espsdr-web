'use strict';

/*
 * ble.js — BLE advertising decoder (LE 1M PHY, the three advertising
 * channels). One burst in, zero or more packets out.
 *
 * Pipeline per advertising channel inside the capture's span:
 *   channelize to 4 MS/s → FM discriminator → for each of the 4 sample
 *   phases, slide the 32-bit access address (0x8E89BED6, sent LSB first)
 *   over the sliced bits with an adaptive threshold (the window mean, which
 *   absorbs carrier offset) → on a hit, dewhiten header + payload + CRC,
 *   check CRC-24, dissect the PDU.
 *
 * Honesty rules: a packet whose CRC fails is never reported as valid (it
 * only bumps the crcFail counter); a packet whose length runs past the end
 *of the burst is reported as truncated with crcOk:false.
 *
 * Bit conventions (Bluetooth Core Vol 6 Part B): everything is transmitted
 * LSB first except the 24-bit CRC, which goes MSB first. Whitening runs over
 * PDU + CRC in transmission order: 7-bit LFSR, x^7 + x^4 + 1, seeded from
 * the channel index (see whitenBits).
 */

import { channelize, fmDemod, mean } from './dsp.js';

export const ADV_CHANNELS = [
  { ch: 37, mhz: 2402 },
  { ch: 38, mhz: 2426 },
  { ch: 39, mhz: 2480 },
];
export const ACCESS_ADDRESS = 0x8e89bed6;
const OUT_RATE = 4e6, SPS = 4;                 // 4 MS/s, 4 samples per 1 µs symbol
const MAX_ERRS = 1;                            // AA bit errors tolerated at detection

export const PDU_TYPES = ['ADV_IND', 'ADV_DIRECT_IND', 'ADV_NONCONN_IND', 'SCAN_REQ', 'SCAN_RSP', 'CONNECT_IND', 'ADV_SCAN_IND', 'ADV_EXT_IND'];
const COMPANIES = { 0x0006: 'Microsoft', 0x004c: 'Apple', 0x0075: 'Samsung', 0x00e0: 'Google', 0x02e5: 'Espressif', 0x0059: 'Nordic', 0x0087: 'Garmin', 0x012d: 'Sony' };

/** Whiten/dewhiten a bit array (transmission order) in place. */
export function whitenBits(bits, channel) {
  // Seed (Core Vol 6 Part B 3.2): position 0 is 1, positions 1 to 6 hold the
  // channel index with its most significant bit in position 1. This register
  // shifts towards bit 6 and outputs bit 6, so bit k is position k and the
  // channel goes in bit-reversed. (Until December 2026 this was 0x40 | channel,
  // and the fixture generator had the same seed, so the tests passed and no
  // real packet ever passed its CRC. Found from a recording on an ESP32-S3:
  // 100 access addresses found, 0 good CRCs; with the seed fixed, 30 of the
  // 50 kept captures hold a packet with a good CRC-24.)
  let rev = 0; for (let k = 0; k < 6; k++) rev |= ((channel >> k) & 1) << (5 - k);
  let lfsr = 1 | (rev << 1);
  for (let k = 0; k < bits.length; k++) {
    if (lfsr & 0x40) { bits[k] ^= 1; lfsr = ((lfsr << 1) ^ 0x11) & 0x7f; }
    else lfsr = (lfsr << 1) & 0x7f;
  }
  return bits;
}

/** CRC-24 over bytes (processed LSB first), init 0x555555 for advertising. */
export function crc24(bytes, init = 0x555555) {
  let crc = init;
  for (const byte of bytes) {
    for (let i = 0; i < 8; i++) {
      const fb = ((byte >> i) & 1) ^ ((crc >> 23) & 1);
      crc = (crc << 1) & 0xffffff;
      if (fb) crc ^= 0x00065b;
    }
  }
  return crc >>> 0;
}

// The AA as transmitted: 32 bits, bytes D6 BE 89 8E, each LSB first.
let N1 = 0, N0 = 0;   // ones / zeros in the AA bit pattern (set below)
const AA_BITS = (() => {
  const bits = new Uint8Array(32);
  const bytes = [0xd6, 0xbe, 0x89, 0x8e];
  for (let b = 0; b < 4; b++) for (let i = 0; i < 8; i++) bits[b * 8 + i] = (bytes[b] >> i) & 1;
  return bits;
})();
for (const b of AA_BITS) b ? N1++ : N0++;

const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
/** AdvA is over the air LSB-byte first; display reversed, colon-separated. */
const macStr = bytes => [...bytes].reverse().map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');

/** Parse AD structures (flags, names, manufacturer, …) out of ADV payload bytes. */
export function parseAdFields(bytes) {
  const out = {};
  let k = 0;
  while (k + 1 < bytes.length) {
    const len = bytes[k]; if (len === 0 || k + 1 + len > bytes.length + 0) break;
    const type = bytes[k + 1], data = bytes.subarray(k + 2, k + 1 + len);
    if (type === 0x08 || type === 0x09) {
      try { out.name = new TextDecoder().decode(data); } catch { out.name = hex(data); }
    } else if (type === 0xff && data.length >= 2) {
      const id = data[0] | (data[1] << 8);
      out.company = COMPANIES[id] || '0x' + id.toString(16).padStart(4, '0');
    } else if (type === 0x01 && data.length) out.flags = data[0];
    else if (type === 0x0a && data.length) out.txPower = data[0] << 24 >> 24;
    k += 1 + len;
  }
  return out;
}

/** Matched-filter the discriminator: a centred [1,2,1]/4, about the shape of
 * the BT=0.5 frequency pulse at 4 samples/symbol. Averages discriminator
 * noise without smearing neighbouring symbols. */
function smooth(d) {
  const out = new Float32Array(d.length);
  out[0] = d[0]; out[d.length - 1] = d[d.length - 1];
  for (let k = 1; k < d.length - 1; k++) out[k] = (d[k - 1] + 2 * d[k] + d[k + 1]) / 4;
  return out;
}

/** Symbol stream at one sample phase of the matched-filtered discriminator. */
function bitsAt(d, phase) {
  const n = Math.floor((d.length - phase) / SPS);
  return { n, at: j => d[phase + j * SPS] };
}

/**
 * Decode one burst. frame = {iq, rateHz, centerHz, t}. Returns
 * { packets, detections, crcFails } — packets only holds CRC-valid or
 * explicitly truncated entries (truncated ones have crcOk:false).
 */
// Noise-floor power from the channelized stream: windowed |x|² over ~8-symbol
// blocks, 15th percentile — low enough to sit between packets even in a busy
// channel, high enough to be a real noise sample.
function noiseFloorPow(i, q) {
  const B = SPS * 8, pows = [];
  for (let b = 0; b + B <= i.length; b += B) {
    let p = 0; for (let k = b; k < b + B; k++) p += i[k] * i[k] + q[k] * q[k];
    pows.push(p / B);
  }
  if (!pows.length) return 1e-12;
  pows.sort((a, b) => a - b);
  return Math.max(pows[Math.floor(pows.length * 0.15)], 1e-12);
}

// Mean |x|² over a sample span → RSSI (relative dBFS) and SNR (dB) for a packet.
function measure(i, q, s0, nSym, noisePow) {
  const a = Math.max(0, s0), b = Math.min(i.length, s0 + nSym * SPS);
  let p = 0; for (let k = a; k < b; k++) p += i[k] * i[k] + q[k] * q[k];
  const sig = b > a ? p / (b - a) : 0;
  return {
    rssiDbfs: +(10 * Math.log10(Math.max(sig, 1e-12))).toFixed(1),
    snrDb: +(10 * Math.log10(Math.max(sig - noisePow, 1e-12) / noisePow)).toFixed(1),
  };
}

/**
 * @param {{iq,rateHz,centerHz,t}} frame
 * @param {import('./pipeline.js').DecodeContext} [ctx]  shared channelizer cache
 */
export function decodeBle(frame, ctx, { maxPackets = 8 } = {}) {
  const { iq, rateHz, centerHz, t } = frame;
  const packets = []; let detections = 0, crcFails = 0;
  for (const { ch, mhz } of ADV_CHANNELS) {
    const off = mhz * 1e6 - centerHz;
    if (Math.abs(off) > rateHz / 2 - 1e6) continue;        // channel not (wholly) inside the span
    if (rateHz % OUT_RATE !== 0) continue;                  // 4 MS/s must divide the rate
    const { i, q } = ctx ? ctx.channel(off, OUT_RATE) : channelize(iq, rateHz, off, OUT_RATE);
    const d = fmDemod(i, q);
    const found = scanChannel(d, ch);
    detections += found.detections; crcFails += found.crcFails;
    const noise = found.packets.length ? noiseFloorPow(i, q) : 0;
    for (const p of found.packets) {
      p.t = t; p.channel = ch; p.mhz = mhz;
      // packet spans AA (32 symbols) + PDU + CRC (p.bits symbols) from p.s0
      Object.assign(p, measure(i, q, p.s0 ?? 0, 32 + (p.bits || 0), noise));
      packets.push(p);
      if (packets.length >= maxPackets) return { packets, detections, crcFails };
    }
  }
  return { packets, detections, crcFails };
}

function scanChannel(dRaw, channel) {
  const d = smooth(dRaw);
  // 1) every AA hit at every sample phase, with its correlation margin
  const cands = [];
  for (let phase = 0; phase < SPS; phase++) {
    const { n, at } = bitsAt(d, phase);
    if (n < 80) continue;
    for (let j0 = 0; j0 + 32 <= n; j0++) {
      // unbiased threshold: midway between the mean of the AA's 1-symbols
      // and the mean of its 0-symbols (the AA is not bit-balanced)
      let s1 = 0, s0sum = 0;
      for (let k = 0; k < 32; k++) { if (AA_BITS[k]) s1 += at(j0 + k); else s0sum += at(j0 + k); }
      const m = (s1 / N1 + s0sum / N0) / 2;
      let errs = 0, margin = 0;
      for (let k = 0; k < 32; k++) {
        const v = at(j0 + k) - m;
        errs += (v > 0 ? 1 : 0) ^ AA_BITS[k];
        margin += AA_BITS[k] ? v : -v;
      }
      if (errs <= MAX_ERRS) cands.push({ phase, j0, s0: phase + j0 * SPS, m, margin });
    }
  }
  // 2) cluster hits that point at the same packet (within 2 symbols)
  cands.sort((a, b) => a.s0 - b.s0);
  const clusters = [];
  for (const c of cands) {
    const last = clusters[clusters.length - 1];
    if (last && c.s0 - last[last.length - 1].s0 <= 2 * SPS) last.push(c);
    else clusters.push([c]);
  }
  // 3) decode each cluster once, best correlation first
  const packets = []; let detections = 0, crcFails = 0;
  for (const cl of clusters) {
    detections++;
    cl.sort((a, b) => b.margin - a.margin);
    let truncated = null, decoded = false;
    for (const c of cl) {
      const r = readPdu(d, c.phase, c.j0 + 32, c.m, channel);
      if (!r) continue;
      r.s0 = c.s0;                               // AA start sample, for power/SNR
      if (r.crcOk) { packets.push(r); decoded = true; break; }
      if (r.truncated && !truncated) truncated = r;
    }
    if (!decoded) {
      if (truncated) packets.push(truncated);
      else crcFails++;
    }
  }
  return { packets, detections, crcFails };
}

function readPdu(d, phase, jStart, thresh, channel) {
  const { n, at } = bitsAt(d, phase);
  const avail = n - jStart;
  if (avail < 16) return null;
  const take = Math.min(avail, (2 + 255 + 3) * 8);
  const bits = new Uint8Array(take);
  for (let k = 0; k < take; k++) bits[k] = at(jStart + k) > thresh ? 1 : 0;
  whitenBits(bits, channel);
  const byteAt = o => { let b = 0; for (let i = 0; i < 8; i++) b |= bits[o * 8 + i] << i; return b; };
  const h0 = byteAt(0), len = byteAt(1);
  const needBits = (2 + len + 3) * 8;
  const pduType = h0 & 0x0f;
  const base = { pduType, type: PDU_TYPES[pduType] || '0x' + pduType.toString(16), len, bits: needBits };
  if (needBits > take) {
    return { ...base, crcOk: false, truncated: true, addr: null, fields: {}, raw: null };
  }
  const pdu = new Uint8Array(2 + len);
  for (let o = 0; o < pdu.length; o++) pdu[o] = byteAt(o);
  // CRC is transmitted MSB first
  let crcRx = 0;
  for (let k = 0; k < 24; k++) crcRx = (crcRx << 1) | bits[(2 + len) * 8 + k];
  const crcOk = crc24(pdu) === (crcRx >>> 0);
  if (!crcOk) return { ...base, crcOk: false, truncated: false, addr: null, fields: {}, raw: null };
  const txAdd = (h0 >> 6) & 1;
  let addr = null, fields = {};
  const payload = pdu.subarray(2);
  if ([0, 1, 2, 4, 6].includes(pduType) && len >= 6) {
    addr = macStr(payload.subarray(0, 6));
    fields = parseAdFields(payload.subarray(6));
  } else if (pduType === 3 && len >= 12) {               // SCAN_REQ: ScanA + AdvA
    addr = macStr(payload.subarray(6, 12));
  }
  return { ...base, crcOk: true, truncated: false, addr, txAdd, fields, raw: hex(pdu), crc: crcRx >>> 0 };
}
