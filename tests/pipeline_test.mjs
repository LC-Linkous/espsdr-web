// The decoder engine: DecodeContext memoizes channelize per (offset, rate) so
// composed decoders share the mix+decimate, and decodeFrame merges results and
// sets `interesting` on any detection (what record-on-decode triggers on).
//   node tests/pipeline_test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DecodeContext, decodeFrame, DECODERS } from '../web/js/decode/pipeline.js';
import { parseRecording } from '../web/js/record/sigmf.js';

const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(new URL('../fixtures/ble_adv_15db.sigmf', import.meta.url))) }]);
const frame = { iq: bursts[0].iq, rateHz: bursts[0].rate, centerHz: bursts[0].centerHz, t: 0 };

// context memoizes: same (offset, rate) returns the identical object, a miss recomputes
const ctx = new DecodeContext(frame);
const a = ctx.channel(2e6, 4e6);
const b = ctx.channel(2e6, 4e6);
const c = ctx.channel(-2e6, 4e6);
assert.equal(a, b, 'same sub-band is channelized once');
assert.notEqual(a, c, 'a different offset is its own channel');

// decodeFrame merges and flags interesting; 'off' and [] are inert
const r = decodeFrame(frame, 'ble-adv');
assert.equal(r.interesting, r.detections > 0);
assert.ok(r.interesting, 'burst 0 of the fixture has a packet');
assert.deepEqual(decodeFrame(frame, 'off'), { packets: [], detections: 0, crcFails: 0, interesting: false });
assert.deepEqual(decodeFrame(frame, []), { packets: [], detections: 0, crcFails: 0, interesting: false });

// array form runs each decoder; packets are tagged with their decoder id
const r2 = decodeFrame(frame, ['ble-adv']);
assert.ok(r2.packets.every(p => p.decoder === 'ble-adv'));
assert.ok('ble-adv' in DECODERS);

console.log(`pipeline ok: context cache hits, interesting=${r.interesting}, ${r.packets.length} packets tagged`);
