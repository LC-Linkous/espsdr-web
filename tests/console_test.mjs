// The console's pure parts: line kinds from the log prefixes, and the text
// file built for Download / Copy in each log mode.
//   node tests/console_test.mjs
import { kindOf, buildLogFile, formatLine } from '../web/js/ui/console.js';
import assert from 'node:assert/strict';

assert.equal(kindOf('→ INFO'), 'cmd');
assert.equal(kindOf('← S3SDR 1 burst 16380'), 'reply');
assert.equal(kindOf('⚠ Serial read timed out'), 'page');
assert.equal(kindOf('[preset] ble'), 'page');

const t = new Date(2026, 11, 5, 9, 4, 7);
const entries = ['Connected: ESP32-S3', '→ INFO', '← S3SDR 1 burst 16380', '[preset] ble', '→ GAIN?', '← GAIN HARDWARE']
  .map(text => ({ t, kind: kindOf(text), text }));
assert.equal(formatLine(entries[1]), '[09:04:07] → INFO');

const body = (mode) => buildLogFile(entries, mode, ['espsdr-web v1 console log']).split('\n');
const all = body('all'), io = body('io'), cmd = body('cmd');
assert.equal(all[0], '# espsdr-web v1 console log', 'header lines are marked with #');
assert.equal(all[1], '# log: everything (6 lines)');
assert.equal(all[2], '', 'blank line between header and log');
assert.equal(all.filter(l => l.startsWith('[')).length, 6);
assert.deepEqual(io.filter(l => l.startsWith('[')), ['[09:04:07] → INFO', '[09:04:07] ← S3SDR 1 burst 16380', '[09:04:07] → GAIN?', '[09:04:07] ← GAIN HARDWARE']);
assert.equal(io[1], '# log: commands + replies (4 lines)');
assert.deepEqual(cmd.filter(l => l.startsWith('[')), ['[09:04:07] → INFO', '[09:04:07] → GAIN?']);
assert.equal(body('nonsense')[1], '# log: everything (6 lines)', 'an unknown mode falls back to everything');
console.log('console ok: kinds from prefixes, three log modes, header + lines in the text file');
