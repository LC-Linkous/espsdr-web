// SPDX-License-Identifier: GPL-3.0-only
/**
 * The espsdr-web signal source, seen from the page: recognising its test
 * packets among decoded ones, and writing the settings block the Firmware
 * page puts on the board.
 *
 * The firmware's own definition is firmware/sigsrc/main/xw_proto.h. The two
 * are held together by fixtures/xwsrc_vectors.json, which is written by the
 * firmware's C code and checked here by tests/xwsource_test.mjs.
 */
export const KIND = { 1: 'ble', 2: 'z154', 3: 'wifi' };
export const POWER_UNSET = 127;
export const FLAG = { autostart: 0x01, ble: 0x02, z154: 0x04, wifi: 0x08, cycle: 0x10 };
export const WIFI_RATE = { '1': 0, '6': 1, '24': 2, '54': 3, cycle: 255 };
export const CFG_LEN = 32;

const i8 = v => v << 24 >> 24;
const fromHex = h => Uint8Array.from((h || '').match(/../g) || [], b => parseInt(b, 16));
const find = (bytes, pattern, from = 0) => { outer: for (let k = from; k + pattern.length <= bytes.length; k++) { for (let j = 0; j < pattern.length; j++) if (pattern[j] != null && bytes[k + j] !== pattern[j]) continue outer; return k; } return -1; };

/** The 12-byte record at `o`: 'X' 'W' version kind id(u16) seq(u32) power(i8) channel. Null if it is not one. */
export function parseRecord(b, o = 0) {
  if (o < 0 || o + 12 > b.length || b[o] !== 0x58 || b[o + 1] !== 0x57 || b[o + 2] !== 1 || !KIND[b[o + 3]]) return null;
  const power = i8(b[o + 10]);
  return { kind: KIND[b[o + 3]], id: b[o + 4] | (b[o + 5] << 8), seq: (b[o + 6] | (b[o + 7] << 8) | (b[o + 8] << 16) | (b[o + 9] << 24)) >>> 0, powerDbm: power === POWER_UNSET ? null : power, channel: b[o + 11] || null };
}

/** In BLE advertising data (or a whole PDU): manufacturer data, company 0xFFFF, then the record. */
export function fromBle(bytes) {
  const k = find(bytes, [0x0f, 0xff, 0xff, 0xff, 0x58, 0x57]);
  return k < 0 ? null : parseRecord(bytes, k + 4);
}

/** In an 802.15.4 PSDU: frame control 0x0801, PAN 0x5758, broadcast, then the 6-byte compact record. */
export function fromZ154(psdu) {
  if (psdu.length < 13 || psdu[0] !== 0x01 || psdu[1] !== 0x08 || psdu[3] !== 0x58 || psdu[4] !== 0x57 || psdu[5] !== 0xff || psdu[6] !== 0xff || psdu[7] !== 0x58) return null;
  const power = i8(psdu[11]);
  return { kind: 'z154', id: psdu[8], seq: psdu[9] | (psdu[10] << 8), seqBits: 16, powerDbm: power === POWER_UNSET ? null : power, channel: psdu[12] || null };
}

/** In a Wi-Fi frame: sent from 02:58:57:xx:xx:01, with the record as its body. */
export function fromWifi(frame) {
  if (frame.length < 36 || frame[10] !== 0x02 || frame[11] !== 0x58 || frame[12] !== 0x57 || frame[15] !== 0x01) return null;
  return parseRecord(frame, 24);
}

/** The source record carried by a decoded packet (uses its raw bytes), or null: most packets are not ours. */
export function sourceOf(p) {
  if (!p || !p.raw) return null;
  const b = typeof p.raw === 'string' ? fromHex(p.raw) : p.raw;
  return p.decoder === 'ble-adv' ? fromBle(b) : p.decoder === 'ieee802154' ? fromZ154(b) : p.decoder && p.decoder.startsWith('wifi') ? fromWifi(b) : null;
}

/**
 * What a set of received sequence numbers says: how many distinct packets
 * were seen out of how many were sent in between. A burst receiver listens a
 * few percent of the time, so "share" is mostly that, not packet loss.
 */
export function sequenceStats(seqs, bits = 32) {
  if (!seqs.length) return { seen: 0, span: 0, share: null };
  const mod = bits >= 32 ? 2 ** 32 : 2 ** bits, uniq = [...new Set(seqs)];
  // unwrap around the first value, so a counter that rolled over mid-run is still one stretch
  const first = seqs[0], rel = uniq.map(s => { let d = (s - first + mod) % mod; if (d > mod / 2) d -= mod; return d; });
  const span = Math.max(...rel) - Math.min(...rel) + 1;
  return { seen: uniq.length, span, share: +(uniq.length / span).toFixed(4) };
}

// ---- the settings block (32 bytes, little-endian, CRC-32 over the first 28) ----
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) { crc ^= b; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (~crc) >>> 0;
}
const bitmap = (list, first, last) => (list || []).reduce((m, ch) => ch >= first && ch <= last ? m | (1 << (ch - first)) : m, 0);
export const WIFI5_ALLOWED = [36, 40, 44, 48, 149, 153, 157, 161, 165];      // no DFS channels, ever

export const DEFAULT_SETTINGS = {
  autostart: true, ble: true, z154: true, wifi: false, cycle: false, powerDbm: 0, id: 1,
  bleIntervalMs: 100, z154IntervalMs: 50, wifiIntervalMs: 50, wifiRate: '1', dwellMs: 2000,
  z154Channels: [15, 20, 25, 26], wifiChannels: [1, 6, 11], wifi5Channels: [], country: '01',
};

/** Settings (see DEFAULT_SETTINGS) as the 32 bytes the firmware reads. Out-of-range values are clamped as the firmware would. */
export function encodeSettings(s0 = {}) {
  const s = { ...DEFAULT_SETTINGS, ...s0 }, out = new Uint8Array(CFG_LEN), v = new DataView(out.buffer);
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(x) || 0)));
  out.set([0x58, 0x57, 0x43, 0x31]);                                          // "XWC1"
  out[4] = (s.autostart ? FLAG.autostart : 0) | (s.ble ? FLAG.ble : 0) | (s.z154 ? FLAG.z154 : 0) | (s.wifi ? FLAG.wifi : 0) | (s.cycle ? FLAG.cycle : 0);
  v.setInt8(5, clamp(s.powerDbm, -24, 20));
  v.setUint16(6, clamp(s.id, 0, 65535), true);
  v.setUint16(8, clamp(s.bleIntervalMs, 20, 10000), true); v.setUint16(10, clamp(s.z154IntervalMs, 10, 10000), true); v.setUint16(12, clamp(s.wifiIntervalMs, 10, 10000), true);
  out[14] = WIFI_RATE[String(s.wifiRate)] ?? 0; out[15] = clamp(s.dwellMs / 100, 2, 250);
  v.setUint16(16, bitmap(s.z154Channels, 11, 26), true); v.setUint16(18, bitmap(s.wifiChannels, 1, 13), true);
  (s.wifi5Channels || []).filter(c => WIFI5_ALLOWED.includes(c)).slice(0, 4).forEach((c, k) => { out[20 + k] = c; });
  const cc = /^[0-9A-Z]{2}$/.test(s.country || '') ? s.country : '01';
  out[24] = cc.charCodeAt(0); out[25] = cc.charCodeAt(1);
  v.setUint32(28, crc32(out.subarray(0, 28)), true);
  return out;
}

/** The reverse, or null if the magic or CRC is wrong. */
export function decodeSettings(b) {
  if (!b || b.length < CFG_LEN || String.fromCharCode(...b.subarray(0, 4)) !== 'XWC1') return null;
  const v = new DataView(b.buffer, b.byteOffset, CFG_LEN);
  if (v.getUint32(28, true) !== crc32(b.subarray(0, 28))) return null;
  const bits = (m, first) => Array.from({ length: 16 }, (_, k) => m & (1 << k) ? first + k : 0).filter(Boolean);
  return {
    autostart: !!(b[4] & FLAG.autostart), ble: !!(b[4] & FLAG.ble), z154: !!(b[4] & FLAG.z154), wifi: !!(b[4] & FLAG.wifi), cycle: !!(b[4] & FLAG.cycle),
    powerDbm: v.getInt8(5), id: v.getUint16(6, true), bleIntervalMs: v.getUint16(8, true), z154IntervalMs: v.getUint16(10, true), wifiIntervalMs: v.getUint16(12, true),
    wifiRate: Object.keys(WIFI_RATE).find(k => WIFI_RATE[k] === b[14]) ?? '1', dwellMs: b[15] * 100,
    z154Channels: bits(v.getUint16(16, true), 11), wifiChannels: bits(v.getUint16(18, true), 1), wifi5Channels: [...b.subarray(20, 24)].filter(Boolean),
    country: String.fromCharCode(b[24], b[25]),
  };
}

/** The settings block padded to a whole flash sector, ready to be written at the partition's offset. */
export function settingsPart(settings, size = 4096) {
  const out = new Uint8Array(size).fill(0xff); out.set(encodeSettings(settings)); return out;
}
