'use strict';

/*
 * pipeline.js — the decoder engine, shared by the Web Worker (in the page) and
 * the node tests (which import it directly, no worker needed).
 *
 * A decoder is `decode(frame, ctx) -> { packets, detections, crcFails }`. The
 * engine runs one or more decoders over a burst and merges their results. Two
 * things make it composable for the PHYs to come (802.15.4, Wi-Fi DSSS/OFDM):
 *
 *   DecodeContext  memoizes the expensive channelize() per (offset, outRate),
 *                  so two decoders looking at the same sub-band pay for the
 *                  mix+decimate once.
 *   interesting    true when any decoder detected a packet-like event in the
 *                  burst (access address / SFD found), CRC pass or fail. This
 *                  is what record-on-decode triggers on, so hard cases
 *                  (failed CRC) are kept, not just clean packets.
 *
 * The FFT/spectrum and recording stay on the main thread on purpose: the
 * worker drops bursts under load (newest-wins), which is fine for decoding but
 * must never thin out the faithful paths.
 */

import { decodeBle } from './ble.js';
import { decode802154 } from './ieee802154.js';
import { decodeWifi } from './ieee80211.js';
import { decodeWifiOfdm } from './ieee80211g.js';
import { channelize } from './dsp.js';

export const DECODERS = {
  'ble-adv': { name: 'BLE advertising', decode: decodeBle },
  'ieee802154': { name: '802.15.4 / Zigbee / Thread', decode: decode802154 },
  'wifi-dsss': { name: 'Wi‑Fi 802.11b / ESP‑NOW', decode: decodeWifi },
  'wifi-ofdm': { name: 'Wi‑Fi 802.11a/g (airtime)', decode: decodeWifiOfdm },
};

/** Per-burst scratch space shared across decoders. */
export class DecodeContext {
  constructor(frame) { this.frame = frame; this._chan = new Map(); }

  /** Channelize to baseband at outRate, memoized by (offsetHz, outRate, cutoffHz). */
  channel(offsetHz, outRate, cutoffHz = 0.65e6) {
    const key = offsetHz + '|' + outRate + '|' + cutoffHz;
    let c = this._chan.get(key);
    if (!c) { c = channelize(this.frame.iq, this.frame.rateHz, offsetHz, outRate, cutoffHz); this._chan.set(key, c); }
    return c;
  }
}

/**
 * Run one or more decoders over a frame.
 * @param {{iq:Float32Array, rateHz:number, centerHz:number, t:number}} frame
 * @param {string|string[]} ids  decoder id(s); 'off' or [] → nothing
 * @returns {{packets:object[], detections:number, crcFails:number, interesting:boolean}}
 */
export function decodeFrame(frame, ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(id => DECODERS[id]);
  if (!list.length) return { packets: [], detections: 0, crcFails: 0, interesting: false };
  const ctx = new DecodeContext(frame);
  const out = { packets: [], detections: 0, crcFails: 0, interesting: false };
  for (const id of list) {
    const r = DECODERS[id].decode(frame, ctx);
    for (const p of r.packets) { p.decoder = p.decoder || id; out.packets.push(p); }
    out.detections += r.detections; out.crcFails += r.crcFails;
  }
  out.interesting = out.detections > 0;
  return out;
}
