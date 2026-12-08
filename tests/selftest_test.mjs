// The hardware self-test's sequence and report, against fake radios:
// a healthy board, a simulator-like device with no commands, a board whose
// port disappears on reset, and a cancelled run.
//   node tests/selftest_test.mjs
import assert from 'node:assert/strict';
import { runSelfTest, spectrumStats, SELFTEST_FORMAT } from '../web/js/ui/selftest.js';
import { WIFI5_CHANNELS } from '../web/js/decode/ieee80211g.js';
import { parseRecording, untar } from '../web/js/record/sigmf.js';
import { readFileSync } from 'node:fs';

// The decoder fixtures, by centre frequency: the fake radio plays them back when tuned there, so the
// decoder check runs the real decoders on signals with known contents.
const onAir = new Map();
for (const f of ['ble_adv_15db', 'ieee802154_15db']) {
  const { bursts } = parseRecording([{ name: 'f.sigmf', bytes: new Uint8Array(readFileSync(new URL(`../fixtures/${f}.sigmf`, import.meta.url))) }]);
  for (const b of bursts) { const k = `${b.centerHz / 1e6}@${b.rate}`; if (!onAir.has(k)) onAir.set(k, []); onAir.get(k).push(b.iq); }
}

const settings = () => ({ frequency: 2442, rate: 16e6, bits: 8, fft: 512, gainMode: 'HARDWARE', gain: 40, bandwidth: 'auto', window: 'hann', iqCorrect: false });
function fakeRadio({ family = 'S3', commands = true, resetLosesPort = false } = {}) {
  const r = {
    family, deviceName: family + 'SDR', protocol: 6, rxRates: [16e6, 20e6, 80e6], health: { timeouts: 0 }, failed: null, frequency: 2442, log: [], played: 0,
    async capture(o) {
      if (r.failed) throw r.failed;
      if (r._interrupted) { r._interrupted = false; throw Object.assign(new Error('interrupted'), { code: 'INTERRUPTED' }); }
      await new Promise(res => setTimeout(res, 5));
      if (r._interrupted) { r._interrupted = false; throw Object.assign(new Error('interrupted'), { code: 'INTERRUPTED' }); }
      if (o.frequency != null) r.frequency = o.frequency;
      r.log.push({ f: r.frequency, rate: o.rate, bits: o.bits });
      const n = 16380, pool = onAir.get(`${r.frequency}@${o.rate}`);
      const iq = pool ? pool[r.played++ % pool.length] : new Float32Array(n * 2); if (!pool) for (let i = 0; i < iq.length; i++) iq[i] = (Math.random() - 0.5) * 0.02;
      const spectrum = new Float32Array(o.fft).fill(-80); spectrum[100] = r.frequency === 5220 ? -40 : -70;
      return { iq, spectrum, fft: o.fft, rate: o.rate, bits: o.bits, frequency: r.frequency, gain: 40, bandwidth: null, peakHz: 0, peakDb: -40, captureUs: 1000, samples: n, retries: 0,
        timing: { setupMs: 0.1, waitMs: 2, readMs: 30, dspMs: 1 } };
    },
  };
  if (commands) {
    r.send = async cmd => ({ lines: [cmd === 'INFO' ? `${family}SDR 6 burst 16380` : 'OK ' + cmd] });
    r.interrupt = async () => { r._interrupted = true; await new Promise(res => setTimeout(res, 8)); r._interrupted = false; };
    r.reset = async () => { if (resetLosesPort) { r.failed = new Error('The device has been lost.'); throw r.failed; } return { identity: `${family}SDR 6 burst 16380` }; };
  }
  return r;
}
const quick = { secondsPerRate: 0.05, sweepCaptures: 2, decodeSeconds: 0.4, keepCaptures: 3, decoderScale: 0.03 };

// ---- spectrum statistics ----
{ const b = new Float32Array(100).fill(-90); b[7] = -50; b[8] = -75; const s = spectrumStats(b);
  assert.deepEqual(s, { floorDb: -90, peakDb: -50, overFloorDb: 40, busyPct: 2 }); }

// ---- a healthy 2.4 GHz board: everything runs, the sweep completes without errors ----
{
  const radio = fakeRadio(), said = [];
  const { report, recording } = await runSelfTest({ radio, settings, options: { ...quick, label: 'XIAO ESP32-S3' }, progress: t => said.push(t),
    pageRate: async s => ({ captures: 90, seconds: s }) });
  assert.equal(report.format, SELFTEST_FORMAT); assert.equal(report.scope, 'full'); assert.equal(report.kind, 'self-test'); assert.equal(report.board.supports5GHz, false);
  assert.deepEqual(report.steps.identity.map(c => c.cmd), ['INFO', 'CAPS', 'VERSION?', 'LIMITS?', 'GAIN?']);
  assert.equal(report.steps.rates.length, 6, 'three rates at two depths');
  assert.ok(report.steps.rates.every(r => r.captures > 0 && r.perSecond > 0 && r.medianMs.read === 30 && r.medianMs.wait === 2));
  assert.deepEqual(report.steps.rates.map(r => r.bytesPerCapture).slice(0, 4), [32760, 32760, 32760, 40950]);
  assert.equal(report.steps.pageLoop.perSecond, 18);
  const sweep = report.steps.sweep.channels;
  assert.equal(sweep.length, 3 + WIFI5_CHANNELS.length); assert.ok(sweep.every(c => c.ok === 2 && c.errors === 0 && c.frames === 0));
  assert.equal(sweep.find(c => c.mhz === 5220).inMeasuredRange, false); assert.equal(sweep[0].inMeasuredRange, true);
  assert.equal(report.steps.sweep.busiest5, 44, 'the channel with the strongest signal'); assert.equal(report.steps.sweep.rate, 20e6); assert.equal(report.steps.sweep.decodable, true);
  assert.equal(report.steps.decode5.ch, 44); assert.equal(report.steps.decode5.frames, 0); assert.ok(report.steps.decode5.captures > 0);
  // recordings: one bundle, each entry a .sigmf archive that parses
  const inside = untar(recording.bytes);
  assert.deepEqual(inside.map(f => f.name), ['espsdr-selftest-5ghz-ch44-xiao-esp32-s3.sigmf', 'espsdr-selftest-ble-xiao-esp32-s3.sigmf', 'espsdr-selftest-wifi-b-xiao-esp32-s3.sigmf', 'espsdr-selftest-802154-xiao-esp32-s3.sigmf']);
  assert.deepEqual(report.recordings, inside.map(f => f.name)); assert.match(recording.name, /^espsdr-selftest-recordings-xiao-esp32-s3-.*\.tar$/);
  for (const f of inside) assert.ok(parseRecording([f]).bursts.length >= 1);
  // decoder check: the fixtures played back by the fake radio are decoded for real
  const dc = report.steps.decoders;
  assert.deepEqual(Object.keys(dc), ['ble-adv', 'wifi-dsss', 'ieee802154']);
  assert.equal(dc['ble-adv'].rate, 16e6); assert.equal(dc['ble-adv'].tunedOffsetMHz, 2); assert.deepEqual(dc['ble-adv'].channels.map(c => c.ch), [37, 38, 39]);
  assert.ok(dc['ble-adv'].good >= 3 && dc['ble-adv'].devices >= 1, `BLE packets decoded from the fixture: ${dc['ble-adv'].good}`);
  assert.ok(dc['ble-adv'].recording.withSignal >= 1);
  assert.equal(dc['ieee802154'].channels.length, 16); assert.ok(dc['ieee802154'].good >= 3, `802.15.4 frames decoded from the fixture: ${dc['ieee802154'].good}`);
  assert.equal(dc['wifi-dsss'].good, 0, 'noise only on the Wi-Fi channels'); assert.ok(dc['wifi-dsss'].captures > 0);
  assert.ok(!JSON.stringify(report).match(/([0-9A-F]{2}:){5}[0-9A-F]{2}/i), 'no device addresses in the report');
  assert.ok(report.summary.some(l => /^BLE advertising: \d+ packets? with a good checksum from \d+ address/.test(l)));
  assert.ok(report.summary.some(l => /^Wi‑Fi 802.11b: 0 packets .* still sends 1 or 2 Mbit\/s beacons/.test(l)));
  assert.equal(dc['ble-adv'].captureMs, 1.02); assert.ok(dc['ble-adv'].channels.every(c => c.cutOff === 0));
  assert.equal(report.steps.interrupt.ok, true); assert.equal(report.steps.interrupt.captureInFlight, 'INTERRUPTED'); assert.equal(report.steps.interrupt.captureAfter, true);
  assert.equal(report.steps.reset.ok, true); assert.equal(report.steps.reset.captureAfter, true);
  assert.ok(report.summary.some(l => /not known to receive at 5 GHz/.test(l))); assert.ok(report.summary.some(l => /^Reset: the board was back/.test(l)));
  assert.ok(said.length > 30); JSON.stringify(report);
}
// ---- a 5 GHz board listens on the channel the user named ----
{
  const { report } = await runSelfTest({ radio: fakeRadio({ family: 'C5' }), settings, options: { ...quick, apChannel: 149, apWidth: 80, reset: false } });
  assert.equal(report.board.supports5GHz, true); assert.equal(report.steps.decode5.ch, 149); assert.equal(report.steps.decode5.chosenBy, 'the channel you entered');
  assert.deepEqual(report.expected, { apChannel: 149, apWidthMHz: 80, decoderScale: 0.03 }); assert.deepEqual(report.steps.reset, { skipped: 'not selected' });
  assert.equal(report.steps.sweep.channels.find(c => c.ch === 165).inMeasuredRange, false, 'channel 165 is above the measured range and is flagged');
}
// ---- the simulator: no commands, nothing to interrupt or reset, still a report ----
{
  const { report } = await runSelfTest({ radio: fakeRadio({ commands: false }), session: { simulated: true }, settings, options: quick });
  assert.ok(report.steps.identity.every(c => c.skipped)); assert.ok(report.steps.interrupt.skipped && report.steps.reset.skipped); assert.equal(report.steps.rates.length, 6);
}
// ---- the port goes away on reset: recorded, not thrown ----
{
  const { report } = await runSelfTest({ radio: fakeRadio({ resetLosesPort: true }), settings, options: quick });
  assert.equal(report.steps.reset.ok, false); assert.equal(report.steps.reset.portStayed, false);
  assert.ok(report.summary.some(l => /the port went away/.test(l))); assert.ok(report.summary.some(l => /^The link was lost/.test(l)));
}
// ---- decoder check only: no timing, no sweep, no reset ----
{
  const radio = fakeRadio(); let resets = 0; const r0 = radio.reset; radio.reset = async () => { resets++; return r0(); };
  const { report, recording } = await runSelfTest({ radio, settings, options: { ...quick, only: 'decoders' } });
  assert.equal(report.scope, 'decoder check only'); assert.deepEqual(Object.keys(report.steps), ['identity', 'decoders']);
  assert.equal(resets, 0); assert.ok(report.steps.decoders['ble-adv'].good >= 1); assert.equal(untar(recording.bytes).length, 3);
}
// ---- cancel: stops between steps and says so ----
{
  let n = 0;
  const { report } = await runSelfTest({ radio: fakeRadio(), settings, options: quick, cancelled: () => ++n > 4 });
  assert.equal(report.cancelled, true); assert.ok(!report.steps.reset); assert.ok(report.steps.rates.length < 6);
}
console.log('self-test ok: full sequence with decoder check on real fixtures, decoder check only, named AP channel, simulator, port lost on reset, cancel');
