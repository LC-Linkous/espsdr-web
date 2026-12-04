// Phase 5 gate: the 802.11b DSSS (1 Mbps DBPSK) decoder on the committed
// 15 dB fixture (independent Python synth). >=99% of frames decode, a known
// SSID and a known ESP-NOW payload come back byte-for-byte, nothing invalid
// is shown as valid.
//   node tests/wifi_test.mjs [fixture-base]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parseRecording } from '../web/js/record/sigmf.js';
import { crc16, fcs32, descramble, SFD } from '../web/js/decode/ieee80211.js';
import { dissectEspNow } from '../web/js/decode/espnow.js';
import { decodeFrame } from '../web/js/decode/pipeline.js';

// --- unit checks ---
// PLCP CRC-16: deterministic, and a single bit flip in the header changes it
// (this is exactly the check the decoder runs: recompute over the 32 header
// bits and compare to the stored value).
{
  const hdr = [1,0,1,0,0,0,0,0, 0,0,0,0,0,0,0,0, 0,0,0,1,1,1,0,0,0,0,0,0,0,0,0,0];
  const c = crc16(hdr);
  assert.equal(crc16(hdr), c, 'CRC-16 is deterministic');
  const bad = hdr.slice(); bad[5] ^= 1;
  assert.notEqual(crc16(bad), c, 'CRC-16 detects a header bit error');
}
// FCS-32: deterministic and sensitive to any byte error.
{
  const data = [0x80, 0x00, 0x12, 0x34, 0xab, 0xcd];
  const f = fcs32(data);
  assert.equal(fcs32(data) >>> 0, f, 'CRC-32 is deterministic');
  assert.notEqual(fcs32([0x80, 0x01, 0x12, 0x34, 0xab, 0xcd]) >>> 0, f, 'CRC-32 detects a byte error');
}
// descramble round-trips a scrambler (the synth's) for a random stream.
{
  const scramble = bits => { const o = [], r = [0,0,0,0,0,0,0]; for (const b of bits) { const s = b ^ r[3] ^ r[6]; o.push(s); r.unshift(s); r.pop(); } return o; };
  const src = Array.from({ length: 200 }, () => Math.random() < 0.5 ? 1 : 0);
  assert.deepEqual([...descramble(scramble(src))], src, 'descramble inverts the scrambler');
}
// ESP-NOW dissector: a crafted vendor action body yields the exact payload.
{
  const pl = [...'HI-ESPNOW'].map(c => c.charCodeAt(0));
  const body = Uint8Array.from([0x7f, 0x18, 0xfe, 0x34, 1, 2, 3, 4, 0xdd, 5 + pl.length, 0x18, 0xfe, 0x34, 0x04, 0x01, ...pl]);
  const d = dissectEspNow(body);
  assert.ok(d && d.proto === 'ESP-NOW', 'ESP-NOW recognised');
  assert.equal(d.payloadHex, Buffer.from(pl).toString('hex'), 'payload extracted byte-for-byte');
  assert.equal(dissectEspNow(Uint8Array.from([0x00, 1, 2, 3])), null, 'non-vendor action ignored');
}
assert.equal(SFD.length, 16, 'long SFD is 16 bits');

// --- the gate ---
const base = resolve(dirname(new URL(import.meta.url).pathname), '..', process.argv[2] || 'fixtures/wifi_15db');
const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(base + '.sigmf')) }]);
const expected = JSON.parse(readFileSync(base + '.expected.json')).packets;
assert.equal(bursts.length, expected.length);

let ok = 0, wrong = 0, det = 0, ssidHits = 0, espnowHits = 0, ssidTotal = 0, espnowTotal = 0;
const all = [];
bursts.forEach((b, k) => {
  const r = decodeFrame({ iq: b.iq, rateHz: b.rate, centerHz: b.centerHz, t: k * 0.05 }, 'wifi-dsss');
  det += r.detections;
  const e = expected[k];
  if (e.frame === 'Beacon') ssidTotal++;
  if (e.frame === 'ESP-NOW') espnowTotal++;
  const valid = r.packets.filter(p => p.crcOk);
  for (const p of valid) {
    all.push(p);
    if (p.raw === e.raw && p.channel === e.channel) {
      ok++;
      if (e.frame === 'Beacon' && p.fields.ssid === e.ssid) ssidHits++;
      if (e.frame === 'ESP-NOW' && p.upper && p.upper.payloadHex === e.payload) espnowHits++;
    } else wrong++;
  }
});
assert.equal(wrong, 0, 'a valid frame must match ground truth (raw MPDU + channel) exactly');
assert.ok(ok >= Math.ceil(bursts.length * 0.99), `gate: >=99% decode, got ${ok}/${bursts.length}`);
assert.ok(ssidHits >= Math.ceil(ssidTotal * 0.99), `SSID byte-for-byte: ${ssidHits}/${ssidTotal}`);
assert.ok(espnowHits >= Math.ceil(espnowTotal * 0.99), `ESP-NOW payload byte-for-byte: ${espnowHits}/${espnowTotal}`);
assert.ok(all.every(p => Number.isFinite(p.snrDb) && Number.isFinite(p.rssiDbfs)), 'every frame has SNR/RSSI');
assert.ok(all.every(p => p.decoder === 'wifi-dsss'), 'engine tags the decoder id');

console.log(`wifi ok: ${ok}/${bursts.length} decoded, ${det} detections, 0 wrong; SSID ${ssidHits}/${ssidTotal}, ESP-NOW ${espnowHits}/${espnowTotal}`);
