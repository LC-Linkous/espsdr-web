'use strict';

/*
 * sim.js — a fake EspSdr that produces believable I/Q with no hardware.
 * Drop-in for the real client: same connect()/capture()/tune() shape. Used by
 * "Try without hardware" so the page works on any laptop.
 *
 * It behaves like a XIAO ESP32-S3 burst receiver and models, roughly: Wi-Fi
 * 1/6/11 and BLE advertising as bursts of packets; the three S3 sample rates;
 * the analog filter; hardware AGC vs manual gain (with clipping); and 8/10-bit
 * quantisation. Spectrum views only — it never pretends to produce decodable
 * packets; decoders are tested against SigMF fixtures instead.
 */

import { spectrum } from './espsdr.js';

function gaussian() { // Box–Muller
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export class SimSdr {
  /**
   * @param {{paced?:boolean}} [opts] paced (default true): sleep each burst by
   *   the real serial-transfer time for its byte count (~164 ms at 8-bit over
   *   2 Mbaud), so the page's bursts/s and % on air match what hardware does
   *   — the point of the audit. Tests pass paced:false to run flat out.
   */
  constructor({ paced = true } = {}) {
    this.paced = paced;
    this.family = 'S3'; this.deviceName = 'ESP32-S3 (simulated)';
    this.rxRates = [80000000, 40000000, 16000000]; this.maxSamples = 16380;
    this.bwLimits = [14, 62, 1, 0]; this.bwSetting = 'auto';   // what the chip reports in LIMITS?
    this.gainMin = 0; this.gainMax = 60; this.gainStep = 1; this.sampleBits = [8, 10];
    this.hasGain = true; this.hasHwAgc = true; this.hasGpio = false; this.gpioPins = [];
    this.frequency = 2442;
    this.onLog = () => {};
  }

  async connect() {
    this.onLog('← S3SDR 6 burst 16380 (simulated)');
    return { identity: 'S3SDR 6 burst 16380', family: 'S3', device: this.deviceName, rates: this.rxRates, bandwidth: this.bwLimits, gpio: this.gpioPins, simulated: true };
  }
  async disconnect() {}
  async tune(f) { this.frequency = f; }
  async setGain(mode = 'HARDWARE', index = 40) { return { mode, index: mode === 'MANUAL' ? index : null }; }
  async setBandwidth(mhz = 'auto') { this.bwSetting = mhz; return mhz; }
  async capture({ frequency, rate = 80000000, bits = 8, fft: nfft = 2048, gain = 40, gainMode = 'HARDWARE', bandwidth = null } = {}) {
    if (frequency != null) this.frequency = frequency;
    if (bandwidth != null) this.bwSetting = bandwidth;
    // The analog filter: 'auto'/0 behave as the widest setting (~62 MHz).
    const bwMHz = typeof this.bwSetting === 'number' && this.bwSetting > 0 ? this.bwSetting : 62;
    const filt = dfMHz => 1 / Math.sqrt(1 + (dfMHz / (bwMHz / 2)) ** 8);   // 4th-order Butterworth-ish
    const f0 = this.frequency, n = Math.max(nfft, this.maxSamples);   // 16 380, like the real burst
    const iq = new Float32Array(n * 2);
    const span = rate / 1e6; // MHz across the capture
    const perUs = rate / 1e6; // samples per microsecond

    // Noise floor: front-end noise that goes through the analog filter
    // (cascaded one-pole low-pass, so narrowing the filter visibly shapes the
    // floor), plus a little white ADC noise that does not.
    // Scaled so the in-band density stays put: total power ∝ passband / span.
    const pole = Math.exp(-2 * Math.PI * (bwMHz / 2) / span);
    let a1i = 0, a1q = 0, a2i = 0, a2q = 0, pw = 0;
    for (let j = 0; j < n; j++) {
      a1i = pole * a1i + (1 - pole) * gaussian(); a1q = pole * a1q + (1 - pole) * gaussian();
      a2i = pole * a2i + (1 - pole) * a1i;        a2q = pole * a2q + (1 - pole) * a1q;
      iq[2 * j] = a2i; iq[2 * j + 1] = a2q; pw += a2i * a2i + a2q * a2q;
    }
    const k = 0.012 * Math.SQRT2 * Math.sqrt(Math.min(1, bwMHz / span)) / Math.sqrt(pw / n || 1);
    for (let j = 0; j < 2 * n; j++) iq[j] = iq[j] * k + gaussian() * 0.003;

    // Packets: every transmitter is on in bursts, not continuously, so the
    // time-domain view has something to show. gate() returns 0..1 per sample
    // with short ramps; on/off lengths are in microseconds.
    const gate = (onUs, offUs, pStartOn = 0.5) => {
      const g = new Float32Array(n), ramp = Math.max(1, Math.round(0.4 * perUs));
      let j = 0, on = Math.random() < pStartOn;
      while (j < n) {
        const len = Math.max(1, Math.round((on ? onUs() : offUs()) * perUs));
        if (on) for (let t = 0; t < len && j + t < n; t++) g[j + t] = Math.min(1, (t + 1) / ramp, (len - t) / ramp);
        j += len; on = !on;
      }
      return g;
    };
    const uniform = (a, b) => () => a + Math.random() * (b - a);
    const expo = mean => () => -mean * Math.log(1 - Math.random());

    // Add a cluster of tones (a crude occupied bandwidth) at an MHz offset,
    // gated by g. Phasor recurrence instead of cos/sin per sample.
    const addSignal = (dfMHz, amp, widthMHz, g, shaped) => {
      if (Math.abs(dfMHz) > span / 2) return;
      amp *= filt(dfMHz);
      const wBins = Math.round(widthMHz / span * 20);   // 0 = a single carrier
      for (let c = -wBins; c <= wBins; c++) {
        const w = 2 * Math.PI * (dfMHz + c * span / 40) / span;   // radians per sample
        const a = amp * (shaped ? (1 - Math.abs(c) / (wBins + 1)) : 1) * (0.6 + 0.4 * Math.random());
        const cr = Math.cos(w), ci = Math.sin(w);
        let ph = Math.random() * 2 * Math.PI, re = Math.cos(ph), im = Math.sin(ph);
        for (let j = 0; j < n; j++) {
          const v = a * g[j];
          if (v) { iq[2 * j] += v * re; iq[2 * j + 1] += v * im; }
          const r2 = re * cr - im * ci; im = re * ci + im * cr; re = r2;
        }
      }
    };

    // Wi-Fi channels 1/6/11 at 2412/2437/2462 as ~16 MHz humps, packets of
    // 20–150 µs. Different loads so the occupancy panel has a story: 6 is the
    // busy one, 1 moderate, 11 mostly idle.
    for (const [ch, gapUs, pOn] of [[2412, 400, 0.3], [2437, 70, 0.5], [2462, 2500, 0.05]]) addSignal(ch - f0, 0.05, 16, gate(uniform(20, 150), expo(gapUs), pOn), true);
    // BLE advertising on 37/38/39: now and then one packet of 80–376 µs
    for (const ble of [2402, 2426, 2480]) if (Math.random() < 0.5) addSignal(ble - f0, 0.03, 1, gate(uniform(80, 376), uniform(50, 400), 0.3), false);

    // Gain. Hardware AGC: scale the burst so its peak sits just under full
    // scale (it hides absolute level changes). Manual: a fixed scale from the
    // gain index, 1 dB per step around 40, and anything past full scale clips.
    let peak = 0; for (let j = 0; j < iq.length; j++) peak = Math.max(peak, Math.abs(iq[j]));
    const scale = gainMode === 'MANUAL' ? 10 ** ((gain - 40) / 20) : (peak > 0.9 ? 0.9 / peak : 1);
    for (let j = 0; j < iq.length; j++) iq[j] = Math.max(-1, Math.min(1, iq[j] * scale));

    // Quantize to the requested bit depth so the scatter shows real lattice
    // (8-bit tops out at 127/128, like the real CAP16 unpacking)
    const levels = bits === 8 ? 128 : 512;
    for (let j = 0; j < iq.length; j++) iq[j] = Math.max(-levels, Math.min(levels - 1, Math.round(iq[j] * levels))) / levels;

    const ps = spectrum(iq, nfft);
    let pk = 0; for (let j = 1; j < ps.length; j++) if (ps[j] > ps[pk]) pk = j;
    // Pace like the real link: one burst is n·bits·2/8 bytes over 2 Mbaud
    // 8N1 (≈200 kB/s). This depends only on the byte count, not the sample
    // rate — which is exactly why a lower rate buys a longer window, not more
    // throughput. Flat-out when unpaced (tests).
    const xferMs = this.paced ? (n * bits * 2 / 8) / 200 + 2 : 2;
    await new Promise(r => setTimeout(r, xferMs));
    return {
      iq, spectrum: ps, fft: nfft, rate, bits, frequency: f0,
      gain: { mode: gainMode, index: gainMode === 'MANUAL' ? gain : null }, bandwidth: this.bwSetting,
      peakHz: f0 * 1e6 + (pk - nfft / 2) * rate / nfft, peakDb: ps[pk],
      captureUs: Math.round(n / rate * 1e6), samples: n, retries: 0,
      elapsedMs: xferMs, simulated: true,
    };
  }
}
