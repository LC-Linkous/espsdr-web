// EspSdr.interrupt() and reset(), against a fake board on a fake port:
// interrupt abandons the exchange in flight and what is queued behind it,
// drops stale bytes, resyncs, and leaves the link usable; reset pulses the
// control lines, then syncs and negotiates again.
//   node tests/radio_interrupt_test.mjs
import { EspSdr } from '../web/js/device/espsdr.js';
import assert from 'node:assert/strict';

const enc = new TextEncoder(), dec = new TextDecoder();
const r = new EspSdr();
const reply = (text, delay = 5) => setTimeout(() => {
  r.queue.push(enc.encode(text)); r.queued += text.length; if (r.wake) r.wake();
}, delay);
let hung = true;
const signals = [];
r.port = { setSignals: async s => { signals.push(s); } };
r.writer = { write: async bytes => {
  for (const cmd of dec.decode(bytes).split('\n').map(c => c.trim()).filter(Boolean)) {
    if (cmd.startsWith('SYNC ')) reply(cmd + '\n');                 // the firmware echoes the marker
    else if (cmd === 'HANG') { /* never answers */ }
    else if (cmd === 'INFO') reply(hung ? '' : 'S3SDR 1 burst 16380\n');
    else if (cmd === 'CAPS') reply('CAPS GAIN HWAGC\n');
    else if (cmd === 'GAIN?') reply('GAIN HARDWARE 0 60 1\n');
    else reply('OK\n');
  }
} };
r.frequency = 2442; r.gainSetting = 'HARDWARE'; r.bwSetting = 'auto';

// A command that never answers, and one queued behind it.
const stuck = r.send('HANG'), behind = r.send('PING');
await new Promise(res => setTimeout(res, 30));
r.queue.push(enc.encode('stale bytes with no newline')); r.queued += 27;
const t0 = performance.now();
await r.interrupt();
assert.ok(performance.now() - t0 < 1000, 'interrupt does not wait out the 5 s read timeout');
await assert.rejects(stuck, e => e.code === 'INTERRUPTED');
await assert.rejects(behind, e => e.code === 'INTERRUPTED', 'the queue behind the stuck exchange is dropped too');
assert.equal(r.queued, 0, 'stale bytes are gone');
assert.equal(r.frequency, null, 'cached tuning is forgotten so the page re-applies it');
assert.equal(r.gainSetting, null);
assert.equal(r.bwSetting, 'unknown');
assert.deepEqual((await r.send('PING')).lines, ['OK'], 'the link works again after an interrupt');

// Reset: EN pulse on RTS, then a fresh sync + negotiate.
hung = false; r.resetPulseMs = 5; r.bootWaitMs = 10;
const info = await r.reset();
assert.deepEqual(signals, [{ dataTerminalReady: false, requestToSend: true }, { dataTerminalReady: false, requestToSend: false }]);
assert.equal(info.family, 'S3');
assert.deepEqual((await r.send('PING')).lines, ['OK']);

// No control lines (or no port): refuse, do not hang.
r.port = {}; await assert.rejects(r.reset(), /control lines/);
r.port = null; await assert.rejects(r.reset(), /Connect/);
console.log('radio interrupt ok: stuck exchange abandoned, link resynced, reset renegotiates');
