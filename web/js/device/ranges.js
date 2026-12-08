// SPDX-License-Identifier: GPL-3.0-only
/**
 * Where each chip family has actually been seen to receive.
 *
 * The firmware accepts any frequency from 100 to 6000 MHz on every chip and
 * has no reliable lock indicator, so "the board took the frequency" says
 * nothing. These ranges are upstream ESP-SDR's own measurement (a CW tone over
 * the air, one board per chip, October 2026; docs/rx-controls.md, "Measured
 * reception range", at commit 3ab3b65). They are tested points joined into
 * ranges, not guarantees: between two tested points that both worked the
 * range is assumed to hold, and beyond the last one it is assumed not to.
 *
 * One point is this project's own: the C5's upper edge is 5805 MHz, not
 * upstream's 5800, because an ESP32-C5 decoded Wi-Fi frames whose announced
 * airtime matched their measured length on channel 161 (5805 MHz) on
 * 8 December 2026 (hardware-log/). Channel 165 (5825 MHz) showed signal but
 * no confirmed frame, so it stays outside.
 */
export const RX_RANGES = {
  C2: [[1850, 2950]],
  ESP32: [[1850, 2850]],
  C3: [[1850, 2750]], S2: [[1850, 2750]], S3: [[1850, 2750]],
  C6: [[1950, 2850]],
  C61: [[2200, 2850]], S31: [[2200, 2850]],
  C5: [[2200, 2650], [5180, 5805]],     // 5805: this project's own measurement, see below
  H2: [[2300, 2650]],
};

/** true / false for a family in the table; null when the family is unknown (no claim either way). */
export function receives(family, mhz) {
  const r = RX_RANGES[family];
  return r ? r.some(([lo, hi]) => mhz >= lo && mhz <= hi) : null;
}
export const supports5GHz = family => (RX_RANGES[family] || []).some(([lo]) => lo >= 4900);
export const rangeText = family => (RX_RANGES[family] || []).map(([lo, hi]) => `${lo} to ${hi} MHz`).join(' and ');
