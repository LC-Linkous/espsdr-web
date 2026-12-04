'use strict';

/*
 * export.js — turn decoded packets into files.
 *
 * JSON (the default): everything the decoder knew, one object per packet.
 *
 * pcap: classic pcap (microsecond timestamps), one file per link type, so
 * Wireshark's own dissectors take over. Each decoder maps a packet to its
 * on-air link-layer bytes:
 *   ble-adv     LINKTYPE_BLUETOOTH_LE_LL (251): access address (4 bytes, air
 *               order) + PDU + CRC (3 bytes, MSB first).
 *   ieee802154  LINKTYPE_IEEE802_15_4_WITHFCS (195): the MPDU as transmitted,
 *               i.e. the MAC payload (PSDU) with its 2-byte FCS (LSB first)
 *               re-appended — no PHY header.
 *   wifi-dsss   LINKTYPE_IEEE802_11 (105): the 802.11 MAC frame with its
 *               4-byte FCS (LSB first) re-appended — no PLCP/PHY header.
 * Packets without raw bytes (truncated ones) stay JSON-only.
 */

export function toJson(packets) {
  return JSON.stringify({
    generator: 'espsdr-web',
    exported: new Date().toISOString(),
    count: packets.length,
    packets,
  }, null, 1);
}

const hexToBytes = hex => Uint8Array.from(hex.match(/../g), h => parseInt(h, 16));

// Per-decoder: pcap link type + how to assemble one record's link-layer bytes.
const LINK = {
  'ble-adv': {
    linktype: 251,                                         // LINKTYPE_BLUETOOTH_LE_LL
    frame(p) {
      const pdu = hexToBytes(p.raw);
      const bytes = new Uint8Array(4 + pdu.length + 3);
      bytes.set([0xd6, 0xbe, 0x89, 0x8e], 0);              // adv access address, air order
      bytes.set(pdu, 4);
      const c = p.crc ?? 0;
      bytes.set([(c >> 16) & 255, (c >> 8) & 255, c & 255], 4 + pdu.length);  // CRC, MSB first
      return bytes;
    },
  },
  'ieee802154': {
    linktype: 195,                                         // LINKTYPE_IEEE802_15_4_WITHFCS
    frame(p) {
      const psdu = hexToBytes(p.raw);                      // MAC payload, FCS stripped by the decoder
      const bytes = new Uint8Array(psdu.length + 2);
      bytes.set(psdu, 0);
      const c = p.crc ?? 0;
      bytes.set([c & 255, (c >> 8) & 255], psdu.length);   // FCS, LSB first (on-air order)
      return bytes;
    },
  },
  'wifi-dsss': {
    linktype: 105,                                         // LINKTYPE_IEEE802_11
    frame(p) {
      const mpdu = hexToBytes(p.raw);                      // MAC frame, FCS stripped by the decoder
      const bytes = new Uint8Array(mpdu.length + 4);
      bytes.set(mpdu, 0);
      const c = (p.fcs ?? p.crc ?? 0) >>> 0;
      bytes.set([c & 255, (c >> 8) & 255, (c >> 16) & 255, (c >>> 24) & 255], mpdu.length);  // FCS, LSB first
      return bytes;
    },
  },
};

export function toPcap(packets, decoder = 'ble-adv') {
  const spec = LINK[decoder];
  if (!spec) throw new Error(`no pcap link type for ${decoder}`);
  const linktype = spec.linktype;
  const withRaw = packets.filter(p => p.raw);
  const records = withRaw.map(p => ({ t: p.t ?? 0, bytes: spec.frame(p) }));
  const size = 24 + records.reduce((a, r) => a + 16 + r.bytes.length, 0);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0xa1b2c3d4, true);                      // magic, µs resolution
  dv.setUint16(4, 2, true); dv.setUint16(6, 4, true);     // version 2.4
  dv.setUint32(16, 65535, true);                          // snaplen
  dv.setUint32(20, linktype, true);
  let off = 24;
  for (const r of records) {
    dv.setUint32(off, Math.floor(r.t), true);
    dv.setUint32(off + 4, Math.round((r.t % 1) * 1e6), true);
    dv.setUint32(off + 8, r.bytes.length, true);
    dv.setUint32(off + 12, r.bytes.length, true);
    out.set(r.bytes, off + 16);
    off += 16 + r.bytes.length;
  }
  return { bytes: out, skipped: packets.length - withRaw.length };
}
