// Capture details from the espsdr-web build of the receiver (XW_META): the page
// asks for them, reads them off the DATA line, turns them back on after
// something turned them off, and a stock board is unaffected.
//   node tests/xwmeta_test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EspSdr, crc32 } from '../web/js/device/espsdr.js';
import { SigmfRecorder, parseRecording } from '../web/js/record/sigmf.js';

const fx = JSON.parse(readFileSync(new URL('../fixtures/protocol_baseline.json', import.meta.url), 'utf8'));
const enc = new TextEncoder(), dec = new TextDecoder();
// A board that answers as the baseline does, plus the XW_META addition the way firmware/sdr-xw implements it.
function board(r, { xw }) {
  const b = { sent: [], meta: false, clockUs: 5_000_000 };
  const push = bytes => setTimeout(() => { r.queue.push(bytes); r.queued += bytes.length; if (r.wake) r.wake(); }, 1);
  r.port = {}; r.reader = null;
  r.writer = { releaseLock() {}, write: async bytes => {
    for (const cmd of dec.decode(bytes).split('\n').map(c => c.trim()).filter(Boolean)) {
      if (cmd.startsWith('SYNC ')) { push(enc.encode(cmd + '\n')); continue; }
      b.sent.push(cmd); b.clockUs += 50_000;
      if (xw && cmd === 'XW_META ON') { b.meta = true; push(enc.encode('OK\n')); continue; }
      if (xw && cmd === 'XW_TIME?') { push(enc.encode(`XW_TIME ${b.clockUs}\n`)); continue; }
      if (cmd === 'INFO') b.meta = false;                       // as the firmware does: INFO returns to the stock protocol
      const step = fx.steps.find(s => s.send === cmd);
      if (!step) { push(enc.encode('ERR command\n')); continue; }
      if (step.binary) {
        const data = Uint8Array.from({ length: step.binary.bytes }, (_, i) => (i * 37 + 11) & 255);
        push(enc.encode(`DATA 16380 ${crc32(data).toString(16)} 205` + (b.meta ? ` XW1 ${b.clockUs} 43 41 44 3` : '') + '\n')); push(data);
      } else push(enc.encode(step.example + (xw && step.id === 'caps' ? ' XW_META' : '') + '\n'));
    }
  } };
  return b;
}
const ask = { frequency: 2442, rate: 80000000, bits: 8, fft: 2048, gainMode: 'HARDWARE', gain: 40, bandwidth: 'auto' };

// ---- the espsdr-web build ----
const r = new EspSdr(), b = board(r, { xw: true });
await r._sync();
const info = await r._negotiate();
assert.equal(r.xwMeta, true); assert.equal(info.capture_details, true);
assert.ok(r.clock && r.clock.boardUs > 5_000_000 && r.clock.roundTripMs >= 0, 'the board clock is read once, with the round trip it took');
let cap = await r.capture(ask);
assert.deepEqual(cap.gainUsed, { first: 43, min: 41, max: 44, changes: 3 }); assert.equal(cap.boardUs, b.clockUs);
assert.equal(cap.iq.length, 16380 * 2, 'the samples are read as before');

// something sends INFO (the serial log, the self-test): details go off, one capture comes without, and they are back
await r.send('INFO');
cap = await r.capture(ask);
assert.equal(cap.gainUsed, null, 'the capture taken while off has none');
assert.equal(b.sent.filter(c => c === 'XW_META ON').length, 2, 'the page asked again');
cap = await r.capture(ask);
assert.equal(cap.gainUsed.first, 43, 'and the next capture has them');

// they are kept in a recording and read back
const rec = new SigmfRecorder(); rec.start(); rec.push(cap); rec.stop();
const back = parseRecording([rec.toArchive('x')]).bursts[0];
assert.deepEqual(back.gainUsed, cap.gainUsed); assert.equal(back.boardUs, cap.boardUs);
await r.disconnect();

// ---- stock ESP-SDR: not asked, captures unchanged ----
const s = new EspSdr(), sb = board(s, { xw: false });
await s._sync(); await s._negotiate();
assert.equal(s.xwMeta, false); assert.equal(s.clock, null);
cap = await s.capture(ask); cap = await s.capture(ask);
assert.equal(cap.gainUsed, null); assert.equal(cap.boardUs, null);
assert.equal(sb.sent.filter(c => c.startsWith('XW')).length, 0, 'a board that does not list XW_META in CAPS is never asked');
await s.disconnect();
console.log('xwmeta_test: details asked for, parsed, restored after INFO, recorded; a stock board is never asked');
