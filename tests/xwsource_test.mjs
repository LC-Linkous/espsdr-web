// The signal source's formats, page side, against bytes written by the
// firmware's own C code (fixtures/xwsrc_vectors.json).
//   node tests/xwsource_test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRecord, fromBle, fromZ154, fromWifi, sourceOf, sequenceStats, crc32, encodeSettings, decodeSettings, settingsPart, DEFAULT_SETTINGS, FLAG } from '../web/js/decode/xwsource.js';

const v = JSON.parse(readFileSync(new URL('../fixtures/xwsrc_vectors.json', import.meta.url), 'utf8'));
const hex = h => Uint8Array.from(h.match(/../g), b => parseInt(b, 16)), toHex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

assert.equal(crc32(new TextEncoder().encode('123456789')).toString(16), v.crc32_of_123456789);

// the record, as the firmware wrote it
const want = { kind: 'ble', id: v.record.id, seq: v.record.seq, powerDbm: v.record.power, channel: v.record.channel };
assert.deepEqual(parseRecord(hex(v.record_full)), want);
assert.equal(parseRecord(hex('585702013412efcdab89fc25')), null, 'another version is not ours');
assert.equal(parseRecord(hex('5857010934')), null);

// each frame the firmware builds is recognised, and nothing else is
assert.deepEqual(fromBle(hex(v.ble_adv_data)), want);
assert.deepEqual(fromBle(hex('4225' + 'aabbccddeeff' + v.ble_adv_data)), want, 'inside a whole advertising PDU too');
assert.equal(fromBle(hex('0201060aff4c001005')), null, 'an Apple advertisement is not ours');
const zbuf = hex(v.z154_tx_buffer), psdu = Uint8Array.from([...zbuf.subarray(1), 0, 0]);        // what is on the air: the buffer without its length byte, plus FCS
assert.equal(zbuf[0], psdu.length, 'the length byte counts the PSDU including the FCS');
assert.deepEqual(fromZ154(psdu), { kind: 'z154', id: v.record.id & 0xff, seq: v.record.seq & 0xffff, seqBits: 16, powerDbm: v.record.power, channel: 15 });
assert.equal(fromZ154(hex('6188aa34125678' + '0000000000000000')), null, 'an ordinary Zigbee frame is not ours');
assert.deepEqual(fromWifi(hex(v.wifi_frame)), { ...want, kind: 'wifi', channel: 6 });
assert.equal(fromWifi(hex('80000000ffffffffffff' + 'aabbccddeeff'.repeat(2) + '0000' + '00'.repeat(12))), null);
assert.deepEqual(sourceOf({ decoder: 'ble-adv', raw: v.ble_adv_data }), want, 'from a decoded packet with hex raw bytes');
assert.equal(sourceOf({ decoder: 'ble-adv', raw: null }), null); assert.equal(sourceOf({ decoder: 'ieee802154', raw: v.ble_adv_data }), null);

// settings: the page writes exactly what the firmware writes, and reads it back
assert.equal(toHex(encodeSettings()), v.config_default, 'default settings are byte-identical to the firmware\'s');
const f = v.config_custom_fields;
const custom = { autostart: !!(f.flags & FLAG.autostart), ble: !!(f.flags & FLAG.ble), z154: !!(f.flags & FLAG.z154), wifi: !!(f.flags & FLAG.wifi), cycle: !!(f.flags & FLAG.cycle),
  powerDbm: f.power, id: f.id, bleIntervalMs: f.bleIntervalMs, wifiRate: 'cycle', wifi5Channels: [36, 149], country: f.country };
assert.equal(toHex(encodeSettings(custom)), v.config_custom, 'custom settings too');
const back = decodeSettings(hex(v.config_custom));
assert.equal(back.id, f.id); assert.equal(back.powerDbm, f.power); assert.equal(back.wifiRate, 'cycle'); assert.deepEqual(back.wifi5Channels, [36, 149]); assert.equal(back.cycle, true); assert.equal(back.z154, false);
assert.deepEqual(decodeSettings(encodeSettings()), DEFAULT_SETTINGS);
const flipped = hex(v.config_custom); flipped[9] ^= 1; assert.equal(decodeSettings(flipped), null, 'a changed byte fails the CRC');
assert.equal(decodeSettings(new Uint8Array(32).fill(0xff)), null, 'erased flash is not settings');
// clamping and the no-DFS rule, as in the firmware
const wild = decodeSettings(encodeSettings({ powerDbm: 60, bleIntervalMs: 1, wifi5Channels: [100, 44, 52], country: 'x!' }));
assert.equal(wild.powerDbm, 20); assert.equal(wild.bleIntervalMs, 20); assert.deepEqual(wild.wifi5Channels, [44]); assert.equal(wild.country, '01');
const part = settingsPart({ id: 7 }); assert.equal(part.length, 4096); assert.equal(part[32], 0xff); assert.equal(decodeSettings(part).id, 7);

// sequence numbers: distinct seen over the stretch they cover, including a 16-bit counter rolling over
assert.deepEqual(sequenceStats([10, 12, 12, 19]), { seen: 3, span: 10, share: 0.3 });
assert.deepEqual(sequenceStats([65534, 65535, 1, 3], 16), { seen: 4, span: 6, share: 0.6667 });
assert.deepEqual(sequenceStats([]), { seen: 0, span: 0, share: null });
console.log('xwsource ok: records and frames match the firmware\'s bytes, settings are byte-identical, CRC, clamping, sequence stats');
