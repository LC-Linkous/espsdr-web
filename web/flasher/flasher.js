// flasher.js — write an ESP-IDF build (bootloader, partition table, application) to an ESP32-family
// board from the browser.
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Lauren Linkous. Part of the espsdr-web flasher component, licensed separately
// from the rest of espsdr-web (see LICENSE and NOTICE in this directory). Adapted from fox-bench's
// flasher by the same author.
//
// Wraps Espressif's esptool-js (Apache-2.0), vendored in vendor/esptool-js/ and loaded the first
// time it is needed. Only that copy: a page that writes firmware loads no code from a CDN. If it
// does not load, flashing is unavailable and the page says so.
//
// A flash is: the user picks the board's port → connect, detect the chip, run the stub → ask the
// caller which parts belong on that chip (nothing has been erased yet, so "none" is a safe answer)
// → optionally erase the whole flash → write each part at its offset, MD5-verified by the chip →
// hard reset into the new firmware.
import { md5 } from './md5.js';

export const ESPTOOL_VERSION = '0.7.0';                       // keep in step with vendor/esptool-js/VERSION
export const ESPTOOL_LOCAL = new URL('./vendor/esptool-js/bundle.js', import.meta.url).href;

let esptool = null;
export async function loadEsptool() {
  if (esptool) return esptool;
  try { esptool = await import(ESPTOOL_LOCAL); return esptool; }
  catch (e) { throw new Error(`could not load esptool-js from this site (${e.message || e}): flasher/vendor/esptool-js/bundle.js is missing or not served, so flashing is not available here`); }
}

/** esptool's chip name ("ESP32-C3 (QFN32) (revision v0.4)", "ESP32-S3") as an ESP-IDF target: esp32c3, esp32s3, esp32 … */
export function chipId(name) {
  const flat = String(name || '').trim().split(/[\s(]/)[0].toLowerCase().replace(/-/g, '');
  const m = flat.match(/^esp32(s31|s2|s3|c2|c3|c5|c61|c6|h2|p4)?/);
  return m ? m[0] : flat;
}

/**
 * Flash a board on a port the user picks. Resolves with the chip's facts.
 *   pick(target, facts)  async: the parts for the detected chip, [{ name, address, data: Uint8Array }].
 *                        Called before anything is erased or written. Throw to stop (for example,
 *                        "there is no build for this chip").
 *   opts: { eraseAll, baud, onLog(text), onProgress(fraction, partName), onPhase(text), impl, port }
 * `impl` replaces the esptool-js module and `port` the SerialPort (tests pass fakes).
 */
export async function flash(pick, { eraseAll = true, baud = 460800, onLog = () => {}, onProgress = () => {}, onPhase = () => {}, impl = null, port = null } = {}) {
  const lib = impl || await loadEsptool();
  if (!impl && !port && !('serial' in globalThis.navigator)) throw new Error('Web Serial is not available in this browser (use Chrome or Edge on a laptop or desktop)');
  if (!port) onPhase('Choose the board\'s port');
  port = port || (impl ? null : await navigator.serial.requestPort());
  const transport = new lib.Transport(port, false);
  const terminal = { clean() {}, writeLine: t => onLog(t), write: t => onLog(t) };
  const loader = new lib.ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal });
  const t0 = performance.now();
  const facts = { chip: '', target: '', revision: '', features: '', crystal: '', mac: '', flash_size: '', erase_ok: '', flash_ok: '', parts: [], seconds: 0 };
  try {
    onPhase('Connecting (if it does not answer: hold the BOOT button, tap RESET, release BOOT)');
    facts.chip = await loader.main();                   // detect, print facts, run the stub, change baud
    facts.target = chipId(facts.chip);
    try { facts.revision = String(await loader.chip.getChipRevision?.(loader) ?? ''); } catch {}
    try { facts.features = (await loader.chip.getChipFeatures(loader)).join(' '); } catch {}
    try { facts.crystal = String(await loader.chip.getCrystalFreq(loader)) + 'MHz'; } catch {}
    try { facts.mac = (await loader.chip.readMac(loader)).toLowerCase(); } catch {}
    try { facts.flash_size = (await loader.detectFlashSize?.()) || ''; } catch {}
    onPhase(`Found an ${facts.chip.split(' (')[0]}; fetching its build`);
    const parts = await pick(facts.target, facts);      // nothing erased yet
    if (!Array.isArray(parts) || !parts.length) throw new Error('no firmware parts for this chip');
    facts.parts = parts.map(p => ({ name: p.name, address: '0x' + p.address.toString(16), bytes: p.data.length }));
    if (eraseAll) {
      onPhase('Erasing the whole flash');
      try { await loader.eraseFlash(); facts.erase_ok = 'yes'; } catch (e) { facts.erase_ok = 'no'; throw e; }
    } else facts.erase_ok = 'skipped';
    const total = parts.reduce((n, p) => n + p.data.length, 0);
    onPhase(`Writing ${parts.length} parts (${(total / 1024).toFixed(0)} kB)`);
    await loader.writeFlash({
      fileArray: parts.map(p => ({ data: p.data, address: p.address })),
      flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep', eraseAll: false, compress: true,
      reportProgress: (i, written, size) => {
        const before = parts.slice(0, i).reduce((n, p) => n + p.data.length, 0);
        onProgress(total ? (before + (size ? written / size : 0) * parts[i].data.length) / total : 0, parts[i]?.name || '');
      },
      calculateMD5Hash: img => md5(img),
    });
    facts.flash_ok = 'yes';
    onPhase('Resetting into the new firmware');
    try { await loader.after('hard_reset'); } catch {}
  } catch (e) {
    if (!facts.flash_ok) facts.flash_ok = 'no';
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { facts });
  } finally {
    facts.seconds = Math.round((performance.now() - t0) / 100) / 10;
    try { await transport.disconnect(); } catch {}
  }
  return facts;
}
