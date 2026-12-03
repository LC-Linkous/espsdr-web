'use strict';

/*
 * cal.js — amplitude calibration. The radio reports uncalibrated dBFS; a
 * one-point reference turns that into approximate dBm:  dBm = dBFS + offset.
 *
 * Calibration only shifts ABSOLUTE level readouts (spectrum peak, marker
 * levels, per-packet RSSI). Everything relative — SNR, marker Δ, the
 * occupancy "dB over the floor" threshold — is a ratio and is deliberately
 * left alone, so turning calibration on never changes those numbers.
 *
 * It's a single-point, single-tone reference, so integrated-power readouts
 * (e.g. power between two markers) become approximate dBm; they're labelled
 * dBm all the same, which is the honest level of precision here.
 */

export const Cal = {
  offset: 0,        // dB added to dBFS to get dBm
  dbm: false,       // show dBm (calibrated) vs raw dBFS

  toDisplay(dbfs) { return this.dbm ? dbfs + this.offset : dbfs; },
  unit() { return this.dbm ? 'dBm' : 'dBFS'; },
  /** "−42 dBm" / "−42 dBFS" */
  format(dbfs, digits = 0) { return `${this.toDisplay(dbfs).toFixed(digits)} ${this.unit()}`; },

  /** Set the offset so a measured peak reads as a known level. */
  calibrate(peakDbfs, knownDbm) { this.offset = knownDbm - peakDbfs; this.dbm = true; return this.offset; },
};
