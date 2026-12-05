'use strict';

/*
 * espnow.js — ESP-NOW dissector. ESP-NOW rides on an 802.11 vendor-specific
 * action frame, so ieee80211.js decodes the PHY + MAC and hands the action
 * body here. Layout (Espressif's connection-less protocol):
 *
 *   [0]      Category        = 0x7f  (vendor-specific action)
 *   [1..3]   Organization ID = 18 fe 34  (Espressif OUI)
 *   [4..7]   Random value    (4 bytes)
 *   [8]      Element ID      = 0xdd  (vendor-specific element)
 *   [9]      Element length  = 5 + body length
 *   [10..12] OUI             = 18 fe 34
 *   [13]     Type            = 0x04  (ESP-NOW)
 *   [14]     Version
 *   [15..]   Body            (the payload, up to 250 bytes)
 *
 * Returns null for anything that is not an Espressif vendor action frame, so
 * a plain 802.11 action frame passes through untouched.
 */

const OUI = [0x18, 0xfe, 0x34];                 // Espressif
const isOui = (b, o) => b[o] === OUI[0] && b[o + 1] === OUI[1] && b[o + 2] === OUI[2];

export function dissectEspNow(body) {
  if (!body || body.length < 15) return null;
  if (body[0] !== 0x7f) return null;            // not a vendor-specific action
  if (!isOui(body, 1)) return null;             // not Espressif
  // skip 4 random bytes, read the vendor-specific element
  if (body[8] !== 0xdd || !isOui(body, 10)) return null;
  const elemLen = body[9];
  const type = body[13], version = body[14];
  if (type !== 0x04) return null;               // 0x04 = ESP-NOW
  const bodyLen = Math.max(0, elemLen - 5);     // element = OUI(3)+type(1)+ver(1)+body
  const end = Math.min(body.length, 15 + bodyLen);
  const payload = body.subarray(15, end);
  const hex = [...payload].map(b => b.toString(16).padStart(2, '0')).join('');
  return {
    proto: 'ESP-NOW',
    version,
    payloadLen: payload.length,
    payloadHex: hex,
    summary: `ESP-NOW v${version}, ${payload.length}-byte payload`,
  };
}
