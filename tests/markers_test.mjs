// Markers: numbering, the range pair, peak search, the channel lookup and the CSV.
//   node tests/markers_test.mjs
import assert from 'node:assert/strict';
globalThis.document = { querySelector: () => null };
const { SpectrumView, MAX_MARKERS } = await import('../web/js/plot/spectrum.js');
const { channelAt, markersCsv } = await import('../web/js/ui/markers.js');

// a SpectrumView without a canvas: only the marker methods are used
const sv = Object.create(SpectrumView.prototype);
Object.assign(sv, { markers: [], range: null, markersChanged: false, axis: { lo: 2400, hi: 2480, n: 81 }, log() {}, avg: null });

assert.equal(MAX_MARKERS, 8);
const a = sv.addMarker(2412), b = sv.addMarker(2437.123), c = sv.addMarker(2462);
assert.deepEqual([a.id, b.id, c.id, b.mhz], [1, 2, 3, 2437.12]);
assert.deepEqual(sv.rangePair().map(m => m.id), [1, 2], 'with no choice, the first two markers are the range');
sv.setRange(3, 1); assert.deepEqual(sv.rangePair().map(m => m.id), [3, 1]);
sv.removeMarker(1); assert.deepEqual(sv.rangePair().map(m => m.id), [2, 3], 'removing an end falls back to the first two');
assert.equal(sv.addMarker(2420).id, 1, 'the freed number is reused'); assert.deepEqual(sv.markers.map(m => m.id), [1, 2, 3]);
sv.toggleMarker(2420.5); assert.deepEqual(sv.markers.map(m => m.id), [2, 3], 'shift-click on a marker removes it');
sv.toggleMarker(2470); assert.equal(sv.markers.length, 3);
for (let k = 0; k < 10; k++) sv.addMarker(2401 + k);
assert.equal(sv.markers.length, MAX_MARKERS, 'never more than eight');
assert.equal(sv.addMarker(2450), null);
sv.moveMarker(2, 2440.557); assert.equal(sv.markers.find(m => m.id === 2).mhz, 2440.56);
sv.clearMarkers(); assert.equal(sv.markers.length, 0); assert.equal(sv.rangePair(), null);

// peak search walks down the peaks when existing markers are skipped
sv.avg = new Float32Array(81).fill(-90); sv.avg[10] = -30; sv.avg[50] = -40; sv.avg[70] = -50;
assert.equal(sv.peakMHz(), 2410);
sv.addMarker(sv.peakMHz(2)); assert.equal(sv.peakMHz(2), 2450); sv.addMarker(sv.peakMHz(2)); assert.equal(sv.peakMHz(2), 2470);

// channel lookup follows the overlay that is shown
assert.equal(channelAt(2437, 'wifi'), 'Wi‑Fi 6'); assert.equal(channelAt(5220, 'wifi'), 'Wi‑Fi 44'); assert.equal(channelAt(2402, 'ble'), 'BLE 37');
assert.equal(channelAt(2440, 'wifi'), 'Wi‑Fi 7', 'overlapping channels: nearest centre'); assert.equal(channelAt(3000, 'wifi'), '');

// CSV
const ms = [{ id: 1, mhz: 2412, db: -40, holdDb: -35 }, { id: 2, mhz: 2437, db: -52.5, holdDb: null }, { id: 3, mhz: 2600, db: null, holdDb: null }];
assert.deepEqual(markersCsv(ms, 1, 'wifi').trim().split('\n'), [
  'marker,freq_mhz,level_dbfs,hold_dbfs,delta_mhz,delta_db,channel',
  'M1,2412.00,-40.0,-35.0,,,Wi‑Fi 1', 'M2,2437.00,-52.5,,25.00,-12.5,Wi‑Fi 6', 'M3,2600.00,,,188.00,,']);
console.log('markers ok: eight numbered markers, range pair, peak search, channel lookup, CSV');
