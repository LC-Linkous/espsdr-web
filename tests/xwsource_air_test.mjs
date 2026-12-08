// The signal source's packets, as the firmware's C code builds them, put on a
// synthetic air and run through the real decoders: is the source recognised,
// with the right ID and sequence number?
//   python3 tools/synth_xwsrc.py --out /tmp/xwsrc && node tests/xwsource_air_test.mjs /tmp/xwsrc
// Without a directory it makes one itself when python3 and numpy are there,
// and says so and passes when they are not (CI always passes the directory).
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFrame } from '../web/js/decode/pipeline.js';
import { sourceOf } from '../web/js/decode/xwsource.js';

let dir = process.argv[2];
if (!dir) {
  dir = mkdtempSync(join(tmpdir(), 'xwsrc-'));
  const root = fileURLToPath(new URL('..', import.meta.url));
  try { execFileSync('python3', [join(root, 'tools/synth_xwsrc.py'), '--vectors', join(root, 'fixtures/xwsrc_vectors.json'), '--out', dir], { stdio: 'pipe' }); }
  catch (e) { console.log('xwsource_air_test: skipped, python3 with numpy is needed to make the signals (' + String(e.message).split('\n')[0].slice(0, 80) + ')'); process.exit(0); }
}
const about = JSON.parse(readFileSync(join(dir, 'about.json'), 'utf8'));
const load = name => { const b = readFileSync(join(dir, name)); const i8 = new Int8Array(b.buffer, b.byteOffset, b.length); const iq = new Float32Array(i8.length); for (let k = 0; k < iq.length; k++) iq[k] = i8[k] / 128; return iq; };
const run = (file, id, centerMHz) => decodeFrame({ iq: load(file), rateHz: about.rate, centerHz: centerMHz * 1e6, t: 0 }, id).packets.filter(p => p.crcOk);

const ble = run('ble.ci8', 'ble-adv', about.ble.center_mhz);
assert.equal(ble.length, 1, 'the BLE advertisement decodes with a good checksum');
const sb = sourceOf(ble[0]);
assert.ok(sb, 'and is recognised as a signal source packet');
assert.equal(sb.kind, 'ble'); assert.equal(sb.id, about.record.id); assert.equal(sb.seq, about.record.seq); assert.equal(sb.powerDbm, about.record.power);

const z = run('z154.ci8', 'ieee802154', about.z154.center_mhz);
assert.equal(z.length, 1, 'the 802.15.4 frame decodes with a good checksum');
const sz = sourceOf(z[0]);
assert.ok(sz, 'and is recognised as a signal source packet');
assert.equal(sz.kind, 'z154'); assert.equal(sz.id, about.record.id & 0xff); assert.equal(sz.seq, about.record.seq & 0xffff); assert.equal(sz.seqBits, 16);

// an ordinary packet from someone else is not mistaken for ours
assert.equal(sourceOf({ decoder: 'ble-adv', raw: '4209112233445566020106' }), null);
console.log('xwsource_air_test: the firmware\'s BLE and 802.15.4 packets decode from the air and are recognised (ID, sequence number, power)');
