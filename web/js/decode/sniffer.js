// SPDX-License-Identifier: GPL-3.0-only
/**
 * The espsdr-web sniffer firmware, seen from the page: reading its frame
 * lines, and keeping the tallies the Firmware page shows.
 *
 * The firmware (firmware/sniffer/main/main.c) prints one line per frame its
 * own radio received:
 *
 *   F <kind> <t_us> <channel> <rssi dBm> <a> <b> <length on air> <hex>
 *
 * kind W (Wi-Fi):    a = PHY rate code, b = receive state (0 = good); hex = the frame from its first byte
 * kind B (BLE):      a = advertising event type, b = address type; hex = address (6 bytes) then advertising data;
 *                    channel is 0, the radio does not say which of 37/38/39
 * kind Z (802.15.4): a = link quality, b = 0; hex = the frame without its 2-byte checksum
 *
 * The chip's radio has already checked each frame's checksum, so every line is
 * a frame that was really on the air: the reference the SDR decoders are
 * compared with.
 */
import { fromBle, fromZ154, fromWifi, sequenceStats } from './xwsource.js';

export const SNIFF_KIND = { W: 'Wi‑Fi', B: 'BLE', Z: '802.15.4' };
const fromHex = h => Uint8Array.from(h.match(/../g) || [], b => parseInt(b, 16));
const mac = (b, o, reversed) => { const x = [...b.slice(o, o + 6)]; if (x.length < 6) return null; if (reversed) x.reverse(); return x.map(v => v.toString(16).padStart(2, '0')).join(':'); };

/** One "F ..." line as an object, or null when the line is not a well-formed frame line. */
export function parseFrameLine(line) {
  const m = /^F ([WBZ]) (\d+) (\d+) (-?\d+) (\d+) (\d+) (\d+) ((?:[0-9a-f]{2})*)$/.exec(line);
  if (!m) return null;
  const f = { kind: m[1], tUs: Number(m[2]), channel: Number(m[3]) || null, rssiDbm: Number(m[4]), a: Number(m[5]), b: Number(m[6]), length: Number(m[7]), bytes: fromHex(m[8]) };
  f.cut = f.bytes.length < (f.kind === 'Z' ? f.length - 2 : f.length);       // the SNAP setting kept only the start of it
  f.source = f.kind === 'W' ? fromWifi(f.bytes) : f.kind === 'Z' ? fromZ154(f.bytes) : fromBle(f.bytes);
  return f;
}

const WIFI_TYPES = { 0: ['assoc req', 'assoc resp', 'reassoc req', 'reassoc resp', 'probe req', 'probe resp', '', '', 'beacon', 'ATIM', 'disassoc', 'auth', 'deauth', 'action'], 1: { 8: 'block ack req', 9: 'block ack', 10: 'PS-poll', 11: 'RTS', 12: 'CTS', 13: 'ACK' } };
const BLE_EVENTS = ['ADV_IND', 'ADV_DIRECT_IND', 'ADV_SCAN_IND', 'ADV_NONCONN_IND', 'SCAN_RSP'];

/** A short description and the sender, for the table. Addresses are other people's devices: shown, never stored by the page. */
export function describe(f) {
  const b = f.bytes;
  if (f.source) return { what: `signal source ${f.source.id}, packet ${f.source.seq}`, from: 'espsdr-web source' };
  if (f.kind === 'W') {
    const type = (b[0] >> 2) & 3, sub = b[0] >> 4;
    const name = type === 2 ? (sub & 8 ? 'QoS data' : 'data') : (WIFI_TYPES[type]?.[sub] || `type ${type} subtype ${sub}`);
    return { what: name + (f.b ? ` (receive state ${f.b})` : ''), from: b.length >= 16 && !(type === 1 && sub >= 12) ? mac(b, 10) : null };
  }
  if (f.kind === 'B') return { what: BLE_EVENTS[f.a] || `event ${f.a}`, from: mac(b, 0, true) };
  const kind = ['beacon', 'data', 'ack', 'command'][b[0] & 7] || `type ${b[0] & 7}`;
  return { what: kind + (b.length >= 5 ? `, PAN ${(b[3] | (b[4] << 8)).toString(16).padStart(4, '0')}` : ''), from: null };
}

/** Running totals over the frames of one listening session. */
export class SniffTally {
  constructor() { this.reset(); }
  reset() { this.frames = 0; this.byKind = { W: 0, B: 0, Z: 0 }; this.senders = new Set(); this.sources = new Map(); this.firstUs = null; this.lastUs = null; }
  add(f) {
    this.frames++; this.byKind[f.kind]++;
    if (this.firstUs == null) this.firstUs = f.tUs; this.lastUs = f.tUs;
    const d = describe(f); if (d.from && !f.source) this.senders.add(d.from);
    if (f.source) {
      const key = f.kind + ':' + f.source.id;
      const e = this.sources.get(key) || { kind: f.kind, id: f.source.id, seqs: [], bits: f.source.seqBits || 32, rssi: [], sentPowerDbm: f.source.powerDbm, channels: {} };
      e.seqs.push(f.source.seq); e.rssi.push(f.rssiDbm);
      if (f.channel != null) e.channels[f.channel] = (e.channels[f.channel] || 0) + 1;      // BLE: the radio does not say which channel
      this.sources.set(key, e);
    }
  }
  /** Counts only: safe to keep and share. */
  summary() {
    const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1];
    return {
      frames: this.frames, byKind: { ...this.byKind }, otherSenders: this.senders.size,
      seconds: this.firstUs == null ? 0 : +((this.lastUs - this.firstUs) / 1e6).toFixed(2),
      sources: [...this.sources.values()].map(e => ({ kind: SNIFF_KIND[e.kind], id: e.id, packets: e.seqs.length, ...sequenceStats(e.seqs, e.bits),
        medianRssiDbm: median(e.rssi), minRssiDbm: Math.min(...e.rssi), maxRssiDbm: Math.max(...e.rssi), sentPowerDbm: e.sentPowerDbm, byChannel: e.channels })),
    };
  }
}
