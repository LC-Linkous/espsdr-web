// SPDX-License-Identifier: GPL-3.0-only
/**
 * Who has been heard: one entry per device, built from decoded packets.
 *
 * A device is an address where the protocol has one. Where it does not (the
 * OFDM airtime decoder reads headers, not addresses), packets are grouped by
 * what can be known instead: their type and channel.
 */
export const deviceKey = p => p.addr && p.addr !== '—' ? p.addr : `${p.type || 'packet'} · ch ${p.channel}`;

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

export class DeviceBook {
  /** @param history how many packets of level history to keep per device */
  constructor({ history = 400 } = {}) { this.history = history; this.devices = new Map(); }

  /** Record a packet; returns its device entry. */
  add(p) {
    const key = deviceKey(p);
    let d = this.devices.get(key);
    if (!d) {
      d = { key, addr: p.addr && p.addr !== '—' ? p.addr : null, name: null, kind: p.type || '', decoder: p.decoder || '', count: 0, first: p.t, last: p.t, rssi: null, snr: null, channels: new Set(), hist: [] };
      this.devices.set(key, d);
    }
    d.count++; d.last = p.t; d.kind = p.type || d.kind;
    if (p.rssiDbfs != null) d.rssi = p.rssiDbfs;
    if (p.snrDb != null) d.snr = p.snrDb;
    if (p.channel != null) d.channels.add(p.channel);
    if (p.fields?.name) d.name = p.fields.name;
    d.hist.push({ t: p.t, rssi: p.rssiDbfs ?? null, snr: p.snrDb ?? null });
    if (d.hist.length > this.history) d.hist.splice(0, d.hist.length - this.history);
    return d;
  }

  get(key) { return this.devices.get(key) || null; }
  get size() { return this.devices.size; }
  clear() { this.devices.clear(); }
  /** Most recently heard first. */
  list() { return [...this.devices.values()].sort((a, b) => b.last - a.last); }

  /**
   * The usual gap between a device's packets, in seconds: the median of the
   * gaps in its history, or null with fewer than three packets. Burst captures
   * miss most packets, so this is an upper bound on the real interval, not a
   * measurement of it.
   */
  static interval(d) {
    if (!d || d.hist.length < 3) return null;
    const gaps = []; for (let i = 1; i < d.hist.length; i++) gaps.push(d.hist[i].t - d.hist[i - 1].t);
    return median(gaps);
  }
}
