// The device book and the trace set: the models behind the dock's Devices tab
// and the Trace workspace.
//   node tests/traces_devices_test.mjs
import { DeviceBook, deviceKey } from '../web/js/ui/devices.js';
import { TraceSet, SLOTS } from '../web/js/ui/traces.js';
import assert from 'node:assert/strict';

// ---- devices ----
const pk = (addr, t, over = {}) => ({ addr, t, type: 'ADV_IND', channel: 37, rssiDbfs: -40, snrDb: 12, fields: {}, ...over });
assert.equal(deviceKey(pk('AA:BB', 0)), 'AA:BB');
assert.equal(deviceKey({ addr: '—', type: 'OFDM 24M', channel: 36 }), 'OFDM 24M · ch 36', 'no address: grouped by type and channel');
const book = new DeviceBook({ history: 5 });
book.add(pk('AA', 1)); book.add(pk('BB', 2, { fields: { name: 'RoomSensor' } })); book.add(pk('AA', 3, { channel: 39, rssiDbfs: -35 }));
const a = book.get('AA');
assert.equal(a.count, 2); assert.equal(a.last, 3); assert.equal(a.rssi, -35); assert.deepEqual([...a.channels], [37, 39]);
assert.equal(book.get('BB').name, 'RoomSensor');
assert.deepEqual(book.list().map(d => d.key), ['AA', 'BB'], 'most recently heard first');
assert.equal(DeviceBook.interval(a), null, 'too few packets to say');
for (let t = 4; t <= 12; t += 2) book.add(pk('AA', t));
assert.equal(a.hist.length, 5, 'history is capped'); assert.equal(a.count, 7, 'the count is not');
assert.equal(DeviceBook.interval(a), 2);
book.clear(); assert.equal(book.size, 0);

// ---- traces: one packet each from several devices ----
const ts = new TraceSet();
const A = ts.add('AA'), B = ts.add('BB');
assert.deepEqual([A.id, B.id, A.mode], ['A', 'B', 'newest']);
const p1 = pk('AA', 10), f1 = { seq: 1 };
assert.deepEqual(ts.onPacket('AA', p1, f1).map(t => t.id), ['A']);
assert.equal(A.packet, p1); assert.equal(A.frame, f1, 'the trace holds the burst itself'); assert.equal(B.packet, null);
assert.deepEqual(ts.onPacket('ZZ', pk('ZZ', 11), {}), [], 'an untraced device moves nothing');

// ---- several packets from one device: pin this one, keep following in another letter ----
ts.pin('A');
const C = ts.add('AA');                                   // a second trace on the same device, following the newest
const p2 = pk('AA', 12);
assert.deepEqual(ts.onPacket('AA', p2, { seq: 2 }).map(t => t.id), ['C'], 'the pinned trace stays, the following one moves');
assert.equal(A.packet, p1); assert.equal(C.packet, p2);
const D = ts.add('AA', { packet: p2, frame: { seq: 2 }, pinned: true });
assert.deepEqual([D.id, D.mode, D.packet], ['D', 'pinned', p2]);
assert.deepEqual(ts.forDevice('AA').map(t => t.id), ['A', 'C', 'D']);
assert.deepEqual(ts.deviceKeys(), ['AA', 'BB'], 'a device traced three times is still one device');
assert.equal(ts.letterOf('AA'), 'A'); assert.equal(ts.letterOf('nope'), null);
assert.ok(ts.full); assert.equal(ts.add('CC'), null, 'four letters, no fifth');

// ---- letters are reused, pinning needs a packet ----
assert.ok(ts.remove('B')); assert.ok(!ts.remove('B'));
const again = ts.add('CC'); assert.equal(again.id, 'B', 'the freed letter is the next one handed out');
ts.pin('B'); assert.equal(again.mode, 'newest', 'nothing to pin yet');
ts.follow('A'); assert.equal(A.mode, 'newest');
assert.equal(ts.add('DD', { pinned: true }), null);
ts.clear(); assert.deepEqual(ts.list(), []); assert.equal(SLOTS.length, 4);
console.log('traces + devices ok: device book, four lettered traces, several packets from one device');
