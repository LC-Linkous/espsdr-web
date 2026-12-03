// Amplitude calibration: dBm = dBFS + offset on absolute readouts; relative
// metrics (SNR, Δ, thresholds) never touch Cal, so they can't shift.
//   node tests/cal_test.mjs
import assert from 'node:assert/strict';
import { Cal } from '../web/js/plot/cal.js';

// default: raw dBFS
Cal.offset = 0; Cal.dbm = false;
assert.equal(Cal.format(-42), '-42 dBFS');
assert.equal(Cal.toDisplay(-42), -42);
assert.equal(Cal.unit(), 'dBFS');

// one-point calibration: a -12 dBFS peak known to be -30 dBm → offset -18
const off = Cal.calibrate(-12, -30);
assert.equal(off, -18);
assert.equal(Cal.dbm, true);
assert.equal(Cal.format(-12), '-30 dBm', 'the calibrated peak reads as the known level');
assert.equal(Cal.format(-60), '-78 dBm', 'the offset is applied uniformly');

// a relative delta between two levels is unchanged by calibration
const a = -20, b = -35;
assert.equal(Cal.toDisplay(a) - Cal.toDisplay(b), a - b, 'differences are offset-invariant');

// turning units back to dBFS restores raw numbers (offset retained for later)
Cal.dbm = false;
assert.equal(Cal.format(-12), '-12 dBFS');
assert.equal(Cal.offset, -18, 'offset is kept when toggling units');

Cal.offset = 0; Cal.dbm = false;   // leave the singleton clean for other imports
console.log('cal ok: dBm offset applied to absolute levels, deltas invariant');
