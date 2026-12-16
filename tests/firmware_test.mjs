// Firmware: the index, choosing a build by chip, checking parts, the publish
// check, and the flasher's order of operations against a fake esptool.
//   node tests/firmware_test.mjs
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { variantFor, chipNames, manifestProblems, loadParts, sourceLinks, sha256, stampFor } from '../web/js/ui/firmware.js';
import { checkSet } from '../tools/firmware_check.mjs';
import { flash, chipId, ESPTOOL_VERSION } from '../web/flasher/flasher.js';

// ---- the index agrees with the upstream pin ----
const index = JSON.parse(readFileSync(new URL('../firmware/index.json', import.meta.url), 'utf8'));
const pin = JSON.parse(readFileSync(new URL('../tools/upstream_watch.json', import.meta.url), 'utf8'));
const image = index.images.find(i => i.id === 'sdr-stock');
assert.equal(image.source.commit, pin.commit, 'the firmware is built from the same commit the protocol baseline is pinned to');
assert.equal(image.source.repo, pin.repo); assert.equal(image.source.modified, false); assert.equal(image.licence, 'GPL-3.0-or-later');
assert.equal(image.release_tag, 'firmware-sdr-stock-' + pin.commit.slice(0, 7)); assert.deepEqual(image.profiles, ['esp32c3', 'esp32c5', 'esp32s3']);
assert.equal(readFileSync(new URL('../web/flasher/vendor/esptool-js/VERSION', import.meta.url), 'utf8').trim(), ESPTOOL_VERSION);
assert.ok(readFileSync(new URL('../firmware/PROVENANCE.md', import.meta.url), 'utf8').includes(pin.commit));
assert.ok(readFileSync(new URL('../.github/workflows/upstream-watch.yml', import.meta.url), 'utf8').includes("cron: '17 7 1 * *'"), 'the watch is monthly');

// ---- the signal source image: the page writes settings where the firmware's partition table puts them ----
{
  const src = index.images.find(i => i.id === 'sigsrc');
  assert.equal(src.licence, 'GPL-3.0-only'); assert.equal(src.source.path, 'firmware/sigsrc'); assert.ok(!src.source.commit, 'built from this repository, not from a pinned upstream commit');
  const csv = readFileSync(new URL('../firmware/sigsrc/partitions.csv', import.meta.url), 'utf8');
  const row = csv.split('\n').map(l => l.split(',').map(x => x.trim())).find(r => r[0] === src.settings.partition);
  assert.ok(row, 'the settings partition exists'); assert.equal(Number(row[3]), src.settings.offset); assert.equal(Number(row[4]), src.settings.size);
  const app = csv.split('\n').map(l => l.split(',').map(x => x.trim())).find(r => r[0] === 'factory');
  assert.ok(src.settings.offset + src.settings.size <= Number(app[3]) && src.settings.offset >= 0x9000, 'settings sit between the partition table and the application');
  assert.equal(sourceLinks(src, { built_by: 'LC-Linkous/espsdr-web@' + 'b'.repeat(40) })[0].href, 'https://github.com/LC-Linkous/espsdr-web/tree/' + 'b'.repeat(40) + '/firmware/sigsrc');
  assert.ok(!index.planned.some(p => p.name === 'Signal source'));
}

// ---- the patched receiver: its patch exists, and its builds must carry the "-dirty" stamp of a patched tree ----
{
  const xw = index.images.find(i => i.id === 'sdr-xw'), stock = index.images.find(i => i.id === 'sdr-stock');
  assert.equal(xw.source.commit, stock.source.commit, 'both receiver images are built from the same pin');
  assert.equal(xw.licence, 'GPL-3.0-or-later'); assert.equal(xw.source.modified, true); assert.equal(xw.derived, true);
  const patch = readFileSync(new URL(`../${xw.source.patches}/0001-xw-meta.patch`, import.meta.url), 'utf8');
  for (const word of ['XW_META ON', 'XW_TIME?', 'CAPS XW_META VERSION', ' XW%u %']) assert.ok(patch.includes(word), `the patch has ${word}`);
  assert.equal(stampFor(xw), xw.source.commit + '-dirty'); assert.equal(stampFor(stock), stock.source.commit);
  const variant = rev => ({ schema_version: 1, variants: Object.fromEntries(xw.profiles.map(p => [p, { target: p, flash_size: '2MB', git_revision: rev, parts: [{ name: '0-a.bin', offset: 0, size: 16, sha256: 'a'.repeat(64) }] }])) });
  assert.deepEqual(manifestProblems(variant(xw.source.commit + '-dirty'), xw), []);
  assert.ok(manifestProblems(variant(xw.source.commit), xw).length, 'an unpatched build is not accepted as the patched image');
  assert.ok(manifestProblems(variant(xw.source.commit + '-dirty'), stock).length, 'and a patched build is not accepted as the stock one');
  const snf = index.images.find(i => i.id === 'sniffer');
  assert.equal(snf.licence, 'GPL-3.0-only'); assert.equal(snf.source.path, 'firmware/sniffer'); assert.equal(index.planned.length, 0);
  const tone = index.images.find(i => i.id === 'tone');
  assert.equal(tone.licence, 'GPL-3.0-only'); assert.equal(tone.source.path, 'firmware/tone'); assert.equal(tone.release_tag, 'firmware-tone');
  assert.ok(readFileSync(new URL('../firmware/tone/sdkconfig.defaults', import.meta.url), 'utf8').includes('CONFIG_ESP_PHY_ENABLE_CERT_TEST=y'), 'the RF test functions are switched on for this image only');
  for (const other of ['sigsrc', 'sniffer']) assert.ok(!readFileSync(new URL(`../firmware/${other}/sdkconfig.defaults`, import.meta.url), 'utf8').includes('CERT_TEST'), `${other} is built without them`);
}

// ---- a set shaped like the one upstream's tools write ----
const sum = b => createHash('sha256').update(b).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'fw-'));
const files = {}, manifest = { schema_version: 1, version: pin.commit, variants: {} };
for (const id of image.profiles) {
  const parts = [['0-bootloader.bin', 0x0, 300], ['1-partition-table.bin', 0x8000, 64], ['2-esp-sdr.bin', 0x10000, 5000]].map(([name, offset, size]) => {
    const data = Uint8Array.from({ length: size }, (_, k) => (k * 7 + id.length + offset) & 255); files[`${id}/${name}`] = data;
    return { name, offset, size, sha256: sum(data), md5: 'x' };
  });
  manifest.variants[id] = { revision: id, label: id, target: id, chip: 'ESP32-' + id.slice(5).toUpperCase(), version: pin.commit, flash_size: '2MB', flash_size_policy: 'minimum', parts, git_revision: pin.commit, build_timestamp: '2026-12-08T01:02:03Z' };
  mkdirSync(join(dir, id)); for (const p of parts) writeFileSync(join(dir, id, p.name), files[`${id}/${p.name}`]);
}
writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));

assert.deepEqual(manifestProblems(manifest, image), []);
assert.equal(variantFor(manifest, 'esp32c5').id, 'esp32c5'); assert.equal(variantFor(manifest, 'esp32c6'), null);
assert.equal(chipNames(image.profiles), 'ESP32-C3, ESP32-C5 and ESP32-S3'); assert.equal(chipNames(['esp32']), 'ESP32');
assert.deepEqual(checkSet(image, dir).problems, []);
assert.equal(await sha256(files['esp32s3/2-esp-sdr.bin']), manifest.variants.esp32s3.parts[2].sha256);
assert.equal(sourceLinks(image, { idf: { esp32c3: 'a'.repeat(40), esp32s3: 'a'.repeat(40) }, run_url: 'https://x/run' }).length, 3, 'source, one ESP-IDF commit, the run');

// what must stop a publish or a flash
const bad = fn => { const m = structuredClone(manifest); fn(m); return manifestProblems(m, image).join(' | '); };
assert.match(bad(m => { delete m.variants.esp32c5; }), /no build for esp32c5/);
assert.match(bad(m => { m.variants.esp32c3.git_revision = pin.commit + '-dirty'; }), /not the pinned/);
assert.match(bad(m => { m.variants.esp32c3.parts[1].offset = 0x100; }), /overlaps/);
assert.match(bad(m => { m.variants.esp32s3.parts[2].size = 3 * 1024 * 1024; }), /past the flash/);
assert.match(bad(m => { m.variants.esp32s3.parts[0].name = '../x.bin'; }), /bad part name/);
writeFileSync(join(dir, 'esp32c3', '2-esp-sdr.bin'), new Uint8Array(5000));
assert.match(checkSet(image, dir).problems.join(), /esp32c3\/2-esp-sdr.bin: SHA-256 differs/);

// loading parts: order, and a changed byte is refused
const get = id => async name => files[`${id}/${name}`];
const parts = await loadParts(variantFor(manifest, 'esp32s3'), get('esp32s3'));
assert.deepEqual(parts.map(p => [p.name, p.address]), [['0-bootloader.bin', 0], ['1-partition-table.bin', 0x8000], ['2-esp-sdr.bin', 0x10000]]);
await assert.rejects(loadParts(variantFor(manifest, 'esp32s3'), async name => { const d = files[`esp32s3/${name}`].slice(); d[5] ^= 1; return d; }), /SHA-256 does not match/);
await assert.rejects(loadParts(variantFor(manifest, 'esp32s3'), async name => files[`esp32s3/${name}`].slice(1)), /bytes, the manifest says/);

// ---- the flasher: detect, ask for parts, only then erase and write ----
assert.equal(chipId('ESP32-C5 (revision v1.0)'), 'esp32c5'); assert.equal(chipId('ESP32-S3 (QFN56) (revision v0.2)'), 'esp32s3'); assert.equal(chipId('ESP32-C61'), 'esp32c61'); assert.equal(chipId('ESP32-D0WD-V3'), 'esp32');
function fakeEsptool(chip) {
  const calls = [];
  class Transport { constructor() {} async disconnect() { calls.push('disconnect'); } }
  class ESPLoader {
    constructor() { this.chip = { getChipFeatures: async () => ['WiFi'], getCrystalFreq: async () => 40, readMac: async () => 'AA:BB:CC:00:11:22' }; }
    async main() { calls.push('connect'); return chip; }
    async eraseFlash() { calls.push('erase'); }
    async writeFlash(o) { calls.push('write ' + o.fileArray.map(f => '0x' + f.address.toString(16)).join(',')); o.fileArray.forEach((f, i) => { assert.ok(f.data instanceof Uint8Array); o.reportProgress(i, f.data.length, f.data.length); }); assert.equal(o.flashSize, 'keep'); }
    async after(mode) { calls.push(mode); }
  }
  return { lib: { Transport, ESPLoader }, calls };
}
{
  const { lib, calls } = fakeEsptool('ESP32-S3 (QFN56) (revision v0.2)'); const progress = [];
  const f = await flash(async target => { calls.push('pick ' + target); return loadParts(variantFor(manifest, target), get(target)); }, { impl: lib, onProgress: p => progress.push(p) });
  assert.deepEqual(calls, ['connect', 'pick esp32s3', 'erase', 'write 0x0,0x8000,0x10000', 'hard_reset', 'disconnect']);
  assert.equal(f.target, 'esp32s3'); assert.equal(f.flash_ok, 'yes'); assert.equal(f.mac, 'aa:bb:cc:00:11:22'); assert.equal(f.parts.length, 3);
  assert.ok(progress.at(-1) > 0.99 && progress.every((p, i) => !i || p >= progress[i - 1]), 'progress runs to 1 across all parts');
}
{ // a chip with no build: stopped before anything is erased
  const { lib, calls } = fakeEsptool('ESP32-C6 (revision v0.1)');
  await assert.rejects(flash(async target => { if (!variantFor(manifest, target)) throw new Error('no build for ' + target); }, { impl: lib }), e => /no build for esp32c6/.test(e.message) && e.facts.erase_ok === '' && e.facts.flash_ok === 'no');
  assert.deepEqual(calls, ['connect', 'disconnect']);
}
{ // erase off: nothing erased
  const { lib, calls } = fakeEsptool('ESP32-C3 (QFN32)');
  await flash(async t => loadParts(variantFor(manifest, t), get(t)), { impl: lib, eraseAll: false });
  assert.ok(!calls.includes('erase'));
}
rmSync(dir, { recursive: true, force: true });
console.log('firmware ok: index matches the pin, manifest and publish checks, part hashes, flasher order (detect, pick, erase, write, reset)');
