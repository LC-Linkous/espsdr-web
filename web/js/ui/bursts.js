// SPDX-License-Identifier: GPL-3.0-only
/**
 * A short memory of captures, so a decoded packet can be traced back to the
 * burst of I/Q it came from.
 *
 * Every capture goes into a small ring of the most recent ones. When the
 * decoder reports packets for a capture, that capture is promoted to the kept
 * set, which is larger and only evicts its oldest entry. A burst that decoded
 * nothing simply falls off the ring. Keys are the capture sequence numbers
 * the page already stamps on each capture (and now on each packet as `burst`).
 */
export class BurstStore {
  /** @param recent ring size for undecided captures; @param kept how many decoded bursts to hold */
  constructor({ recent = 48, kept = 120 } = {}) {
    this.maxRecent = recent; this.maxKept = kept;
    this.recent = new Map(); this.kept = new Map();   // Maps iterate in insertion order: the first key is the oldest
  }

  /** Remember a capture: { seq, t, bins, center, rate, iq, meta }. */
  add(frame) {
    this.recent.set(frame.seq, frame);
    while (this.recent.size > this.maxRecent) this.recent.delete(this.recent.keys().next().value);
  }

  /** Promote a capture to the kept set. Returns the frame, or null if it has already gone. */
  keep(seq) {
    const frame = this.kept.get(seq) || this.recent.get(seq);
    if (!frame) return null;
    this.recent.delete(seq);
    this.kept.delete(seq); this.kept.set(seq, frame);  // re-insert: most recently wanted is evicted last
    while (this.kept.size > this.maxKept) this.kept.delete(this.kept.keys().next().value);
    return frame;
  }

  get(seq) { return this.kept.get(seq) || this.recent.get(seq) || null; }
  has(seq) { return this.kept.has(seq) || this.recent.has(seq); }
  clear() { this.recent.clear(); this.kept.clear(); }
  get size() { return this.recent.size + this.kept.size; }
}
