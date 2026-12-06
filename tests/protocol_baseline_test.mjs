// The frozen protocol baseline (fixtures/protocol_baseline.json) against the
// page's serial client: the fixture is self-consistent, the client sends
// exactly the baseline's commands in the baseline's order, and it reads the
// protocol version and firmware build out of the replies. If this fails after
// a change to espsdr.js, the page's use of the protocol has moved: update the
// fixture and PROTOCOL.md on purpose, or undo the change.
//   node tests/protocol_baseline_test.mjs
import { EspSdr, PROTOCOL_BASELINE, crc32 } from '../web/js/device/espsdr.js';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const fx = JSON.parse(readFileSync(new URL('../fixtures/protocol_baseline.json', import.meta.url), 'utf8'));
assert.equal(PROTOCOL_BASELINE, fx.baseline.protocol, 'the page and the fixture name the same protocol version');
assert.match(fx.baseline.commit, /^[0-9a-f]{40}$/, 'the baseline names a full upstream commit');

// ---- the fixture agrees with itself ----
const NONCE = '1796512345678';
const fill = s => s.replaceAll('{nonce}', NONCE);
for (const step of fx.steps) {
  assert.match(step.example, new RegExp(fill(step.expect)), `${step.id}: the example reply matches its own pattern`);
  if (step.json_after) {
    const body = JSON.parse(step.example.slice(step.json_after.length));
    for (const [k, kind] of Object.entries(step.json_keys)) assert.equal(kind === 'array' ? Array.isArray(body[k]) : typeof body[k] === kind, true, `${step.id}: ${k} is ${kind}`);
  }
}
assert.equal(new Set(fx.steps.map(s => s.id)).size, fx.steps.length);
const caps = fx.steps.find(s => s.id === 'caps').example.split(' ').slice(1);

// ---- a board that answers exactly as the fixture's examples do ----
const enc = new TextEncoder(), dec = new TextDecoder();
function fakeBoard(r, { info = null } = {}) {
  const sent = [];
  const push = bytes => setTimeout(() => { r.queue.push(bytes); r.queued += bytes.length; if (r.wake) r.wake(); }, 1);
  r.port = {}; r.reader = null;
  r.writer = { releaseLock() {}, write: async bytes => {
    for (const cmd of dec.decode(bytes).split('\n').map(c => c.trim()).filter(Boolean)) {
      if (cmd.startsWith('SYNC ')) { sent.push('SYNC {nonce}'); push(enc.encode(cmd + '\n')); continue; }
      sent.push(cmd);
      const step = fx.steps.find(s => s.send === cmd);
      if (!step) { push(enc.encode('ERR command\n')); continue; }
      if (step.binary) {
        const data = Uint8Array.from({ length: step.binary.bytes }, (_, i) => (i * 37 + 11) & 255);
        push(enc.encode(`DATA 16380 ${crc32(data).toString(16)} 205\n`)); push(data);
      } else push(enc.encode((step.id === 'info' && info ? info : step.example) + '\n'));
    }
  } };
  return sent;
}

const r = new EspSdr();
const sent = fakeBoard(r);
await r._sync();
const info = await r._negotiate();
const cap = await r.capture({ frequency: 2442, rate: 80000000, bits: 8, fft: 2048, gainMode: 'HARDWARE', gain: 40, bandwidth: 'auto' });
await r.disconnect();

// ---- the client's side of the conversation is the baseline, in order ----
const expected = fx.steps.filter(s => s.page_step !== false && (!s.when || caps.includes(s.when))).map(s => s.send);
assert.deepEqual(sent, expected, 'commands sent in a default session, in order');

// ---- and it read the replies correctly ----
assert.equal(info.protocol, 6); assert.equal(r.family, 'S3'); assert.equal(r.maxSamples, 16380);
assert.deepEqual(r.caps, caps, 'the leading word CAPS is not a capability');
assert.equal(r.build.revision, fx.baseline.commit); assert.equal(r.build.profile, 'esp32s3');
assert.deepEqual(r.rxRates, [80000000, 40000000, 16000000]); assert.deepEqual(r.bwLimits, [14, 62, 1, 0]);
assert.deepEqual(r.gpioPins, [{ pin: 4, state: 'Z' }, { pin: 5, state: 'Z' }]);
assert.equal(cap.iq.length, 16380 * 2); assert.equal(cap.retries, 0);

// ---- a board on a different protocol version still connects, and says so ----
const r7 = new EspSdr(); fakeBoard(r7, { info: 'C5SDR 7 burst 16380' });
await r7._sync(); assert.equal((await r7._negotiate()).protocol, 7, 'the version is reported, for the page to warn about');
// ---- a board with no VERSION query is fine ----
const old = new EspSdr(), oldSent = [];
old.port = {}; old.writer = { write: async bytes => { const c = dec.decode(bytes).trim(); oldSent.push(c);
  const reply = c === 'INFO' ? 'C3SDR 6 burst 16380' : c === 'CAPS' ? 'CAPS GAIN RX40' : c === 'GAIN?' ? 'GAIN HARDWARE 0 0 60' : 'ERR command';
  setTimeout(() => { const b = enc.encode(reply + '\n'); old.queue.push(b); old.queued += b.length; if (old.wake) old.wake(); }, 1); } };
await old._negotiate();
assert.equal(old.build, null); assert.ok(!oldSent.includes('VERSION?'), 'VERSION? is only sent when CAPS lists it');
console.log(`protocol baseline ok: ${expected.length} commands in order against protocol ${fx.baseline.protocol} @ ${fx.baseline.commit.slice(0, 7)}`);
