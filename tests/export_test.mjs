// pcap export per decoder: correct link type and on-air byte assembly.
//   node tests/export_test.mjs
import assert from 'node:assert/strict';
import { toPcap, toJson } from '../web/js/decode/export.js';

const rd32 = (b, o) => b[o] | (b[o+1]<<8) | (b[o+2]<<16) | (b[o+3]<<24);

// --- 802.15.4: LINKTYPE 195, record = PSDU + FCS (LSB first), no PHY header ---
const z = { t: 1.5, raw: '6188', crc: 0xabcd, channel: 15, decoder: 'ieee802154' };
const { bytes: zp, skipped: zskip } = toPcap([z], 'ieee802154');
assert.equal(rd32(zp, 20), 195, 'link type IEEE802_15_4_WITHFCS');
assert.equal(zskip, 0);
const zlen = rd32(zp, 24 + 8);                       // captured length of record 0
assert.equal(zlen, 4, 'PSDU(2) + FCS(2)');
const zrec = zp.slice(24 + 16, 24 + 16 + zlen);
assert.deepEqual([...zrec], [0x61, 0x88, 0xcd, 0xab], 'MPDU bytes + FCS little-endian');

// --- BLE still LINKTYPE 251, AA prefix + CRC (MSB first) ---
const b = { t: 0, raw: '0201', crc: 0x112233, decoder: 'ble-adv' };
const { bytes: bp } = toPcap([b], 'ble-adv');
assert.equal(rd32(bp, 20), 251, 'link type BLUETOOTH_LE_LL');
const blen = rd32(bp, 24 + 8);
assert.equal(blen, 4 + 2 + 3);
const brec = bp.slice(24 + 16, 24 + 16 + blen);
assert.deepEqual([...brec.slice(0, 4)], [0xd6, 0xbe, 0x89, 0x8e], 'adv access address');
assert.deepEqual([...brec.slice(6)], [0x11, 0x22, 0x33], 'CRC MSB first');

// --- Wi-Fi: LINKTYPE 105, record = MAC frame + FCS (LSB first) ---
const w = { t: 2, raw: '8000abcd', fcs: 0x11223344, channel: 6, decoder: 'wifi-dsss' };
const { bytes: wp } = toPcap([w], 'wifi-dsss');
assert.equal(rd32(wp, 20), 105, 'link type IEEE802_11');
const wlen = rd32(wp, 24 + 8);
assert.equal(wlen, 4 + 4, 'MAC(4) + FCS(4)');
const wrec = wp.slice(24 + 16, 24 + 16 + wlen);
assert.deepEqual([...wrec], [0x80, 0x00, 0xab, 0xcd, 0x44, 0x33, 0x22, 0x11], 'MAC bytes + FCS little-endian');

// truncated packets (no raw) are counted as skipped, not written
assert.equal(toPcap([{ t: 0, truncated: true }], 'ieee802154').skipped, 1);

// unknown decoder → explicit error, never a silent bad file
assert.throws(() => toPcap([z], 'wifi-ofdm'), /no pcap link type/);

// JSON export carries the upper-layer dissection and stays clean (no typed-array blobs)
const json = JSON.parse(toJson([{ channel: 15, type: 'Data', addr: '0x1 → 0x2',
  fields: { proto: 'Zigbee', summary: 'Zigbee: data 0x1→0x2' }, raw: '6188', crc: 0xabcd }]));
assert.equal(json.count, 1);
assert.equal(json.packets[0].fields.proto, 'Zigbee');
assert.ok(!('payload' in json.packets[0]), 'no raw byte array in JSON');

console.log('export ok: Wi-Fi pcap (link 105), 802.15.4 pcap (link 195, FCS LE), BLE pcap (link 251), JSON clean');
