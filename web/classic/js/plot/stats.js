'use strict';

/*
 * stats.js — the row of numeric readouts under the instrument.
 *
 * Two of these are the data-rate truth the audit asked to surface:
 *   bursts / s  the real capture cadence (link-bound: ~6/s on hardware at
 *               8-bit, where the simulator shows ~22/s)
 *   % duty      the duty cycle = (air time per burst) × (bursts/s). A burst is
 *               one short window (e.g. 1.0 ms at 16 MS/s), and the link spends
 *               the rest of the time shipping it, so you are only listening a
 *               fraction of a percent of the time. This is why decoding is a
 *               sampling game, and why a lower sample rate (a longer window)
 *               catches more.
 */

import { $ } from './dom.js';
import { Cal } from './cal.js';

export class Stats {
  constructor() { this.frames = 0; this.lastStat = performance.now(); this.lastAirUs = 0; }

  /** One live capture: count it for the cadence readout, derive duty, show the rest. */
  update(cap) {
    this.frames++;
    if (cap.captureUs != null) this.lastAirUs = cap.captureUs;
    const now = performance.now();
    if (now - this.lastStat > 500) {
      const bps = this.frames / (now - this.lastStat) * 1000;
      $('#fps').textContent = bps.toFixed(1);
      // duty % = air seconds per wall second = airUs(µs/burst) × bps / 1e6 × 100
      const duty = this.lastAirUs * bps / 1e4;
      $('#duty').textContent = duty >= 1 ? duty.toFixed(1) : duty.toFixed(2);
      this.frames = 0; this.lastStat = now;
    }
    this.show({ peakMHz: cap.peakHz / 1e6, peakDb: cap.peakDb, retries: cap.retries, rbwKHz: cap.rate / cap.fft / 1e3 });
  }

  /** Set the per-capture readouts directly. Missing fields are left alone. */
  show({ peakMHz, peakDb, retries, rbwKHz }) {
    if (rbwKHz != null) $('#rbw').textContent = rbwKHz >= 100 ? rbwKHz.toFixed(0) : rbwKHz.toFixed(1);
    if (peakMHz != null) $('#peak').textContent = Number(peakMHz).toFixed(2);
    if (peakDb != null) { $('#peakdb').textContent = Cal.toDisplay(Number(peakDb)).toFixed(0); $('#peakUnit').textContent = 'peak ' + Cal.unit(); }
    if (retries != null) $('#retries').textContent = retries;
  }

  fps(text) { $('#fps').textContent = text; }
}
