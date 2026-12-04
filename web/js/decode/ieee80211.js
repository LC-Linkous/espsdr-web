'use strict';

/*
 * ieee80211.js — 802.11b DSSS decoder (1 Mbps DBPSK, Barker-11), the PHY that
 * carries legacy beacons/probes and ESP-NOW. One burst in, zero or more
 * packets out. Receive-only, like the rest of the tool.
 *
 * Pipeline per Wi-Fi channel (1 / 6 / 11) inside the capture's span:
 *   channelize to baseband AT THE CAPTURE RATE (no decimation, just mix the
 *   channel to DC and low-pass it) → correlate the 11-chip Barker sequence at
 *   every symbol phase to find chip timing → differential-DBPSK demod →
 *   self-synchronising descramble (x^7 + x^4 + 1) → find the SFD → read and
 *   CRC-check the PLCP header → read the PSDU and check the 802.11 FCS →
 *   dissect the MAC header (beacon SSID, ESP-NOW vendor frame).
 *
 * Why baseband == capture rate. One DSSS symbol is 11 chips = 1 µs = exactly
 * `rate/1e6` samples, so the SYMBOL clock is always an integer number of
 * samples even though samples-per-chip is not. A 40-sample (at 40 MS/s)
 * Barker template, each chip held across the symbol, is the matched filter;
 * timing recovery only has to find the symbol phase. Decimating would only
 * throw away chip detail, so we keep every captured sample.
 *
 * The window, not the rate, is the real limit. A burst spans 16380 / rate
 * seconds: 205 µs at 80 MS/s, 1024 µs at 16 MS/s. A 1 Mbps frame is long
 * (a short beacon is ~0.6 ms), so only a low capture rate fits a whole frame;
 * at a high rate the frame overruns the burst and is reported truncated. The
 * rate optimiser picks the lowest rate that still spans the ~20 MHz channel.
 *
 * Honesty rules, as elsewhere: a frame whose FCS fails is never shown as
 * valid (it only bumps crcFails); a frame that runs past the end of the burst
 * is reported truncated with crcOk:false but keeps whatever header/addresses
 * were captured.
 *
 * Bit order (IEEE 802.11-2016 §16, the DSSS PHY): the PLCP SYNC is scrambled
 * ones, the long SFD is 0x05CF on air; SIGNAL/SERVICE/LENGTH go LSB first and
 * the PLCP CRC-16 (CCITT, x^16+x^12+x^5+1, init 0xFFFF, complemented) covers
 * those 32 bits MSB-first; the MPDU is LSB-first bytes and the FCS is the
 * standard reflected CRC-32.
 */

import { channelize } from './dsp.js';
import { dissectEspNow } from './espnow.js';

// Non-overlapping 2.4 GHz Wi-Fi channels — the ones worth scanning.
export const WIFI_CHANNELS = [
  { ch: 1, mhz: 2412 },
  { ch: 6, mhz: 2437 },
  { ch: 11, mhz: 2462 },
];

export const BARKER = [1, -1, 1, 1, -1, 1, 1, 1, -1, -1, -1];  // IEEE 802.11 Barker-11
// Long SFD (0x05CF) as it appears in the descrambled bit stream (16 bits).
export const SFD = [0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1];

// Build the Barker matched-filter template for a given samples-per-symbol:
// each of the 11 chips held across its slice of the symbol.
const templateCache = new Map();
function barkerTemplate(sps) {
  let t = templateCache.get(sps);
  if (!t) { t = new Int8Array(sps); for (let k = 0; k < sps; k++) t[k] = BARKER[Math.floor(k * 11 / sps)]; templateCache.set(sps, t); }
  return t;
}

/** Self-synchronising descrambler, G = x^7 + x^4 + 1 (needs no seed). */
export function descramble(bits) {
  const out = new Uint8Array(bits.length), r = new Uint8Array(7);
  for (let n = 0; n < bits.length; n++) {
    const s = bits[n];
    out[n] = s ^ r[3] ^ r[6];
    for (let k = 6; k > 0; k--) r[k] = r[k - 1];
    r[0] = s;
  }
  return out;
}

/** PLCP CRC-16 (CCITT) over a bit array, init 0xFFFF, output complemented. */
export function crc16(bits, len = bits.length) {
  let crc = 0xffff;
  for (let n = 0; n < len; n++) {
    const inb = bits[n] ^ ((crc >> 15) & 1);
    crc = (crc << 1) & 0xffff;
    if (inb) crc ^= 0x1021;
  }
  return (~crc) & 0xffff;
}

/** 802.11 FCS: reflected CRC-32 over bytes (poly 0xEDB88320), complemented. */
export function fcs32(bytes, len = bytes.length) {
  let c = 0xffffffff >>> 0;
  for (let i = 0; i < len; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
    c >>>= 0;
  }
  return (~c) >>> 0;
}

const FRAME_TYPES = ['Management', 'Control', 'Data', 'Extension'];
const MGMT_SUBTYPES = { 0: 'Assoc req', 1: 'Assoc resp', 4: 'Probe req', 5: 'Probe resp', 8: 'Beacon', 10: 'Disassoc', 11: 'Auth', 12: 'Deauth', 13: 'Action' };
const macStr = (b, o) => [b[o], b[o+1], b[o+2], b[o+3], b[o+4], b[o+5]].map(x => x.toString(16).padStart(2, '0')).join(':');

/**
 * Dissect an 802.11 MAC frame (bytes, FCS excluded). Returns the frame-control
 * breakdown, addresses, and — for beacons/probe-responses — the SSID, and for
 * vendor action frames the ESP-NOW payload.
 */
export function parseMac(mac) {
  if (mac.length < 10) return { ok: false };
  const fc = mac[0] | (mac[1] << 8);
  const type = (fc >> 2) & 3, subtype = (fc >> 4) & 0xf, toDs = (fc >> 8) & 1, fromDs = (fc >> 9) & 1;
  const out = { type, subtype, typeName: FRAME_TYPES[type], toDs, fromDs };
  out.subName = type === 0 ? (MGMT_SUBTYPES[subtype] || 'Mgmt ' + subtype) : type === 2 ? 'Data' : type === 1 ? 'Ctrl ' + subtype : 'Ext';
  // Addr1 is always present; Addr2/Addr3 present for mgmt and data frames.
  if (mac.length >= 10) out.addr1 = macStr(mac, 4);
  if (mac.length >= 16 && (type === 0 || type === 2)) out.addr2 = macStr(mac, 10);
  if (mac.length >= 22 && (type === 0 || type === 2)) out.addr3 = macStr(mac, 16);
  let upper = null;
  if (type === 0 && (subtype === 8 || subtype === 5)) {       // Beacon / Probe resp
    // fixed body: 24-byte header + timestamp(8) + interval(2) + capability(2)
    const tags = mac.subarray(24 + 12);
    out.ssid = readSsid(tags);
  } else if (type === 0 && subtype === 13) {                  // Action → maybe ESP-NOW
    upper = dissectEspNow(mac.subarray(24));
  }
  out.upper = upper;
  out.ok = true;
  return out;
}

// SSID is element id 0 at the front of the tagged parameters.
function readSsid(tags) {
  if (tags.length < 2 || tags[0] !== 0) return null;
  const len = tags[1];
  if (2 + len > tags.length) return null;
  try { return new TextDecoder().decode(tags.subarray(2, 2 + len)); }
  catch { return [...tags.subarray(2, 2 + len)].map(b => b.toString(16).padStart(2, '0')).join(''); }
}

// ---- DSP: despread, phase search, differential demod ----
function despreadAt(i, q, s, sps, tmpl) {
  let di = 0, dq = 0;
  for (let k = 0; k < sps; k++) { const t = tmpl[k]; di += i[s + k] * t; dq += q[s + k] * t; }
  return [di, dq];
}

// Find the symbol phase (0..sps-1) whose Barker correlation is strongest and
// most consistent across the burst — that is the chip timing.
function findPhase(i, q, sps, tmpl) {
  let best = -1, bestPhase = 0;
  for (let phase = 0; phase < sps; phase++) {
    let mag = 0, cnt = 0;
    for (let s = phase; s + sps < i.length; s += sps) { const [a, b] = despreadAt(i, q, s, sps, tmpl); mag += Math.hypot(a, b); cnt++; }
    mag = cnt ? mag / cnt : 0;
    if (mag > best) { best = mag; bestPhase = phase; }
  }
  return bestPhase;
}

// Differential DBPSK from `start` for nSym symbols → scrambled bit stream.
function demod(i, q, start, nSym, sps, tmpl) {
  const bits = new Uint8Array(nSym);
  let [pi, pq] = despreadAt(i, q, start, sps, tmpl);
  for (let n = 0; n < nSym; n++) {
    const [ci, cq] = despreadAt(i, q, start + (n + 1) * sps, sps, tmpl);
    bits[n] = (ci * pi + cq * pq) < 0 ? 1 : 0;              // Re(cur·conj(prev)) < 0 ⇒ 1
    pi = ci; pq = cq;
  }
  return bits;
}

function matchSfd(d, at) { for (let k = 0; k < 16; k++) if (d[at + k] !== SFD[k]) return false; return true; }

const bitsToBytesLSB = (bits, start, nBytes) => {
  const out = new Uint8Array(nBytes);
  for (let b = 0; b < nBytes; b++) { let v = 0; for (let k = 0; k < 8; k++) v |= bits[start + b * 8 + k] << k; out[b] = v; }
  return out;
};

// Read one frame starting at descrambled bit `sfdAt`. Returns a packet or null.
function readFrame(desc, sfdAt) {
  const h = sfdAt + 16;
  if (h + 48 > desc.length) return null;
  const calc = crc16(desc.subarray(h, h + 32));
  let rx = 0; for (let k = 0; k < 16; k++) rx = (rx << 1) | desc[h + 32 + k];
  if (calc !== (rx & 0xffff)) return null;                  // not a real PLCP header here
  let rate = 0; for (let k = 0; k < 8; k++) rate |= desc[h + k] << k;        // ×100 kbps
  let lenUs = 0; for (let k = 0; k < 16; k++) lenUs |= desc[h + 16 + k] << k; // µs
  const mbps = rate / 10;
  const nBytes = Math.floor(lenUs * mbps / 8);              // bytes = µs × Mbit/s ÷ 8
  if (nBytes < 10 || nBytes > 4095) return { bogus: true, endBit: h + 48 };
  const psduStart = h + 48;
  const have = Math.floor((desc.length - psduStart) / 8);
  const base = { rateMbps: mbps, len: nBytes, plcpAt: sfdAt };
  if (have < nBytes) {                                       // frame overruns the burst
    const partial = bitsToBytesLSB(desc, psduStart, Math.max(0, have));
    const mac = partial.length >= 10 ? parseMac(partial) : { ok: false };
    return { ...base, truncated: true, crcOk: false, mac, endBit: desc.length };
  }
  const full = bitsToBytesLSB(desc, psduStart, nBytes);
  const stored = (full[nBytes - 4] | (full[nBytes - 3] << 8) | (full[nBytes - 2] << 16) | (full[nBytes - 1] << 24)) >>> 0;
  const crcOk = fcs32(full, nBytes - 4) === stored;
  const mpdu = full.subarray(0, nBytes - 4);
  const mac = parseMac(mpdu);
  return { ...base, truncated: false, crcOk, mac, raw: mpdu, fcs: stored, endBit: psduStart + nBytes * 8 };
}

// Noise-floor power (15th-percentile of windowed |x|²), as in the other decoders.
function noiseFloorPow(i, q) {
  const B = 256, pows = [];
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

function hex(bytes) { return [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''); }

// Build the human-facing packet from a decoded frame.
function toPacket(fr, ch, mhz, sps) {
  const m = fr.mac || {};
  const addr = m.addr2 && m.addr1 ? `${m.addr2} → ${m.addr1}` : (m.addr1 || '—');
  const summary = m.upper ? m.upper.summary
    : m.ssid != null ? (m.ssid === '' ? 'SSID <hidden>' : `SSID “${m.ssid}”`)
    : m.subName || '';
  return {
    channel: ch, mhz, type: m.subName || (fr.truncated ? '(truncated)' : ''),
    addr, len: fr.len, crcOk: !!fr.crcOk, truncated: !!fr.truncated,
    rateMbps: fr.rateMbps, upper: m.upper || null,
    fields: { proto: m.upper ? m.upper.proto : '802.11', ssid: m.ssid, summary },
    raw: fr.raw ? hex(fr.raw) : null, fcs: fr.fcs,
    _startSym: fr.plcpAt, _endBit: fr.endBit,
  };
}

/**
 * @param {{iq:Float32Array, rateHz:number, centerHz:number, t:number}} frame
 * @param {import('./pipeline.js').DecodeContext} [ctx]
 */
export function decodeWifi(frame, ctx, { maxPackets = 6 } = {}) {
  const { iq, rateHz, centerHz, t } = frame;
  const packets = []; let detections = 0, crcFails = 0;
  const sps = Math.round(rateHz / 1e6);                      // samples per 1 µs symbol
  if (sps < 12) return { packets, detections, crcFails };    // < 12 MHz can't span the channel
  const tmpl = barkerTemplate(sps);
  const cutoff = Math.min(9.8e6, 0.45 * rateHz);

  for (const { ch, mhz } of WIFI_CHANNELS) {
    const off = mhz * 1e6 - centerHz;
    if (Math.abs(off) > rateHz / 2 - 5.5e6) continue;         // channel's main lobe not inside the span
    // baseband at the capture rate (dec 1): just mix to DC and low-pass.
    const { i, q } = ctx ? ctx.channel(off, rateHz, cutoff) : channelize(iq, rateHz, off, rateHz, cutoff);
    const phase = findPhase(i, q, sps, tmpl);
    const nSym = Math.floor((i.length - phase) / sps) - 1;
    if (nSym < 200) continue;

    let noise = null, found = false;
    for (const inv of [0, 1]) {                               // DBPSK polarity ambiguity
      const raw = demod(i, q, phase, nSym, sps, tmpl);
      if (inv) for (let k = 0; k < raw.length; k++) raw[k] ^= 1;
      const desc = descramble(raw);
      let at = 0;
      while (at < desc.length - 64) {
        if (!matchSfd(desc, at)) { at++; continue; }
        const fr = readFrame(desc, at);
        if (!fr) { at++; continue; }
        if (fr.bogus) { at = fr.endBit; continue; }
        detections++;
        if (fr.crcOk || fr.truncated) {
          if (noise == null) noise = noiseFloorPow(i, q);
          const p = toPacket(fr, ch, mhz, sps);
          const s0 = phase + fr.plcpAt * sps;                 // ~frame start sample
          const nSamp = (fr.endBit - fr.plcpAt) * sps;
          Object.assign(p, measure(i, q, s0, nSamp, noise));
          p.t = t;
          packets.push(p);
          found = true;
          if (packets.length >= maxPackets) return { packets, detections, crcFails };
        } else crcFails++;
        at = fr.endBit;                                       // continue past this frame
      }
      if (found) break;                                       // right polarity found; don't double-count
    }
  }
  return { packets, detections, crcFails };
}
