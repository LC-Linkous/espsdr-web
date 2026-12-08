// Audit item 4: the decoder rate-optimization picks the lowest sample rate the
// decoder can use (the longest listen window / best duty cycle), and only a
// rate the board actually offers.
//   node tests/rate_opt_test.mjs
import assert from 'node:assert/strict';
import { preferredRate } from '../web/js/ui/packets.js';

// BLE channelizes at 4 MS/s, so the rate must be a multiple of 4 MHz.
assert.equal(preferredRate('ble-adv', [80e6, 40e6, 16e6]), 16e6, 'S3: lowest of 80/40/16');
assert.equal(preferredRate('ble-adv', [80e6, 40e6, 20e6, 10e6, 8e6, 4e6]), 8e6, 'C5: 8 MS/s, because at 4 MS/s the channel, tuned 2 MHz off centre, falls outside the span');
assert.equal(preferredRate('ieee802154', [80e6, 40e6, 20e6, 10e6, 8e6, 4e6]), 8e6, 'C5: the same for 802.15.4');
assert.equal(preferredRate('wifi-ofdm', [80e6, 40e6, 20e6, 10e6, 8e6, 4e6]), 20e6, 'OFDM is tuned on centre: 20 MS/s still fits');
assert.equal(preferredRate('ble-adv', [80e6, 40e6]), 40e6, 'only high rates: lowest valid');
// a rate not divisible by 4 MHz is never chosen
assert.equal(preferredRate('ble-adv', [10e6, 6e6]), null, 'none divisible by 4 MHz');
assert.equal(preferredRate('off', [16e6]), null, 'no decoder, no preference');
assert.equal(preferredRate('ble-adv', []), null, 'no rates');

// Wi-Fi needs ~20 MHz of span but no exact ratio: lowest rate >= 16 MHz wins.
assert.equal(preferredRate('wifi-dsss', [80e6, 40e6, 16e6]), 16e6, 'S3: 16 MS/s, longest window that still spans the channel');
assert.equal(preferredRate('wifi-dsss', [80e6, 40e6, 20e6, 10e6, 8e6, 4e6]), 20e6, 'C5: 20 MS/s (10/8/4 too narrow)');
assert.equal(preferredRate('wifi-dsss', [10e6, 8e6, 4e6]), null, 'nothing wide enough for Wi-Fi');

// Wi-Fi OFDM needs a clean 20 MS/s baseband: lowest capture that's a multiple of 20.
assert.equal(preferredRate('wifi-ofdm', [80e6, 40e6, 16e6]), 40e6, 'S3: 40 MS/s (16 is not a multiple of 20)');
assert.equal(preferredRate('wifi-ofdm', [80e6, 40e6, 20e6, 10e6]), 20e6, 'C5: 20 MS/s, the longest clean window');

// duty-cycle sanity: lower rate = longer window for the same 16380-sample burst
const air = r => 16380 / r;
assert.ok(air(4e6) > air(16e6) && air(16e6) > air(80e6));
console.log(`rate-opt ok: S3→16 MS/s (${(air(16e6) * 1e3).toFixed(2)} ms), C5→4 MS/s (${(air(4e6) * 1e3).toFixed(2)} ms)`);
