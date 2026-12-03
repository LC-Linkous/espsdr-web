'use strict';

/*
 * export.js — turn decoded packets into files.
 *
 * JSON (the default): everything the decoder knew, one object per packet.
 *
 * pcap: classic pcap (microsecond timestamps), one file per link type, so
 * Wireshark's own dissectors take over. BLE advertising uses
 * LINKTYPE_BLUETOOTH_LE_LL (251): each record is the link-layer packet as
 * transmitted — access address (4 bytes, air order), PDU, CRC (3 bytes,
 * MSB first). Packets without raw bytes (truncated ones) stay JSON-only.
 */

export function toJson(packets) {
  return JSON.stringify({
    generator: 'espsdr-web',
    exported: new Date().toISOString(),
    count: packets.length,
    packets,
  }, null, 1);
}

const LINKTYPE = { 'ble-adv': 251 };

export function toPcap(packets, decoder = 'ble-adv') {
  const linktype = LINKTYPE[decoder];
  if (!linktype) throw new Error(`no pcap link type for ${decoder}`);
  const withRaw = packets.filter(p => p.raw);
  const records = withRaw.map(p => {
    const pdu = Uint8Array.from(p.raw.match(/../g), h => parseInt(h, 16));
    const bytes = new Uint8Array(4 + pdu.length + 3);
    bytes.set([0xd6, 0xbe, 0x89, 0x8e], 0);              // adv access address, air order
    bytes.set(pdu, 4);
    const c = p.crc ?? 0;
    bytes.set([(c >> 16) & 255, (c >> 8) & 255, c & 255], 4 + pdu.length);
    return { t: p.t ?? 0, bytes };
  });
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
