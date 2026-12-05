'use strict';

/*
 * player.js — replay a SigMF recording as if it were a connected board.
 * Same connect()/capture()/disconnect() shape as EspSdr and SimSdr, so the
 * views, the stats and the decoder all run unchanged. Loops when it reaches
 * the end. Tuning and gain requests are ignored (the recording decides);
 * the FFT size still comes from the controls.
 */

import { spectrum } from './espsdr.js';
import { parseRecording } from '../record/sigmf.js';

export class SigmfPlayer {
  /** @param {{name:string, bytes:Uint8Array}[]} files  one .sigmf, or -meta + -data */
  constructor(files, label) {
    this.files = files; this.label = label || files[0].name;
    this.i = 0; this.onLog = () => {};
  }

  async connect() {
    const { meta, bursts } = parseRecording(this.files);
    if (!bursts.length) throw new Error('no bursts in this recording');
    this.bursts = bursts;
    const rate = meta.global['core:sample_rate'];
    this.onLog(`← ${this.label}: ${bursts.length} bursts at ${rate / 1e6} MS/s (${meta.global['core:datatype']})`);
    return {
      identity: `SigMF ${this.label}`, family: 'replay', device: `Replaying ${this.label}`,
      rates: [rate], bandwidth: null, gpio: [], simulated: true, replay: true,
    };
  }
  async disconnect() {}
  async tune() {}

  async capture({ fft: nfft = 2048, window: win = 'hann', iqCorrect = false } = {}) {
    const b = this.bursts[this.i];
    this.i = (this.i + 1) % this.bursts.length;
    if (this.i === 0 && this.bursts.length > 1) this.onLog('[replay] looping');
    const ps = spectrum(b.iq, nfft, { window: win, iqCorrect });
    let pk = 0; for (let j = 1; j < ps.length; j++) if (ps[j] > ps[pk]) pk = j;
    await new Promise(r => setTimeout(r, 45));   // ~20 bursts/s, like a live board
    return {
      iq: b.iq.slice(),                          // a copy: the decoder may take the buffer
      spectrum: ps, fft: nfft, rate: b.rate, bits: 8,
      frequency: b.centerHz / 1e6,
      gain: { mode: b.gainMode || 'replay', index: null }, bandwidth: null,
      peakHz: b.centerHz + (pk - nfft / 2) * b.rate / nfft, peakDb: ps[pk],
      captureUs: b.captureUs, samples: b.iq.length / 2, retries: 0,
      elapsedMs: 45, simulated: true, replay: true,
    };
  }
}
