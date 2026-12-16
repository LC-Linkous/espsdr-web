'use strict';

/*
 * espsdr.js — Web Serial client for ESP-SDR burst firmware. Talks the
 * ESP-SDR burst protocol:
 *   https://github.com/ESPARGOS/esp-sdr/blob/main/docs/protocol.md
 *
 * It negotiates with whatever family answers INFO (S3, C5 and C3 are the
 * supported boards; the rate list and filter range come from LIMITS?) and
 * does: connect + SYNC, INFO/CAPS/GAIN/LIMITS negotiation, FREQ tuning, raw
 * CAP16/CAP20 captures with CRC32 check, IQ unpacking, BANDWIDTH (analog
 * filter), and a JS FFT for the spectrum. We use raw captures (not the SPEC
 * stream) because one CAP16 gives both the spectrum and the raw I/Q that the
 * other views — and later the decoders — need.
 *
 * No network, no server. Everything runs against the serial port.
 *
 * License note (LICENSES.md): this file came to espsdr-web from espsdr-demo's
 * radio.js and contains portions adapted from ESPARGOS/esp-web-sdr,
 * GPL-3.0-or-later; it keeps that license whatever the rest of the repo uses.
 */

// ---- CRC32 (zlib polynomial 0xEDB88320), matches the firmware ----
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- in-place radix-2 FFT (same structure as the ESPARGOS viewer) ----
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len *= 2) {
    const a = -2 * Math.PI / len, cr = Math.cos(a), ci = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let wr = 1, wi = 0;
      for (let j = 0; j < len / 2; j++) {
        const k = i + j, l = k + len / 2;
        const tr = re[l] * wr - im[l] * wi, ti = re[l] * wi + im[l] * wr;
        re[l] = re[k] - tr; im[l] = im[k] - ti;
        re[k] += tr; im[k] += ti;
        const next = wr * cr - wi * ci;
        wi = wr * ci + wi * cr; wr = next;
      }
    }
  }
}

// Power spectrum in dBFS-ish units from interleaved I/Q (Float32, -1..1).
// DC-removed, Hann-windowed, FFT-shifted so bin 0 is the lowest frequency.
let _ws;
// FFT window coefficients, by name. Hann is the default (good general
// resolution/leakage balance); Blackman-Harris trades resolution for far
// lower side lobes (dynamic range); flat-top is for amplitude accuracy; a
// rectangular window is the sharpest resolution with the worst leakage.
const WINDOWS = {
  hann: (i, N) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)),
  blackmanharris: (i, N) => { const x = 2 * Math.PI * i / (N - 1); return 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x); },
  flattop: (i, N) => { const x = 2 * Math.PI * i / (N - 1); return 0.21557895 - 0.41663158 * Math.cos(x) + 0.277263158 * Math.cos(2 * x) - 0.083578947 * Math.cos(3 * x) + 0.006947368 * Math.cos(4 * x); },
  rect: () => 1,
};

/**
 * Welch power spectrum in dBFS (uncalibrated).
 * @param {Float32Array} iq interleaved I/Q
 * @param {number} n FFT size
 * @param {{window?:string, iqCorrect?:boolean}} [opts]
 *   window: a key of WINDOWS (default 'hann').
 *   iqCorrect: blind I/Q-imbalance correction for image rejection — estimated
 *     over the whole burst (orthogonalize Q against I, equalize power). Opt-in;
 *     the raw scatter view is left uncorrected so the imbalance stays visible.
 */
export function spectrum(iq, n, { window: winName = 'hann', iqCorrect = false } = {}) {
  const key = n + '|' + winName;
  if (!_ws || _ws.key !== key) {
    const wf = WINDOWS[winName] || WINDOWS.hann;
    const window = Float64Array.from({ length: n }, (_, i) => wf(i, n));
    _ws = { key, n, window, norm: window.reduce((a, b) => a + b, 0) ** 2, re: new Float64Array(n), im: new Float64Array(n), sums: new Float64Array(n) };
  }
  const { window, norm, re, im, sums } = _ws;
  const blocks = Math.floor(iq.length / 2 / n);
  sums.fill(0);

  // I/Q imbalance correction coefficients, estimated once over the burst.
  let mi = 0, mq = 0, k = 0, s = 1;
  if (iqCorrect) {
    const N = iq.length / 2;
    for (let j = 0; j < N; j++) { mi += iq[2 * j]; mq += iq[2 * j + 1]; }
    mi /= N; mq /= N;
    let eii = 0, eiq = 0, eqq = 0;
    for (let j = 0; j < N; j++) { const I = iq[2 * j] - mi, Q = iq[2 * j + 1] - mq; eii += I * I; eiq += I * Q; eqq += Q * Q; }
    k = eii > 0 ? eiq / eii : 0;                       // phase skew
    const eqc = eqq - 2 * k * eiq + k * k * eii;        // power of Q after orthogonalizing
    s = eqc > 0 ? Math.sqrt(eii / eqc) : 1;             // amplitude balance
  }

  for (let b = 0; b < blocks; b++) {
    if (iqCorrect) {
      for (let j = 0; j < n; j++) {
        const I = iq[2 * (b * n + j)] - mi, Q = iq[2 * (b * n + j) + 1] - mq;
        re[j] = I * window[j];
        im[j] = s * (Q - k * I) * window[j];
      }
    } else {
      let bi = 0, bq = 0;
      for (let j = 0; j < n; j++) { bi += iq[2 * (b * n + j)]; bq += iq[2 * (b * n + j) + 1]; }
      bi /= n; bq /= n;
      for (let j = 0; j < n; j++) {
        re[j] = (iq[2 * (b * n + j)] - bi) * window[j];
        im[j] = (iq[2 * (b * n + j) + 1] - bq) * window[j];
      }
    }
    fft(re, im);
    for (let j = 0; j < n; j++) sums[j] += re[j] ** 2 + im[j] ** 2;
  }
  return Array.from({ length: n }, (_, j) =>
    10 * Math.log10(Math.max(1e-14, blocks ? sums[(j + n / 2) % n] / norm / blocks : 0)));
}

// The protocol version this page was written and tested against: the number in
// the INFO reply (`S3SDR 6 burst 16380`). PROTOCOL.md records the upstream
// commit the baseline was taken from; fixtures/protocol_baseline.json is the
// conversation the tests replay.
export const PROTOCOL_BASELINE = 6;

// Rate code table from the firmware protocol doc.
export const RATE_CODES = [80000000, 40000000, 20000000, 10000000, 8000000, 4000000, 16000000, 32000000, 10666667, 6400000];

export class EspSdr {
  constructor() {
    this.port = null; this.reader = null; this.writer = null;
    this.queue = []; this.queued = 0; this.wake = null; this.failed = null;
    this.pumping = null;
    this._busy = Promise.resolve();   // see _exclusive()
    this._interrupted = false;        // see interrupt()
    this.caps = [];                   // capability words from CAPS, as the board sent them
    this.protocol = null;             // protocol version from INFO (compare with PROTOCOL_BASELINE)
    this.build = null;                // { revision, build_date, build_timestamp, profile } from VERSION?, or null
    // What has gone wrong on the link since Connect, for the console's health line.
    this.health = { timeouts: 0, damaged: 0, resyncs: 0, interrupts: 0, resets: 0, lastError: null, lastErrorAt: null };
    this.family = null; this.maxSamples = 16380;
    this.rxRates = [80000000];
    this.bwLimits = null;          // [min, max, step, default] MHz from LIMITS?, or null
    this.bwSetting = null;         // last filter setting sent: 'auto', 0 (widest) or MHz; null = untouched
    this.gainMin = 0; this.gainMax = 60; this.gainStep = 1;
    this.sampleBits = [8, 10];
    this.frequency = null; this.gainSetting = null;
    this.hasGpio = false; this.gpioPins = [];
    this.onLog = () => {};
    this.resetPulseMs = 120; this.bootWaitMs = 1500;   // reset(): EN low time, then time for the firmware to boot
  }

  // ---- low-level serial plumbing ----
  async _pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) {
          this.queue.push(value); this.queued += value.length;
          if (this.queued > 4 * 1024 * 1024) throw new Error('Receive queue overflow');
          if (this.wake) this.wake();
        }
      }
    } catch (e) { this.failed = e; }
    finally { this.failed ||= new Error('Serial disconnected'); if (this.wake) this.wake(); }
  }

  async _read(n, deadline = performance.now() + 5000, idleMs = Infinity) {
    let idle = performance.now() + idleMs;
    const out = new Uint8Array(n); let off = 0;
    while (off < n) {
      if (this._interrupted) throw Object.assign(new Error('Interrupted'), { code: 'INTERRUPTED' });
      if (this.queued) {
        const b = this.queue[0], k = Math.min(n - off, b.length);
        out.set(b.subarray(0, k), off); off += k; this.queued -= k;
        idle = performance.now() + idleMs;
        if (k === b.length) this.queue.shift(); else this.queue[0] = b.subarray(k);
        continue;
      }
      if (this.failed) throw this.failed;
      const ms = Math.min(deadline, idle) - performance.now();
      if (ms <= 0) throw Object.assign(new Error('Serial read timed out'), { code: 'TIMEOUT' });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => { this.wake = null; reject(Object.assign(new Error('Serial read timed out'), { code: 'TIMEOUT' })); }, ms);
        this.wake = () => { clearTimeout(t); this.wake = null; resolve(); };
      });
    }
    return out;
  }

  async _line(prefix = '', limit = 512) {
    let s = '', end = performance.now() + 5000;
    for (let j = 0; j < limit; j++) {
      const b = (await this._read(1, end))[0];
      if (b === 10) { s = s.trim(); if (prefix && !s.startsWith(prefix)) throw new Error(s || 'Empty response'); return s; }
      s += String.fromCharCode(b);
    }
    throw new Error('Response line too long');
  }

  async _cmd(s) { await this.writer.write(new TextEncoder().encode(s + '\n')); }

  // One conversation with the board at a time. The capture loop, the Beacon
  // button (GPIO) and the serial log's send box all run on the same port; if
  // two of them write before reading, each can read the other's reply.
  _exclusive(fn) {
    const run = this._busy.then(fn, fn);
    this._busy = run.catch(() => {});
    return run;
  }

  // Wait up to ms for any byte to arrive; true if something is waiting.
  async _waitData(ms) {
    if (this.queued) return true;
    if (this.failed) throw this.failed;
    await new Promise(resolve => {
      const t = setTimeout(() => { this.wake = null; resolve(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; resolve(); };
    });
    return this.queued > 0;
  }

  /**
   * The serial log's send box: send one text command, return its reply lines.
   * Waits up to 5 s for the first line, then collects any further lines that
   * follow within 150 ms (LIMITS?, CAPS and friends are one line; a few
   * diagnostics print more). Commands that answer with binary data are
   * refused, since the capture loop owns that framing.
   *
   * A command that changes something the page also sets (FREQ, GAIN,
   * BANDWIDTH, LPF) makes the page forget what it last sent, so the page's own
   * controls are re-applied on the next capture and the display stays honest.
   * GPIO updates the pin state the Beacon button reads.
   */
  send(cmd) {
    cmd = String(cmd).trim();
    if (!cmd) return Promise.resolve({ lines: [], reapplied: false });
    if (/^(CAP\d*|IQS|SPEC)\b/i.test(cmd)) {
      return Promise.reject(new Error(`${cmd.split(/\s/)[0].toUpperCase()} answers with binary data; the capture loop already does that`));
    }
    return this._exclusive(async () => {
      if (!this.writer) throw new Error('Connect the board first.');
      await this._cmd(cmd);
      const lines = [await this._line()];
      while (lines.length < 64 && await this._waitData(150)) lines.push(await this._line());
      const word = cmd.split(/\s/)[0].toUpperCase();
      let reapplied = false;
      if (word === 'FREQ') { this.frequency = null; reapplied = true; }
      else if (word === 'GAIN' && !cmd.includes('?')) { this.gainSetting = null; reapplied = true; }
      else if (word === 'BANDWIDTH' || word === 'LPF') { if (this.bwSetting != null) this.bwSetting = 'unknown'; reapplied = !!this.bwLimits; }
      else if (word === 'GPIO') {
        const m = /^GPIO\s+(\d+)\s+([Z01])$/i.exec(cmd);
        if (m && lines[0] === `OK GPIO ${m[1]} ${m[2].toUpperCase()}`) {
          const entry = this.gpioPins.find(p => p.pin === Number(m[1]));
          if (entry) entry.state = m[2].toUpperCase();
        }
      }
      return { lines, reapplied };
    });
  }

  // Resync after a port open (which may reset the board) by sending a unique
  // marker and discarding everything up to its echo.
  async _sync() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const marker = 'SYNC ' + Date.now(), deadline = performance.now() + 2000;
      await this._cmd('\n' + marker);
      let w = '';
      try {
        for (let j = 0; j < 70000; j++) {
          w += String.fromCharCode((await this._read(1, deadline))[0]);
          if (w.length > marker.length + 1) w = w.slice(-marker.length - 1);
          if (w === marker + '\n') return;
        }
      } catch (e) { if (this.failed) throw e; }
    }
    throw new Error('Could not sync with the board. Unplug the XIAO and plug it back in, make sure ESP-SDR firmware is installed, and close any other SDR page or serial monitor.');
  }

  // ---- interrupt / reset: the console's two ways out of a stuck link ----

  // Everything waiting on the port gives up: the exchange in flight and any
  // queued behind it reject with code INTERRUPTED the next time they read.
  _abortPending() {
    this._interrupted = true;
    if (this.wake) this.wake();
  }

  /**
   * Soft: abandon whatever the page was waiting for, drop the unread bytes
   * and resync with the firmware. The board keeps running and the port stays
   * open. The page's cached tuning is forgotten, so its controls are
   * re-applied on the next capture.
   */
  interrupt() {
    if (!this.port && !this.writer) return Promise.reject(new Error('Connect the board first.'));
    this._abortPending();
    this.health.interrupts++;
    return this._exclusive(async () => {
      this._interrupted = false;
      this.queue = []; this.queued = 0;
      await this._sync();
      this.frequency = null; this.gainSetting = null;
      if (this.bwSetting != null) this.bwSetting = 'unknown';
    });
  }

  /**
   * Hard: reboot the chip by pulsing its reset line through the serial
   * control signals (RTS drives EN on ESP32 boards, the same pulse flashing
   * tools end with), then sync and negotiate again as after a fresh connect.
   * On boards whose USB port is the chip itself the port can disappear with
   * the reboot; the pump then reports the disconnect and this rejects.
   */
  reset() {
    if (!this.port) return Promise.reject(new Error('Connect the board first.'));
    if (typeof this.port.setSignals !== 'function') return Promise.reject(new Error('This browser cannot drive the serial control lines.'));
    this._abortPending();
    this.health.resets++;
    return this._exclusive(async () => {
      this._interrupted = false;
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await new Promise(r => setTimeout(r, this.resetPulseMs));
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
      await new Promise(r => setTimeout(r, this.bootWaitMs));
      if (this.failed) throw this.failed;
      this.queue = []; this.queued = 0;
      this.frequency = null; this.gainSetting = null; this.bwSetting = null;
      await this._sync();
      return this._negotiate();
    });
  }

  // ---- connect / negotiate ----
  async connect() {
    if (!navigator.serial) throw new Error('This browser has no Web Serial. Use Chrome or Edge on a laptop or desktop.');
    if (!isSecureContext) throw new Error('Serve this page over HTTPS or localhost.');
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 2000000, bufferSize: 131072, flowControl: 'none' });
    this.port = port;
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    this.queue = []; this.queued = 0; this.failed = null;
    this.pumping = this._pump();
    await this._sync();
    return this._negotiate();
  }

  async _negotiate() {
    await this._cmd('INFO');
    const info = await this._line();
    const m = /^(ESP32|C2|C3|C5|C6|C61|H2|S2|S3|S31)SDR (\d+) burst (\d+)$/.exec(info);
    if (/^XWSRC\b/.test(info)) throw new Error('This board is running the signal source firmware: it transmits test packets and cannot receive. Control it, or put the receiver firmware back, from the Firmware page (link at the top).');
    if (/^XWTONE\b/.test(info)) throw new Error('This board is running the test tone firmware: it transmits a carrier on command and cannot receive. Control it, or put the receiver firmware back, from the Firmware page (link at the top).');
    if (/^XWSNF\b/.test(info)) throw new Error('This board is running the sniffer firmware: it reports frames from the chip\'s own radio and does not capture samples. Use it, or put the receiver firmware back, from the Firmware page (link at the top).');
    if (!m) throw new Error('This board is not running ESP-SDR burst firmware (got: "' + info + '"). The About page (link at the top) has the setup steps.');
    this.family = m[1];
    this.protocol = Number(m[2]);
    this.maxSamples = Number(m[3]);
    this.identity = info;
    this.onLog('← ' + info);

    await this._cmd('CAPS');
    const caps = (await this._line()).split(' ');
    this.caps = caps.filter((c, i) => c && !(i === 0 && c === 'CAPS'));   // the reply line starts with the word CAPS
    this.hasGain = caps.includes('GAIN');
    this.hasHwAgc = caps.includes('HWAGC');
    this.hasGpio = caps.includes('GPIO');
    this.hasLpfAuto = caps.includes('LPFANA');   // C3: `LPF AUTO` restores the calibrated filter

    // Gain range: prefer LIMITS?, fall back to GAIN?
    if (caps.includes('RXLIMITS')) {
      await this._cmd('LIMITS?');
      const lim = JSON.parse((await this._line('LIMITS ')).slice(7));
      if (Array.isArray(lim.gain)) [this.gainMin, this.gainMax, this.gainStep] = lim.gain;
      if (Array.isArray(lim.rates) && lim.rates.length) this.rxRates = lim.rates.filter(r => RATE_CODES.includes(r));
      if (Array.isArray(lim.bits) && lim.bits.length) this.sampleBits = lim.bits;
      if (Array.isArray(lim.bandwidth) && lim.bandwidth.length >= 2) this.bwLimits = lim.bandwidth;
    } else {
      // Older builds without LIMITS?: the RX40 / RX16 flags say which slower rates exist.
      this.rxRates = [80000000, ...(caps.includes('RX40') ? [40000000] : []), ...(caps.includes('RX16') ? [16000000] : [])];
      if (this.hasGain) {
        await this._cmd('GAIN?');
        const g = (await this._line('GAIN ')).split(' ');
        this.gainMin = Number(g[3]); this.gainMax = Number(g[4]);
      }
    }
    // Fallback when the board lists nothing: every chip has 80 MS/s.
    if (!this.rxRates.length) this.rxRates = [80000000];

    if (this.hasGpio) {
      await this._cmd('GPIO?');
      const line = await this._line('', 512);
      const pins = line.slice(4).trim();
      this.gpioPins = pins ? pins.split(' ').map(e => { const [p, s] = e.split(':'); return { pin: Number(p), state: s }; }) : [];
    }
    // Which build is this? Informational: a board that cannot say still works.
    this.build = null;
    if (caps.includes('VERSION')) {
      await this._cmd('VERSION?');
      const line = await this._line();
      try {
        const v = JSON.parse(line.replace(/^VERSION\s+/, ''));
        if (v && typeof v === 'object') {
          const text = k => typeof v[k] === 'string' ? v[k].slice(0, 80) : null;
          this.build = { revision: text('revision'), build_date: text('build_date'), build_timestamp: text('build_timestamp'), profile: text('profile') };
        }
      } catch { /* an unreadable VERSION reply is not a reason to refuse the board */ }
    }
    this.deviceName = this.family === 'ESP32' ? 'ESP32' : 'ESP32-' + this.family;
    // The espsdr-web build of the receiver lists XW_META in CAPS: it can report, with each capture, when it
    // finished and which gain indices it was taken at. Stock ESP-SDR does not list it and is never asked.
    this.xwMeta = false; this.clock = null;
    if (caps.includes('XW_META')) {
      try {
        await this._cmd('XW_META ON');
        this.xwMeta = (await this._line()) === 'OK';
        if (this.xwMeta) {
          // the board's clock against this computer's, good to about the USB round trip (a few ms)
          const t0 = performance.now(); await this._cmd('XW_TIME?');
          const m = /^XW_TIME (\d+)$/.exec(await this._line()), t1 = performance.now();
          if (m) this.clock = { boardUs: Number(m[1]), hostMs: Date.now() - (t1 - t0) / 2, roundTripMs: +(t1 - t0).toFixed(2) };
          this.onLog('← capture details on (XW_META): gain used and board time come with each capture');
        }
      } catch { /* capture details are optional: the board still works without them */ }
    }
    return { identity: info, capture_details: this.xwMeta, protocol: this.protocol, build: this.build, family: this.family, device: this.deviceName, rates: this.rxRates, bandwidth: this.bwLimits, gpio: this.gpioPins };
  }

  async disconnect() {
    try {
      if (this.writer && !this.failed) { try { await this._cmd('RELEASE'); } catch {} }
    } finally {
      if (this.reader) { try { await this.reader.cancel(); } catch {} ; try { await this.pumping; } catch {} ; try { this.reader.releaseLock(); } catch {} ; this.reader = null; }
      if (this.writer) { try { this.writer.releaseLock(); } catch {} ; this.writer = null; }
      if (this.port) { try { await this.port.close(); } catch {} ; this.port = null; }
      this.frequency = null; this.gainSetting = null; this.bwSetting = null;
    }
  }

  // ---- radio controls ----
  async tune(freqMHz) {
    if (!Number.isInteger(freqMHz)) throw new Error('Frequency must be a whole number of MHz.');
    if (this.frequency === freqMHz) return;
    this.frequency = null;
    await this._cmd('FREQ ' + freqMHz);
    await this._line('OK');
    this.frequency = freqMHz;
  }

  async setGain(mode = 'HARDWARE', index = 40) {
    if (!this.hasGain) return { mode: 'none', index: null };
    const setting = mode === 'MANUAL' ? 'MANUAL ' + index : 'HARDWARE';
    if (setting !== this.gainSetting) {
      await this._cmd('GAIN ' + setting);
      await this._line('OK');
      this.gainSetting = setting;
    }
    return { mode, index: mode === 'MANUAL' ? index : null };
  }

  // Analog receive filter. 'auto' leaves the chip's calibrated filter alone
  // (what the firmware does after boot); a number is approximate MHz, 0 =
  // widest. Takes effect from the next capture.
  // bwSetting 'unknown' = someone typed BANDWIDTH/LPF in the send box:
  // whatever the page asks for next is sent.
  async setBandwidth(mhz = 'auto') {
    if (!this.bwLimits) return null;
    if (mhz === 'auto') {
      if (this.bwSetting != null && this.bwSetting !== 'auto') {
        await this._cmd(this.hasLpfAuto ? 'LPF AUTO' : 'BANDWIDTH 0');
        await this._line('OK');
      }
      this.bwSetting = 'auto';
      return 'auto';
    }
    const [lo, hi] = this.bwLimits;
    mhz = Math.round(mhz);
    if (mhz && (mhz < lo || mhz > hi)) throw new Error(`Bandwidth must be 0 (open) or ${lo}–${hi} MHz.`);
    if (mhz !== this.bwSetting) {
      await this._cmd('BANDWIDTH ' + mhz);
      await this._line('OK');
      this.bwSetting = mhz;
    }
    return mhz;
  }

  setGpio(pin, state) { return this._exclusive(() => this._setGpio(pin, state)); }

  async _setGpio(pin, state) {
    if (!this.hasGpio) throw new Error('This firmware has no spare GPIO.');
    await this._cmd(`GPIO ${pin} ${state}`);
    const r = await this._line();
    if (r !== `OK GPIO ${pin} ${state}`) throw new Error(r.startsWith('ERR') ? r : 'Unexpected GPIO reply');
    const entry = this.gpioPins.find(p => p.pin === pin);
    if (entry) entry.state = state;
  }

  // ---- one raw capture -> {iq, spectrum, peak} ----
  // bits: 8 or 10 ; fft: power of two <= samples ; rate in Hz
  capture(opts) { return this._exclusive(() => this._capture(opts)); }

  async _capture({ frequency, rate = 80000000, bits = 8, fft: nfft = 2048, gainMode = 'HARDWARE', gain = 40, bandwidth = null, window: win = 'hann', iqCorrect = false } = {}) {
    if (!this.port) throw new Error('Connect the board first.');
    const divider = RATE_CODES.indexOf(rate);
    if (divider < 0) throw new Error('Unsupported sample rate.');
    const start = performance.now();
    if (frequency != null) await this.tune(frequency);
    const g = await this.setGain(gainMode, gain);
    const bw = bandwidth == null ? this.bwSetting : await this.setBandwidth(bandwidth);

    const n = Math.max(nfft, Math.min(this.maxSamples, 16380));
    let bytes, captureUs, retries = 0, details = null;
    // Where the time of one capture goes (ms), for the self-test: applying the controls, waiting
    // for the board to capture and answer, reading the samples off the link, and the page's own DSP.
    const timing = { setupMs: performance.now() - start, waitMs: 0, readMs: 0, dspMs: 0 };
    for (let attempt = 0; ; attempt++) {
      const sent = performance.now();
      await this._cmd(`CAP${bits * 2} ${n} ${divider}`);
      try {
        const header = await this._line();
        const answered = performance.now();
        if (header.startsWith('ERR')) throw new Error(header);
        const h = /^DATA (\d+) ([0-9a-fA-F]{1,8}) (\d+)(?: XW1 (\d+) (\d+) (\d+) (\d+) (\d+))?$/.exec(header);
        if (!h || Number(h[1]) !== n) throw Object.assign(new Error('Bad capture header'), { code: 'DAMAGED' });
        const need = Math.ceil(n * bits * 2 / 8);
        bytes = await this._read(need, performance.now() + 5000, 500);
        if (crc32(bytes) !== parseInt(h[2], 16)) throw Object.assign(new Error('Capture CRC mismatch'), { code: 'DAMAGED' });
        captureUs = Number(h[3]); retries = attempt;
        details = h[4] ? { boardUs: Number(h[4]), gainUsed: { first: Number(h[5]), min: Number(h[6]), max: Number(h[7]), changes: Number(h[8]) } } : null;
        timing.waitMs = answered - sent; timing.readMs = performance.now() - answered;
        break;
      } catch (e) {
        if (this.failed || !['TIMEOUT', 'DAMAGED'].includes(e.code)) throw e;
        this.health[e.code === 'TIMEOUT' ? 'timeouts' : 'damaged']++;
        this.health.lastError = e.message; this.health.lastErrorAt = Date.now();
        try { await this._sync(); } catch (se) { throw new Error(`${e.message}; resync failed: ${se.message}`); }
        this.health.resyncs++;
        if (attempt >= 5) throw new Error(`Capture failed after 6 tries: ${e.message}`);
      }
    }

    // Unpack to Float32 interleaved I/Q in -1..1. Q is negated to match the
    // ESPARGOS convention (spectrum orientation).
    const dspStart = performance.now();
    const iq = new Float32Array(n * 2);
    if (bits === 8) {
      for (let j = 0; j < n; j++) {
        let i = bytes[j * 2], q = bytes[j * 2 + 1];
        if (i >= 128) i -= 256; if (q >= 128) q -= 256;
        iq[2 * j] = (i * 4) / 512; iq[2 * j + 1] = -(q * 4) / 512;
      }
    } else { // 10-bit packed, 20 bits per pair, LSB first
      let acc = 0, nbits = 0, k = 0;
      for (let j = 0; j < n; j++) {
        while (nbits < 20) { acc |= bytes[k++] << nbits; nbits += 8; }
        const w = acc & 0xfffff; acc >>>= 20; nbits -= 20;
        let i = w & 1023, q = w >>> 10;
        if (i >= 512) i -= 1024; if (q >= 512) q -= 1024;
        iq[2 * j] = i / 512; iq[2 * j + 1] = -q / 512;
      }
    }

    // An INFO (from the serial log or the self-test) or a board reset turns capture details off: turn them back on.
    if (this.xwMeta && !details) { try { await this._cmd('XW_META ON'); if ((await this._line()) !== 'OK') this.xwMeta = false; } catch { /* the next capture will say */ } }

    const ps = spectrum(iq, nfft, { window: win, iqCorrect });
    let peak = 0;
    for (let j = 1; j < ps.length; j++) if (ps[j] > ps[peak]) peak = j;
    timing.dspMs = performance.now() - dspStart;
    return {
      timing,
      iq, spectrum: ps, fft: nfft, rate, bits,
      frequency: this.frequency, gain: g, bandwidth: bw,
      peakHz: this.frequency * 1e6 + (peak - nfft / 2) * rate / nfft,
      peakDb: ps[peak],
      captureUs, samples: n, retries,
      // espsdr-web receiver build only: gain indices the capture was taken at, and the board's clock when it finished
      gainUsed: details?.gainUsed ?? null, boardUs: details?.boardUs ?? null,
      elapsedMs: performance.now() - start,
    };
  }
}
