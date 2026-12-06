// The Settings tab's file handling and the Board tab's fact list, both pure.
//   node tests/settings_board_test.mjs
import { sanitize, buildFile, parseFile, SETTING_IDS } from '../web/js/ui/settings.js';
import { boardFacts, BOOT_PINS } from '../web/js/ui/board.js';
import assert from 'node:assert/strict';

// ---- settings: only known ids with the right type survive ----
const kinds = { freq: 'value', agc: 'checkbox', bands: 'value' };
const { settings, dropped } = sanitize({ freq: 2412, agc: false, bands: 'ble', bogus: 1, agcx: true, freq2: 'x', __proto__: { evil: 1 } }, kinds);
assert.deepEqual(settings, { freq: '2412', agc: false, bands: 'ble' }, 'numbers become control strings, booleans stay');
assert.deepEqual(dropped.sort(), ['agcx', 'bogus', 'freq2']);
assert.deepEqual(sanitize({ freq: true, agc: 'yes', bands: { a: 1 } }, kinds).settings, {}, 'wrong types are dropped');
assert.deepEqual(sanitize({ bands: 'x'.repeat(65) }, kinds).settings, {}, 'absurdly long values are dropped');
for (const bad of [null, 'text', 7, [1, 2]]) assert.deepEqual(sanitize(bad, kinds).settings, {});

// ---- settings file round trip ----
const file = buildFile({ freq: '2412', agc: false }, '1.0.0');
assert.deepEqual(parseFile(file), { freq: '2412', agc: false });
assert.equal(JSON.parse(file).app, 'espsdr-web');
assert.deepEqual(parseFile('{"freq":"2480"}'), { freq: '2480' }, 'a bare { id: value } object is accepted');
assert.throws(() => parseFile('{"app":"nanovna-web","settings":{}}'), /nanovna-web/);
assert.throws(() => parseFile('not json'));
assert.equal(new Set(SETTING_IDS).size, SETTING_IDS.length, 'no setting id is listed twice');
assert.ok(SETTING_IDS.indexOf('decAuto') < SETTING_IDS.indexOf('decDecoder'), "the decoder's options are applied before the decoder");

// ---- board facts ----
assert.deepEqual(boardFacts(null, { connected: false }), []);
const radio = { deviceName: 'ESP32-S3', identity: 'S3SDR 6 burst 16380', maxSamples: 16380, caps: ['GAIN', 'HWAGC', 'GPIO'],
  rxRates: [80000000, 16000000], sampleBits: [8, 10], gainMin: 0, gainMax: 60, gainStep: 1, hasGain: true, hasHwAgc: true,
  bwLimits: [14, 62, 1, 0], hasGpio: true, gpioPins: [{ pin: 4, state: 'Z' }, { pin: 5, state: '1' }] };
const facts = Object.fromEntries(boardFacts(radio, { connected: true, simulated: false, replay: false }));
assert.equal(facts.Source, 'Board');
assert.equal(facts['Sample rates'], '80, 16 MS/s');
assert.equal(facts.Gain, 'index 0 to 60, step 1, hardware AGC available');
assert.equal(facts['Analog filter'], '14 to 62 MHz, step 1');
assert.equal(facts.GPIO, '4, 5');
assert.equal(facts.Capabilities, 'GAIN HWAGC GPIO');
assert.equal(facts['Firmware build'], 'not reported (this firmware has no VERSION query)');
const live = { connected: true, simulated: false, replay: false };
const built = { ...radio, protocol: 6, build: { revision: '3ab3b65bb62f2d9427ee33c2c3b627427e729294-dirty', build_timestamp: '2026-11-16T12:00:00Z', build_date: '2026-11-16', profile: 'esp32s3' } };
const f6 = Object.fromEntries(boardFacts(built, live, 6));
assert.equal(f6.Protocol, '6 (the version this page is tested against)');
assert.equal(f6['Firmware build'], 'revision 3ab3b65 (modified) · 2026-11-16T12:00:00Z · profile esp32s3');
assert.match(Object.fromEntries(boardFacts({ ...built, protocol: 7 }, live, 6)).Protocol, /^7, but this page is tested against 6: the firmware is newer/);
assert.match(Object.fromEntries(boardFacts({ ...built, protocol: 5 }, live, 6)).Protocol, /older than the page/);
const replay = boardFacts({ identity: 'SigMF demo', deviceName: 'Replaying demo' }, { connected: true, simulated: true, replay: true });
assert.deepEqual(replay, [['Source', 'Recording'], ['Device', 'Replaying demo'], ['Firmware reply', 'SigMF demo']]);
// Boot-mode pins are flagged only for families checked against the datasheet, and every flagged pin is one the boards really expose.
const exposed = { C3: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], S3: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 21, 38, 39, 40, 41, 42, 45, 46, 47, 48] };   // GPIO? replies in hardware-log/, 2026-12-05
for (const [family, pins] of Object.entries(BOOT_PINS)) for (const pin of pins) assert.ok(exposed[family].includes(pin), `${family} GPIO ${pin}`);
assert.deepEqual(Object.keys(BOOT_PINS).sort(), ['C3', 'S3']);
console.log('settings + board ok: file sanitised and round-tripped, board facts for board and recording');
