// SPDX-License-Identifier: GPL-3.0-only
/**
 * Traces: up to four things being followed at once, lettered A to D.
 *
 * A trace is a device plus a mode. In "newest" mode it shows the latest
 * packet heard from that device and moves on when another arrives. "Pinned"
 * stays on one packet. The two cover both ways of comparing: one packet each
 * from several devices (a trace per device), or several packets from one
 * device (several traces on the same device, each pinned to a different
 * packet, optionally with one still following the newest).
 *
 * A trace holds its packet's burst directly, so a pinned packet stays
 * viewable after the burst memory has moved on.
 */
export const SLOTS = ['A', 'B', 'C', 'D'];

export class TraceSet {
  constructor(max = SLOTS.length) { this.max = Math.min(max, SLOTS.length); this.traces = []; }

  list() { return [...this.traces].sort((a, b) => a.id.localeCompare(b.id)); }
  byId(id) { return this.traces.find(t => t.id === id) || null; }
  forDevice(key) { return this.list().filter(t => t.key === key); }
  get full() { return this.traces.length >= this.max; }
  /** Device keys being traced, each once, in letter order. */
  deviceKeys() { return [...new Set(this.list().map(t => t.key))]; }
  /** The letter a device is shown under where one colour must stand for it: its first trace. */
  letterOf(key) { return this.forDevice(key)[0]?.id ?? null; }

  /**
   * Start a trace. With a packet and `pinned`, it stays on that packet;
   * otherwise it follows the device's newest (starting from `packet` if given).
   * Returns the trace, or null when all letters are in use.
   */
  add(key, { packet = null, frame = null, pinned = false } = {}) {
    const id = SLOTS.slice(0, this.max).find(s => !this.byId(s));
    if (!id) return null;
    const trace = { id, key, mode: pinned && packet ? 'pinned' : 'newest', packet, frame };
    this.traces.push(trace);
    return trace;
  }
  remove(id) { const n = this.traces.length; this.traces = this.traces.filter(t => t.id !== id); return this.traces.length < n; }
  clear() { this.traces = []; }

  /** Stay on the packet the trace is showing now. Nothing to pin yet: stays in newest mode. */
  pin(id) { const t = this.byId(id); if (t && t.packet) t.mode = 'pinned'; return t; }
  follow(id) { const t = this.byId(id); if (t) t.mode = 'newest'; return t; }

  /** A packet arrived for device `key`: every trace following that device moves to it. Returns those traces. */
  onPacket(key, packet, frame) {
    const moved = [];
    for (const t of this.traces) if (t.key === key && t.mode === 'newest') { t.packet = packet; t.frame = frame ?? null; moved.push(t); }
    return moved;
  }
}
