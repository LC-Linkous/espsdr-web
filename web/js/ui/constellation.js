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
  return { iq: out, kept: idx.length, total: n, rate, mhz, cutoff, gated };
}
