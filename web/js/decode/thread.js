'use strict';

/*
 * thread.js — recognise the 6LoWPAN framing Thread uses, out of an 802.15.4
 * MAC payload. Thread carries IPv6 over 6LoWPAN (RFC 6282); the first
 * byte(s) are a 6LoWPAN dispatch that says how the IPv6 header is carried.
 * Payloads above that are usually encrypted (MAC-layer and/or application),
 * so this identifies the dispatch and, for a mesh header, the hop limit —
 * enough to tell Thread traffic apart on the air.
 *
 * Dispatch patterns (RFC 4944 / 6282):
 *   01000001            uncompressed IPv6 (0x41)
 *   01010000            LOWPAN_BC0 broadcast (0x50)
 *   011xxxxx            LOWPAN_IPHC compressed IPv6 (0x60–0x7F)
 *   10xxxxxx            mesh header (0x80–0xBF)
 *   11000xxx            FRAG1 (0xC0–0xC7)
 *   11100xxx            FRAGN (0xE0–0xE7)
 */

export function dissect6LoWPAN(payload) {
  if (!payload || !payload.length) return null;
  const b = payload[0];
  let dispatch = null, extra = {};
  if ((b & 0xc0) === 0x80) {
    dispatch = 'Mesh header';
    // V|F|HopsLeft(4): if hops==0xF a full byte follows
    if (payload.length >= 2) extra.hopsLeft = (b & 0x0f) === 0x0f ? payload[1] : (b & 0x0f);
  } else if (b === 0x41) dispatch = 'Uncompressed IPv6';
  else if (b === 0x50) dispatch = 'Broadcast (BC0)';
  else if ((b & 0xf8) === 0xc0) dispatch = 'Fragment (first)';
  else if ((b & 0xf8) === 0xe0) dispatch = 'Fragment (rest)';
  else if ((b & 0xe0) === 0x60) dispatch = 'IPHC compressed IPv6';
  else return null;
  return {
    proto: 'Thread/6LoWPAN',
    summary: `6LoWPAN: ${dispatch}` + (extra.hopsLeft != null ? ` (hops ${extra.hopsLeft})` : ''),
    dispatch, ...extra,
  };
}
