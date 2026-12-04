'use strict';

/*
 * zigbee.js — dissect a Zigbee NWK header out of an 802.15.4 MAC payload.
 * Headers and addresses only; NWK payloads are usually encrypted (the NWK
 * frame control's security bit says so), so there is nothing more to show
 * without the network key.
 *
 * NWK frame control (2 bytes, little-endian): type(0-1), protocol version
 * (2-5; Zigbee PRO = 2), discover route(6-7), multicast(8), security(9),
 * source route(10), dest IEEE(11), src IEEE(12). Then dest(2) + src(2) short
 * addresses, radius(1), NWK sequence(1), then optional IEEE addresses.
 */

export function dissectZigbeeNwk(payload) {
  if (!payload || payload.length < 8) return null;
  const fc = payload[0] | (payload[1] << 8);
  const type = fc & 0x3, version = (fc >> 2) & 0xf;
  if (version !== 2 || type > 1) return null;              // not Zigbee PRO NWK
  const hex4 = v => '0x' + (v >>> 0).toString(16).padStart(4, '0');
  return {
    proto: 'Zigbee',
    summary: `Zigbee NWK ${type === 0 ? 'data' : 'command'} ${hex4(payload[4] | (payload[5] << 8))}→${hex4(payload[2] | (payload[3] << 8))}`,
    nwkType: type === 0 ? 'data' : 'command',
    dst: hex4(payload[2] | (payload[3] << 8)),
    src: hex4(payload[4] | (payload[5] << 8)),
    radius: payload[6],
    nwkSeq: payload[7],
    security: !!((fc >> 9) & 1),
  };
}
