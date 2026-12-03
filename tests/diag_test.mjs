// collectDiagnostics against a fake board: every query is asked, timings and
// replies recorded, ERR replies kept as data, test captures summarised, and
// the simulator path marks commands as skipped.
//   node tests/diag_test.mjs
import assert from 'node:assert/strict';
import { collectDiagnostics, DIAG_COMMANDS } from '../web/js/ui/diag.js';
import { EspSdr } from '../web/js/device/espsdr.js';
import { SimSdr } from '../web/js/device/sim.js';

globalThis.performance ??= { now: () => Date.now() };

// fake board: answers the queries, including an ERR for RANGE?
const enc = new TextEncoder(), dec = new TextDecoder();
const r = new EspSdr();
const reply = text => setTimeout(() => { r.queue.push(enc.encode(text)); r.queued += text.length; if (r.wake) r.wake(); }, 10);
r.writer = { write: async bytes => {
  const cmd = dec.decode(bytes).trim();
  if (cmd === 'INFO') reply('S3SDR 6 burst 16380\n');
  else if (cmd === 'CAPS') reply('CAPS GAIN HWAGC LIMITS GPIO\n');
  else if (cmd === 'LIMITS?') reply('LIMITS {"rates":[80000000,40000000,16000000]}\n');
  else if (cmd === 'RANGE?') reply('ERR unknown\n');
  else reply('OK something\n');
} };
r.deviceName = 'ESP32-S3'; r.family = 'S3'; r.rxRates = [80e6]; r.hasGain = true; r.gainMin = 0; r.gainMax = 60;
r.capture = async () => ({ captureUs: 205, samples: 16380, retries: 1, peakHz: 2437e6, peakDb: -42.3 });

const session = { simulated: false, replay: false };
const settings = () => ({ frequency: 2442, rate: 80e6, fft: 2048, bits: 8, gainMode: 'HARDWARE', gain: 40 });
const d = await collectDiagnostics({ radio: r, session, settings, version: 'test' });

assert.equal(d.commands.length, DIAG_COMMANDS.length);
assert.deepEqual(d.commands.map(c => c.cmd), DIAG_COMMANDS);
assert.deepEqual(d.commands.find(c => c.cmd === 'INFO').lines, ['S3SDR 6 burst 16380']);
assert.deepEqual(d.commands.find(c => c.cmd === 'RANGE?').lines, ['ERR unknown'], 'an ERR reply is data, not a failure');
assert.ok(d.commands.every(c => c.ms >= 0));
assert.equal(d.captures.length, 3);
assert.equal(d.captures[2].settings.fft, 512);
assert.equal(d.captures[0].retries, 1);
assert.equal(d.session.device, 'ESP32-S3');
assert.equal(d.session.settings.frequency, 2442);

// simulator: commands skipped, captures still run
const sim = new SimSdr({ paced: false }); await sim.connect();
const ds = await collectDiagnostics({ radio: sim, session: { simulated: true, replay: false }, settings, version: 'test' });
assert.ok(ds.commands.every(c => c.skipped));
assert.equal(ds.captures.filter(c => !c.error).length, 3);
assert.equal(ds.session.simulated, true);

console.log('diag ok:', d.commands.length, 'commands,', d.captures.length, 'captures, sim path skipped commands');
