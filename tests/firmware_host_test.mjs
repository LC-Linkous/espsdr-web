// The firmware's real C source, run on this PC (firmware/test/run.sh), and
// what it printed read with the page's own code: every frame line the sniffer
// printed must parse, the signal source's packets must be recognised in them,
// and both STATUS replies must hold every field the Firmware page shows.
//   node tests/firmware_host_test.mjs
// Needs a C compiler and a POSIX shell; says so and passes where there is none
// (CI has both and runs firmware/test/run.sh as its own step too).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseFrameLine, describe, SniffTally } from '../web/js/decode/sniffer.js';
import { describeTone, toneCommand, packetCommand } from '../web/js/ui/tonepanel.js';

let text;
try { text = execFileSync('sh', [fileURLToPath(new URL('../firmware/test/run.sh', import.meta.url))], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 }); }
catch (e) {
  if (e.code === 'ENOENT' || /cc: not found|cc: command not found|not recognized|sanitizer|libasan/i.test(String(e.stderr || e.message))) { console.log('firmware_host_test: skipped, needs sh and a C compiler with the address sanitizer (' + String(e.stderr || e.message).trim().split('\n')[0].slice(0, 90) + ')'); process.exit(0); }
  throw new Error('firmware/test/run.sh failed:\n' + (e.stdout || '').split('\n').slice(-6).join('\n') + '\n' + e.stderr);
}
assert.match(text, /sigsrc host test ok: \d+ checks/); assert.match(text, /sniffer host test ok: \d+ checks/); assert.match(text, /tone host test ok: \d+ checks/);
const [srcPart, rest] = text.split(/sigsrc host test ok.*\n/), [snfPart, tonePart] = rest.split(/sniffer host test ok.*\n/);
const replies = part => part.split('\n').filter(l => l.startsWith('< ')).map(l => l.slice(2));

// ---- signal source: STATUS has what the control panel reads (web/js/firmware-page.js, show()) ----
const srcStatus = replies(srcPart).filter(l => l.startsWith('STATUS ')).map(l => JSON.parse(l.slice(7)));
assert.ok(srcStatus.length >= 4);
for (const st of srcStatus) {
  for (const k of ['running', 'autostart', 'cycle']) assert.equal(typeof st[k], 'boolean', k);
  for (const k of ['dwell_ms', 'id', 'power', 'uptime_ms']) assert.equal(typeof st[k], 'number', k);
  assert.match(st.country, /^[A-Z0-9]{2}$/); assert.match(st.now, /^(none|all|ble|z154|wifi)$/);
  for (const r of ['ble', 'z154', 'wifi']) for (const k of ['on', 'ready', 'interval', 'sent', 'failed', 'err']) assert.ok(k in st[r], `${r}.${k}`);
  assert.equal(typeof st.z154.supported, 'boolean'); assert.ok(Array.isArray(st.z154.channels) && Array.isArray(st.wifi.channels) && st.wifi.channels5.length === 4);
  assert.match(String(st.wifi.rate), /^(1|6|24|54|CYCLE)$/);
}
const page = readFileSync(new URL('../web/js/firmware-page.js', import.meta.url), 'utf8');
for (const used of page.match(/\bst\.[a-z0-9_.]+/g)) {                          // every st.x.y the panel mentions exists in a real reply
  const path = used.split('.').slice(1).filter(k => !['join', 'filter', 'length', 'map'].includes(k));
  let v = srcStatus[0]; for (const k of path) { assert.ok(v != null && k in v, `the page reads ${used}, the firmware does not send it`); v = v[k]; }
}
const version = replies(srcPart).find(l => l.startsWith('VERSION ')); assert.equal(JSON.parse(version.slice(8)).image, 'sigsrc');

// ---- sniffer: every frame line parses, the source's packets are recognised on all three radios ----
const frameLines = snfPart.split('\n').filter(l => l.startsWith('F '));
assert.ok(frameLines.length >= 30);
const tally = new SniffTally(), ours = { W: 0, B: 0, Z: 0 };
for (const line of frameLines) {
  const f = parseFrameLine(line); assert.ok(f, 'the page reads: ' + line.slice(0, 60));
  assert.ok(describe(f).what); tally.add(f);
  if (f.source) { ours[f.kind]++; assert.equal(f.source.seq, 77); assert.equal(f.source.id, f.kind === 'Z' ? 0x34 : 0x1234); assert.equal(f.source.powerDbm, -4); }
}
assert.ok(ours.W >= 2 && ours.B >= 2 && ours.Z >= 2, 'source packets recognised from the sniffer on Wi-Fi, BLE and 802.15.4: ' + JSON.stringify(ours));
const cut = parseFrameLine(frameLines.find(l => / 40 08000000ffffffffffff025857123401$/.test(l)));
assert.equal(cut.cut, true); assert.equal(cut.source, null, 'a frame cut before the record is not claimed as ours');
assert.equal(tally.summary().sources.length, 3);
const snfStatus = replies(snfPart).filter(l => l.startsWith('STATUS ')).map(l => JSON.parse(l.slice(7)));
const panel = readFileSync(new URL('../web/js/ui/snifferpanel.js', import.meta.url), 'utf8');
for (const used of new Set(panel.match(/\bst(?:atus)?\.[a-z0-9_]+/g))) assert.ok(used.split('.')[1] in snfStatus[0], `the panel reads ${used}, the firmware does not send it`);
assert.equal(JSON.parse(replies(snfPart).find(l => l.startsWith('VERSION ')).slice(8)).image, 'sniffer');

// ---- test tone: every STATUS reply reads as a sentence, and the commands the panel builds are ones the firmware accepted ----
const toneStatus = replies(tonePart).filter(l => l.startsWith('STATUS ')).map(l => JSON.parse(l.slice(7)));
assert.ok(toneStatus.length >= 4);
for (const st of toneStatus) for (const k of ['output', 'channel', 'mhz', 'atten_qdb', 'rate', 'hold_s', 'left_s', 'starts', 'auto_stops']) assert.ok(k in st, k);
assert.match(describeTone(toneStatus.find(s => s.output === 'off')), /^Nothing on the air/);
assert.equal(describeTone(toneStatus.find(s => s.output === 'tone-wifi')), 'Carrier on 2437 MHz, 10 dB below full power; stops by itself in 60 s.');
assert.match(describeTone(toneStatus.find(s => s.output === 'pkt-wifi')), /^Wi‑Fi test packets at 54 Mbit\/s on 2462 MHz, 5 dB below full power/);
const accepted = tonePart.split('\n').filter((l, i, all) => l.startsWith('> ') && all[i + 1]?.startsWith('< OK')).map(l => l.slice(2));
assert.equal(toneCommand(2450, 0), 'TONE MHZ 2450 0'); assert.ok(accepted.includes('TONE MHZ 2450'), 'the firmware accepted a carrier by frequency');
assert.equal(packetCommand(11, '54', 5, 200), 'PKT WIFI 11 54 20 200'); assert.ok(accepted.some(c => c.startsWith('PKT WIFI 11 54 20 200')), 'and packets in the form the panel sends');
const tonePanel = readFileSync(new URL('../web/js/ui/tonepanel.js', import.meta.url), 'utf8');
for (const used of new Set(tonePanel.match(/\bst\.[a-z0-9_]+/g))) assert.ok(used.split('.')[1] in toneStatus[0], `the tone panel reads ${used}, the firmware does not send it`);
console.log(`firmware_host_test: all three firmwares ran on this PC; ${frameLines.length} sniffer lines parse (${ours.W + ours.B + ours.Z} from the signal source), STATUS replies hold every field the page reads`);
