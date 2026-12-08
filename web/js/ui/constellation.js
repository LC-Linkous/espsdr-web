// SPDX-License-Identifier: GPL-3.0-only
/**
 * One packet's own samples, for the I/Q scatter.
 *
 * The raw scatter shows every sample of a capture across the whole span, so
 * a packet on one narrow channel is buried in everything else. This takes the
 * burst a packet was decoded from, isolates the packet's channel the same way
 * its decoder does (mix to the channel centre, low-pass, decimate), and keeps
 * only the stretch where that channel is above its own noise, which is the
 * packet. What is left is that packet's constellation: a ring for BLE's FSK,
 * two clusters for 1 Mbit/s Wi-Fi, a filled disc for OFDM.
 *
 * "Above its own noise" is an energy gate, not the decoder's exact frame
 * boundaries, so another transmission on the same channel in the same
 * capture is included too.
 */
import { channelize } from '../decode/dsp.js';
import { ofdmSubcarriers, idealPoints } from '../decode/ieee80211g.js';
import { BANDS } from '../plot/bands.js';

// How each decoder isolates a channel: output rate and low-pass cutoff. A null
// rate means "no decimation" (the decoder works at the capture rate).
const CHANNEL = {
  'ble-adv': { rate: 4e6, cutoff: 0.65e6, band: ['ble'] },
  'ieee802154': { rate: 4e6, cutoff: 1.5e6, band: ['z154'] },
  'wifi-dsss': { rate: null, cutoff: 9.8e6, band: ['wifi'] },
  'wifi-ofdm': { rate: 20e6, cutoff: 9e6, band: ['wifi', 'wifi5'] },
};

/** The packet's channel centre in MHz, from the packet itself or the channel tables. */
export function packetChannelMHz(p) {
  if (typeof p.mhz === 'number') return p.mhz;
  for (const id of CHANNEL[p.decoder]?.band || []) {
    const c = BANDS[id].channels.find(c => c.ch === p.channel);
    if (c) return c.mhz;
  }
  return null;
}

const percentile = (values, q) => { const s = Float32Array.from(values).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : 0; };

/**
 * @param frame  a kept burst: { iq: Float32Array (interleaved), rate (Hz), center (MHz) }
 * @param p      a packet decoded from it (needs `decoder`, and `mhz` or `channel`)
 * @returns { iq, kept, total, rate, mhz, cutoff, gated } with iq interleaved and scaled so
 *          the packet fills most of the unit circle, or null if the channel cannot be worked out.
 */
export function packetSamples(frame, p, maxPoints = 6000) {
  const cfg = CHANNEL[p.decoder], mhz = packetChannelMHz(p);
  if (!cfg || mhz == null || !frame?.iq?.length) return null;
  const wide = p.width > 20;                                  // a merged 40/80 MHz frame: take its whole width
  let rate = wide || !cfg.rate || frame.rate % cfg.rate !== 0 ? frame.rate : cfg.rate;
  const cutoff = Math.min(wide ? p.width * 0.5e6 - 1e6 : cfg.cutoff, 0.45 * frame.rate);
  const { i, q } = channelize(frame.iq, frame.rate, (mhz - frame.center) * 1e6, rate, cutoff);
  const n = i.length;

  // Energy gate: smoothed power against the channel's own noise floor (15th
  // percentile of block powers, as the decoders estimate it), 6 dB up.
  const pow = new Float32Array(n);
  for (let k = 0; k < n; k++) pow[k] = i[k] * i[k] + q[k] * q[k];
  const B = 64, blocks = [];
  for (let b = 0; b + B <= n; b += B) { let s = 0; for (let k = b; k < b + B; k++) s += pow[k]; blocks.push(s / B); }
  const noise = Math.max(percentile(blocks, 0.15), 1e-12), gate = noise * 4;
  const W = 8, keep = [];
  let run = 0;
  for (let k = 0; k < n; k++) {
    run += pow[k]; if (k >= W) run -= pow[k - W];
    if (run / Math.min(k + 1, W) > gate) keep.push(k);
  }
  const gated = keep.length >= 24 && keep.length < n * 0.98;   // too little, or everything: show the whole channel
  const idx = gated ? keep : Array.from({ length: n }, (_, k) => k);

  const step = Math.max(1, Math.ceil(idx.length / maxPoints));
  const mags = []; for (let k = 0; k < idx.length; k += step) mags.push(Math.sqrt(pow[idx[k]]));
  const scale = 0.8 / Math.max(percentile(mags, 0.9), 1e-9);
  const out = new Float32Array(Math.ceil(idx.length / step) * 2);
  for (let k = 0, o = 0; k < idx.length; k += step) { out[o++] = i[idx[k]] * scale; out[o++] = q[idx[k]] * scale; }
  // i, q, idx and scale are the same data before the display steps: the whole channel, which samples the gate kept, and the factor the plot was scaled by
  return { iq: out, kept: idx.length, total: n, rate, mhz, cutoff, gated, scale, step, channelI: i, channelQ: q, keptIndex: idx };
}

/**
 * A Wi-Fi OFDM frame as its subcarriers: the 48 data subcarriers of each
 * data symbol after equalising, which is where BPSK, QPSK and QAM become
 * visible (the plain scatter of an OFDM frame is a featureless disc).
 * @returns null if the packet is not OFDM or its header cannot be found again;
 *          else { iq (scaled for the plot), ideal (same scale), scale, sub (everything ofdmSubcarriers measured), channelI/Q, offset }
 */
export function ofdmPoints(frame, p, maxSymbols = 120) {
  if (p.decoder !== 'wifi-ofdm' || !frame?.iq?.length || frame.rate % 20e6 !== 0) return null;
  const mhz = packetChannelMHz(p); if (mhz == null) return null;
  const { i, q } = channelize(frame.iq, frame.rate, (mhz - frame.center) * 1e6, 20e6, 9e6);
  // From 20 µs before the frame to its announced end: a later frame in the same capture stays out of the window.
  const a = Math.max(0, p.start - 400), z = Math.min(i.length, p.start + 480 + 80 * Math.min(maxSymbols, Math.max(0, (p.airtimeUs - 20) / 4)) + 16);
  const sub = ofdmSubcarriers(i.subarray(a, z), q.subarray(a, z), { maxSymbols });
  if (!sub || sub.rate !== p.rateMbps || sub.length !== p.len) return null;
  const ideal = idealPoints(sub.modulation), reach = Math.max(...ideal.map(c => Math.max(Math.abs(c[0]), Math.abs(c[1])))), scale = 0.62 / reach;
  const out = new Float32Array(sub.symbols.length * 96);
  sub.symbols.forEach((s, k) => { for (let j = 0; j < 96; j++) out[k * 96 + j] = s.eq[j] * scale; });
  return { iq: out, ideal: Float32Array.from(ideal.flatMap(c => [c[0] * scale, c[1] * scale])), scale, sub, mhz, channelI: i, channelQ: q, offset: a };
}

const r6 = v => Number.isFinite(v) ? +v.toPrecision(6) : null;
const list = a => Array.from(a, r6);

/**
 * Everything about one packet's samples, with nothing scaled, gated or
 * equalised away: each stage is given as measured, next to the numbers the
 * next stage applied to it.
 *   capture    the samples as the board sent them, for the stretch the frame covers (full scale = 1)
 *   channel    the packet's channel after mixing and low-pass filtering
 *   gate       which channel samples the "Selection" scatter kept, and the factor it scaled them by
 *   ofdm       for Wi-Fi OFDM: frequency offset, channel estimate, and per data symbol the raw FFT
 *              bins, the pilot phase and the equalised subcarriers
 * Complex series are interleaved [re, im, re, im, ...].
 */
export function packetExport(frame, p, { version = 'dev' } = {}) {
  const ps = packetSamples(frame, p, Infinity); if (!ps) return null;
  const up = frame.rate / ps.rate, first = ps.keptIndex[0] ?? 0, last = ps.keptIndex[ps.keptIndex.length - 1] ?? ps.total - 1;
  const c0 = Math.max(0, Math.floor(first * up) - 64), c1 = Math.min(frame.iq.length / 2, Math.ceil((last + 1) * up) + 64);
  const pair = (I, Q, a, b) => { const o = []; for (let k = a; k < b; k++) o.push(r6(I[k]), r6(Q[k])); return o; };
  const out = {
    tool: 'espsdr-web', kind: 'packet-samples', format: 1, version, exported: new Date().toISOString(),
    note: 'Nothing here is normalised. Each stage is the data as measured; scale factors and corrections are listed beside the stage they were applied after. Complex series are interleaved [re, im, ...].',
    packet: Object.fromEntries(Object.entries(p).filter(([k, v]) => k !== 'raw' && typeof v !== 'function')),
    capture: { seq: frame.seq ?? p.burst ?? null, sampleRateHz: frame.rate, centreMHz: frame.center, bits: frame.bits ?? null, gain: frame.gain ?? null, fullScale: 1,
      firstSample: c0, samples: list(frame.iq.subarray(2 * c0, 2 * c1)) },
    channel: { centreMHz: ps.mhz, sampleRateHz: ps.rate, lowPassHz: ps.cutoff, firstSample: Math.max(0, first - 32),
      samples: pair(ps.channelI, ps.channelQ, Math.max(0, first - 32), Math.min(ps.total, last + 33)) },
    gate: { applied: ps.gated, keptSamples: ps.kept, ofSamples: ps.total, firstKept: first, lastKept: last, plotScale: r6(ps.scale) },
  };
  const o = ofdmPoints(frame, p);
  if (o) {
    const s = o.sub;
    out.ofdm = {
      rateMbps: s.rate, lengthBytes: s.length, modulation: s.modulation, frameFormat: s.format, frameStartSample: o.offset + s.start,
      frequencyOffsetHz: r6(s.cfoHz), evmDb: r6(s.evmDb), evmNote: 'against the nearest ideal point, so it flatters dense constellations at low SNR',
      symbolsInFrame: s.symbolsInFrame, symbolsInCapture: s.symbols.length, dataSubcarriers: s.dataSubcarriers, pilotSubcarriers: s.pilotSubcarriers,
      binOrder: 'FFT order: bin 0 is the channel centre, bins 1..31 above it, bins 33..63 below it (bin 64 + m for subcarrier m < 0)',
      channelEstimate: list(s.channel), headerSymbolEqualised: list(s.signal), plotScale: r6(o.scale), idealPoints: idealPoints(s.modulation),
      symbols: s.symbols.map(y => ({ n: y.n, pilotPhaseRad: r6(y.pilotPhaseRad), pilotLevel: r6(y.pilotLevel), rawBins: list(y.raw), equalised: list(y.eq) })),
    };
  }
  return out;
}
