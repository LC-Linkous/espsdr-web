// EspSdr.send() and the exclusive lock, against a fake board on a fake port:
// replies land with the command that asked, multi-line replies are collected,
// binary commands are refused, and FREQ / GAIN / BANDWIDTH / GPIO keep the
// page's cached state honest.
//   node tests/radio_send_test.mjs
import { EspSdr } from '../web/js/device/espsdr.js';
import assert from 'node:assert/strict';

const enc = new TextEncoder(), dec = new TextDecoder();
const r = new EspSdr();
const reply = (text, delay) => setTimeout(() => {
  r.queue.push(enc.encode(text)); r.queued += text.length; if (r.wake) r.wake();
}, delay);
// A slow, chatty fake: replies arrive 20–60 ms later, some in two lines.
r.writer = { write: async bytes => {
  const cmd = dec.decode(bytes).trim();
  if (cmd === 'LIMITS?') reply('LIMITS {"rates":[80000000]}\n', 40);
  else if (cmd === 'HELP') { reply('commands:\n', 20); reply('  INFO CAPS LIMITS?\n', 60); }
  else if (cmd.startsWith('GPIO ')) reply(`OK ${cmd}\n`, 30);
  else if (cmd.startsWith('FREQ ') || cmd.startsWith('GAIN ') || cmd.startsWith('BANDWIDTH ')) reply('OK\n', 20);
  else reply('ERR unknown\n', 20);
} };
r.hasGpio = true; r.gpioPins = [{ pin: 4, state: 'Z' }];
r.frequency = 2442; r.gainSetting = 'HARDWARE'; r.bwLimits = [14, 62, 1, 0]; r.bwSetting = 'auto';

// Fired together: without the lock, GPIO would read the LIMITS line.
const [a, g, b] = await Promise.all([r.send('LIMITS?'), r.setGpio(4, '1'), r.send('HELP')]);
assert.deepEqual(a.lines, ['LIMITS {"rates":[80000000]}']);
assert.equal(r.gpioPins[0].state, '1');
assert.deepEqual(b.lines, ['commands:', 'INFO CAPS LIMITS?'], 'second line within 150 ms is collected');

assert.equal((await r.send('FREQ 2412')).reapplied, true);
assert.equal(r.frequency, null, 'FREQ from the box forgets the cached tuning');
await r.send('GAIN MANUAL 30'); assert.equal(r.gainSetting, null);
await r.send('BANDWIDTH 20'); assert.equal(r.bwSetting, 'unknown');
await r.send('GPIO 4 Z'); assert.equal(r.gpioPins[0].state, 'Z');
assert.deepEqual((await r.send('BOGUS')).lines, ['ERR unknown']);
await assert.rejects(r.send('CAP16 4096 0'), /binary/);
await assert.rejects(r.send('spec 512'), /binary/);
console.log('radio send ok');
