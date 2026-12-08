// SPDX-License-Identifier: GPL-3.0-only
/**
 * Hardware self-test: a fixed sequence run against the connected board, with
 * everything it saw written to one JSON file. It answers questions that only
 * real hardware can: how fast captures really arrive and where the time
 * goes, what the board hears across the 5 GHz channels (or that a 2.4 GHz
 * board gets through the sweep without hanging), and whether Interrupt and
 * Reset work on this board's USB port.
 *
 * runSelfTest() is plain data collection and runs under Node with a fake
 * radio; initSelfTest() is the Diagnostics-tab UI around it.
 *
 * It retunes the radio and can reboot the board. The page's own capture loop
 * is paused by the caller while it runs.
 */
import { $ } from '../plot/dom.js';
import { decodeFrame } from '../decode/pipeline.js';
import { WIFI5_CHANNELS } from '../decode/ieee80211g.js';
import { SigmfRecorder, tar } from '../record/sigmf.js';
import { receives, supports5GHz, rangeText } from '../device/ranges.js';
import { preferredRate, hopPlan, hopOffset } from './packets.js';
import { sourceOf, sequenceStats } from '../decode/xwsource.js';

export const SELFTEST_FORMAT = 7;      // 6: signal source packets counted by sequence number. 7: gain used per step, on the espsdr-web receiver build      // 5: decoder check separates packets cut off by the capture from checksum failures      // 4: decoder check (BLE, 802.11b, 802.15.4); recordings come as one bundle      // 2: the sweep decodes as it goes and ranks channels by activity, not by peak. 3: decodable sweep rate on every chip; fixed OFDM decoder
const IDENTITY_COMMANDS = ['INFO', 'CAPS', 'VERSION?', 'LIMITS?', 'GAIN?'];
const REFERENCE_24 = [{ ch: 1, mhz: 2412 }, { ch: 6, mhz: 2437 }, { ch: 11, mhz: 2462 }];
// The decoder check: how long each checksum-protected decoder listens per channel. The channels and the
// tuning offset are the page's own (hopPlan, hopOffset), so this tests what the Decode presets really do.
const DECODER_CHECKS = [
  { id: 'ble-adv', name: 'BLE advertising', file: 'ble', secondsPerChannel: 3.5, hint: 'Nothing with a good checksum: with a phone or watch nearby there should be some within seconds.',
  },
  { id: 'wifi-dsss', name: 'Wi‑Fi 802.11b', file: 'wifi-b', secondsPerChannel: 3.5, hint: 'Nothing with a good checksum: this needs a 2.4 GHz access point that still sends 1 or 2 Mbit/s beacons; many newer ones do not.',
  },
  { id: 'ieee802154', name: '802.15.4 (Zigbee / Thread)', file: '802154', secondsPerChannel: 0.7, hint: 'Nothing with a good checksum: this needs a Zigbee or Thread device that is talking; without one this result means nothing.',
  },
];
const SWEEP_RATE = 20e6;                 // one 20 MHz channel per capture, as the OFDM decoder wants it

const now = () => performance.now();
const round = (v, d = 1) => v == null || !Number.isFinite(v) ? null : +v.toFixed(d);
const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const message = e => String(e?.message || e);

/** Noise floor (median bin), peak and how much of the span is busy, from one capture's spectrum in dB. */
export function spectrumStats(bins) {
  const floor = median(Array.from(bins));
  let peak = -Infinity, busy = 0;
  for (const v of bins) { if (v > peak) peak = v; if (v > floor + 10) busy++; }
  return { floorDb: round(floor), peakDb: round(peak), overFloorDb: round(peak - floor), busyPct: round(100 * busy / bins.length) };
}

/**
 * @param o.radio      the connected device driver
 * @param o.session    { simulated, replay }
 * @param o.settings   () => the page's current capture settings
 * @param o.pageRate   async seconds => { captures, seconds }: let the page's own loop run and count (optional)
 * @param o.options    { label, apChannel, apWidth, reset: bool, only: 'decoders' | null, secondsPerRate, sweepCaptures, decodeSeconds, decoderScale, keepCaptures }
 * @param o.progress   (text) => void
 * @param o.cancelled  () => bool
 * @returns { report, recording: {name, bytes} | null }   one .tar holding a .sigmf archive per recording made
 */
export async function runSelfTest({ radio, session = {}, settings, pageRate = null, options = {}, progress = () => {}, cancelled = () => false, version = 'dev' }) {
  const opt = { label: '', apChannel: null, apWidth: null, reset: true, secondsPerRate: 3, sweepCaptures: 8, decodeSeconds: null, decoderScale: 1, only: null, keepCaptures: 50, ...options };
  const full = opt.only !== 'decoders';                    // "decoder check only" skips the timing, sweep, interrupt and reset steps
  const who = (opt.label || radio.family || 'board').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const recordings = [];
  const family = radio.family ?? null, base = settings(), live = typeof radio.send === 'function';
  const has5 = supports5GHz(family);
  const report = {
    tool: 'espsdr-web', kind: 'self-test', format: SELFTEST_FORMAT, version,
    generated: new Date().toISOString(), label: opt.label || null, scope: opt.only === 'decoders' ? 'decoder check only' : 'full',
    page: typeof location !== 'undefined' ? location.href : null,
    browser: typeof navigator !== 'undefined' ? { userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency ?? null } : null,
    board: { device: radio.deviceName ?? null, family, protocol: radio.protocol ?? null, build: radio.build ?? null, captureDetails: !!radio.xwMeta, clock: radio.clock ?? null, caps: radio.caps ? [...radio.caps] : null,
      rates: radio.rxRates ?? null, simulated: !!session.simulated, supports5GHz: has5, measuredRange: rangeText(family) || null },
    expected: { apChannel: opt.apChannel, apWidthMHz: opt.apWidth, decoderScale: opt.decoderScale },
    settings: base,
    steps: {}, summary: [], cancelled: false,
  };
  const steps = report.steps, say = s => { report.summary.push(s); progress(s); };
  const stop = () => { if (cancelled()) { report.cancelled = true; return true; } return false; };
  // On the espsdr-web receiver build every capture says which gain indices it was taken at; each step that
  // sets gainLog to a list gets them summarised beside its levels, so level and gain are logged together.
  let gainLog = null;
  const capture = async over => { const cap = await radio.capture({ ...base, ...over }); if (cap.gainUsed && gainLog) gainLog.push(cap.gainUsed); return cap; };
  const gainSummary = () => {
    const g = gainLog; gainLog = null;
    if (!g || !g.length) return undefined;
    return { captures: g.length, min: Math.min(...g.map(x => x.min)), max: Math.max(...g.map(x => x.max)), medianFirst: median(g.map(x => x.first)), changedWithin: g.filter(x => x.changes > 0).length };
  };

  // ---- 1. who is answering ----
  progress('Asking the board who it is…');
  steps.identity = [];
  for (const cmd of IDENTITY_COMMANDS) {
    if (!live) { steps.identity.push({ cmd, skipped: 'simulator: commands are not sent' }); continue; }
    const t0 = now();
    try { const { lines } = await radio.send(cmd); steps.identity.push({ cmd, ms: round(now() - t0), lines }); }
    catch (e) { steps.identity.push({ cmd, ms: round(now() - t0), error: message(e) }); }
  }

  // ---- 2. capture rate: every sample rate, both sample depths, nothing drawn ----
  if (full) steps.rates = [];
  const rates = (radio.rxRates?.length ? radio.rxRates : [base.rate]).slice().sort((a, b) => a - b);
  for (const bits of full ? [8, 10] : []) for (const rate of rates) {
    if (stop()) break;
    progress(`Capture rate: ${rate / 1e6} MS/s, ${bits}-bit…`);
    const row = { rate, bits, captures: 0, errors: 0, retries: 0 }, t = { setupMs: [], waitMs: [], readMs: [], dspMs: [], totalMs: [], captureUs: [] };
    const t0 = now(); gainLog = [];
    while (now() - t0 < opt.secondsPerRate * 1000 && row.errors < 3) {
      const c0 = now();
      try {
        const cap = await capture({ rate, bits });
        row.captures++; row.retries += cap.retries || 0;
        t.totalMs.push(now() - c0); if (cap.captureUs != null) t.captureUs.push(cap.captureUs);
        for (const k of ['setupMs', 'waitMs', 'readMs', 'dspMs']) if (cap.timing?.[k] != null) t[k].push(cap.timing[k]);
      } catch (e) { row.errors++; row.lastError = message(e); if (radio.failed) break; }
    }
    row.gainUsed = gainSummary();
    row.seconds = round((now() - t0) / 1000, 2); row.perSecond = round(row.captures / ((now() - t0) / 1000));
    row.medianMs = Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'captureUs').map(([k, v]) => [k.replace('Ms', ''), round(median(v), 2)]));
    row.medianCaptureUs = median(t.captureUs);
    row.bytesPerCapture = Math.ceil(16380 * bits * 2 / 8);
    steps.rates.push(row);
    if (radio.failed) break;
  }
  if (full) {
    const ok = steps.rates.filter(r => r.captures), at = r => `${r.perSecond}/s at ${r.rate / 1e6} MS/s ${r.bits}-bit`;
    if (ok.length) { const best = ok.reduce((a, b) => b.perSecond > a.perSecond ? b : a), worst = ok.reduce((a, b) => b.perSecond < a.perSecond ? b : a); say(`Capture rate with nothing drawn: ${at(worst)} to ${at(best)}.`); }
    else say('Capture rate: no capture succeeded.');
  }

  // ---- 3. the same through the page's own loop (drawing, recording hooks, decoder as set) ----
  if (full && pageRate && !stop() && !radio.failed) {
    progress('Capture rate through the page\'s own loop (5 s)…');
    try {
      const r = await pageRate(5);
      steps.pageLoop = { ...r, perSecond: round(r.captures / r.seconds), rate: base.rate, bits: base.bits };
      const bare = steps.rates.find(x => x.rate === base.rate && x.bits === base.bits);
      say(`Through the page's loop: ${steps.pageLoop.perSecond}/s at ${base.rate / 1e6} MS/s ${base.bits}-bit` + (bare?.perSecond ? ` (${bare.perSecond}/s with nothing drawn).` : '.'));
    } catch (e) { steps.pageLoop = { error: message(e) }; }
  }

  // ---- 4. sweep: three 2.4 GHz channels for reference, then every 5 GHz channel ----
  // The firmware accepts any frequency on any chip, so a board that cannot
  // receive at 5 GHz still returns captures. Passing here means: every
  // capture came back, on time, and the levels were recorded for comparison.
  if (full) steps.sweep = { rate: SWEEP_RATE, bits: 8, capturesPerChannel: opt.sweepCaptures, channels: [] };
  // The OFDM decoder needs a capture rate that is a whole multiple of 20 MS/s: 20 where the chip has it (C5),
  // else 40 (C3, S3: their 16 MS/s cannot be decoded, which made this step meaningless on the first runs).
  const sweepRate = rates.find(r => r % SWEEP_RATE === 0) ?? rates.reduce((a, b) => Math.abs(b - SWEEP_RATE) < Math.abs(a - SWEEP_RATE) ? b : a);
  if (full) { steps.sweep.decodable = sweepRate % SWEEP_RATE === 0; steps.sweep.rate = sweepRate; }
  const plan = !full ? [] : [...REFERENCE_24.map(c => ({ ...c, band: '2.4' })), ...WIFI5_CHANNELS.map(c => ({ ch: c.ch, mhz: c.mhz, band: '5' }))];
  for (const c of plan) {
    if (stop() || radio.failed) break;
    progress(`Sweep: ${c.band} GHz channel ${c.ch} (${c.mhz} MHz)…`);
    const row = { band: c.band, ch: c.ch, mhz: c.mhz, inMeasuredRange: receives(family, c.mhz), ok: 0, errors: 0, frames: 0 }, stats = [], ms = [];
    gainLog = [];
    for (let k = 0; k < opt.sweepCaptures; k++) {
      const c0 = now();
      try {
        const cap = await capture({ frequency: c.mhz, rate: sweepRate, bits: 8 }); row.ok++; ms.push(now() - c0); stats.push(spectrumStats(cap.spectrum)); row.tunedMHz = cap.frequency;
        // OFDM headers seen while passing through: the honest measure of "is there Wi-Fi here"
        try { row.frames += decodeFrame({ iq: cap.iq, rateHz: cap.rate, centerHz: cap.frequency * 1e6, t: 0 }, 'wifi-ofdm').packets.length; } catch { /* counted in the decode step */ }
      }
      catch (e) { row.errors++; row.lastError = message(e); if (radio.failed) break; }
    }
    row.gainUsed = gainSummary();
    if (stats.length) Object.assign(row, {
      floorDb: median(stats.map(s => s.floorDb)), peakDb: Math.max(...stats.map(s => s.peakDb)),
      overFloorDb: Math.max(...stats.map(s => s.overFloorDb)), busyPct: Math.max(...stats.map(s => s.busyPct)), medianMs: round(median(ms)),
    });
    steps.sweep.channels.push(row);
  }
  if (full) {
    const five = steps.sweep.channels.filter(c => c.band === '5'), ref = steps.sweep.channels.filter(c => c.band === '2.4');
    // Most active = most frame headers, then the largest share of the span above the floor.
    // Not the tallest peak: a narrow spur is tall, and a spur is not a network.
    const active = (a, b) => (b.frames - a.frames) || (b.busyPct - a.busyPct) || (b.overFloorDb - a.overFloorDb);
    const failed = five.filter(c => c.errors).length, top = five.filter(c => c.ok).sort(active)[0];
    const refTop = ref.filter(c => c.ok).sort(active)[0];
    steps.sweep.busiest5 = top ? top.ch : null;
    steps.sweep.frames5 = five.reduce((n, c) => n + c.frames, 0);
    const how = c => `${c.frames} frame header${c.frames === 1 ? '' : 's'}, ${c.busyPct} % of the span busy`;
    say(`5 GHz sweep: ${five.length - failed} of ${five.length} channels captured without error` + (top ? `; ${steps.sweep.frames5} OFDM frame headers in passing; most active is channel ${top.ch} (${how(top)})` : '')
      + (refTop ? `. 2.4 GHz reference: channel ${refTop.ch} (${how(refTop)}).` : '.')
      + (has5 ? '' : ' This chip is not known to receive at 5 GHz, so only "no errors" is expected here.'));
  }

  // ---- 5. decode on one 5 GHz channel, and keep the raw captures ----
  if (full && !stop() && !radio.failed) {
    const want = WIFI5_CHANNELS.find(c => c.ch === Number(opt.apChannel)) || WIFI5_CHANNELS.find(c => c.ch === steps.sweep.busiest5) || WIFI5_CHANNELS[0];
    const seconds = opt.decodeSeconds ?? (has5 ? 20 : 8);
    progress(`Decoding OFDM headers on 5 GHz channel ${want.ch} for ${seconds} s…`);
    const d = { ch: want.ch, mhz: want.mhz, chosenBy: Number(opt.apChannel) === want.ch ? 'the channel you entered' : 'most active in the sweep', seconds, rate: sweepRate,
      captures: 0, errors: 0, detections: 0, frames: 0, byRateMbps: {}, byWidthMHz: {}, airtimeUs: 0, decodeMs: [] };
    const rec = new SigmfRecorder(); rec.start();
    const t0 = now();
    while (now() - t0 < seconds * 1000 && d.errors < 3 && !cancelled()) {
      try {
        const cap = await capture({ frequency: want.mhz, rate: sweepRate, bits: 8 });
        d.captures++;
        if (rec.count < opt.keepCaptures) rec.push({ ...cap, t: Date.now() / 1000 });
        const m0 = now();
        let r;
        try { r = decodeFrame({ iq: cap.iq, rateHz: cap.rate, centerHz: cap.frequency * 1e6, t: Date.now() / 1000 }, 'wifi-ofdm'); }
        catch (e) { d.decodeErrors = (d.decodeErrors || 0) + 1; d.decodeError = message(e); continue; }   // the decoder's fault, not the board's
        d.decodeMs.push(now() - m0); d.detections += r.detections;
        for (const p of r.packets) {
          d.frames++; if (p.rateMbps != null) d.byRateMbps[p.rateMbps] = (d.byRateMbps[p.rateMbps] || 0) + 1;
          const w = p.width || 20; d.byWidthMHz[w] = (d.byWidthMHz[w] || 0) + 1; d.airtimeUs += p.airtimeUs || 0;
        }
      } catch (e) { d.errors++; d.lastError = message(e); if (radio.failed) break; }
    }
    d.decodeMs = round(median(d.decodeMs), 2);
    steps.decode5 = d;
    say(`Decode on 5 GHz channel ${want.ch}: ${d.frames} OFDM frame header${d.frames === 1 ? '' : 's'} in ${d.captures} captures` + (d.frames ? ` (rates ${Object.keys(d.byRateMbps).join(', ')} Mbit/s).` : '.'));
    if (rec.count) {
      try {
        const recording = rec.toArchive(`espsdr-selftest-5ghz-ch${want.ch}-${who}`,
          { 'core:description': `espsdr-web self-test: ${rec.count} bursts on 5 GHz channel ${want.ch} (${want.mhz} MHz)`, 'espsdr:selftest': { family, frames: d.frames } });
        recordings.push(recording); d.recording = { name: recording.name, captures: rec.count };
      } catch (e) { d.recordingError = message(e); }
    }
  }


  // ---- 6. decoder check: the three checksum-protected decoders on real air ----
  // Each visits its own channels at the rate the page would pick for it. A
  // checksum cannot be passed by accident, so "packets with a good checksum"
  // is proof the decoder works on this board; "found but failed" against it
  // shows how much is being lost. Captures that held something are kept.
  if (!stop() && !radio.failed) {
    steps.decoders = {};
    for (const plan of DECODER_CHECKS) {
      if (stop() || radio.failed) break;
      const rate = preferredRate(plan.id, rates);
      const d = { name: plan.name, rate, seconds: 0, captures: 0, errors: 0, found: 0, good: 0, bad: 0, cutOff: 0, devices: 0, types: {}, channels: [] };
      steps.decoders[plan.id] = d;
      if (!rate) { d.skipped = 'no capture rate this decoder can use'; say(`${plan.name}: skipped, this board has no capture rate the decoder can use.`); continue; }
      const seen = new Set(), keptHit = [], keptPlain = [], t0 = now(), fromSource = new Map();   // source ID -> { seqs, bits, power, channels }
      const off = hopOffset(plan.id);
      d.tunedOffsetMHz = off;
      for (const c of hopPlan(plan.id, 2440)) {
        if (stop() || radio.failed) break;
        progress(`${plan.name}: listening on channel ${c.ch} (${c.mhz} MHz)…`);
        const row = { ch: c.ch, mhz: c.mhz, captures: 0, found: 0, good: 0, bad: 0, cutOff: 0 }, c0 = now();
        gainLog = [];
        while (now() - c0 < plan.secondsPerChannel * opt.decoderScale * 1000 && d.errors < 3 && !cancelled()) {
          try {
            const cap = await capture({ frequency: c.mhz + off, rate, bits: 8 });
            row.captures++;
            let r; try { r = decodeFrame({ iq: cap.iq, rateHz: cap.rate, centerHz: cap.frequency * 1e6, t: Date.now() / 1000 }, plan.id); }
            catch (e) { d.decodeErrors = (d.decodeErrors || 0) + 1; d.decodeError = message(e); continue; }
            const good = r.packets.filter(p => p.crcOk && !p.truncated), cut = r.packets.filter(p => p.truncated).length;
            const bad = r.packets.length - good.length - cut + (r.crcFails || 0);
            row.found += Math.max(r.detections || 0, r.packets.length); row.good += good.length; row.bad += bad; row.cutOff += cut;
            for (const p of good) {
              if (p.addr && p.addr !== '—') seen.add(p.addr); d.types[p.type] = (d.types[p.type] || 0) + 1;
              const src = sourceOf({ ...p, decoder: plan.id });       // one of our own test packets?
              if (src) { const e = fromSource.get(src.id) || { seqs: [], bits: src.seqBits || 32, power: src.powerDbm, channels: {}, levels: [] }; e.seqs.push(src.seq); e.channels[c.ch] = (e.channels[c.ch] || 0) + 1; if (p.rssiDbfs != null) e.levels.push(p.rssiDbfs); fromSource.set(src.id, e); row.fromSource = (row.fromSource || 0) + 1; }
            }
            // keep what held something first; a few plain captures show the noise the decoder was working in
            const keep = { ...cap, t: Date.now() / 1000 };
            if (r.packets.length || r.detections) { if (keptHit.length < opt.keepCaptures) keptHit.push(keep); }
            else if (keptPlain.length < 6) keptPlain.push(keep);
          } catch (e) { d.errors++; d.lastError = message(e); if (radio.failed) break; }
        }
        row.gainUsed = gainSummary(); d.channels.push(row);
      }
      d.seconds = round((now() - t0) / 1000, 1);
      d.captureMs = round(16380 / rate * 1000, 2);           // how long one capture listens: a packet longer than this can never fit
      for (const k of ['captures', 'found', 'good', 'bad', 'cutOff']) d[k] = d.channels.reduce((n, r) => n + r[k], 0);
      d.devices = seen.size;                                  // a count only: addresses stay out of the report
      // Our own signal source, if one is on the air: how many distinct packets were caught out of the stretch
      // of sequence numbers they span. The share is mostly how little of the time a burst receiver listens.
      d.sources = [...fromSource].map(([id, e]) => ({ id, packets: e.seqs.length, ...sequenceStats(e.seqs, e.bits), sentPowerDbm: e.power, byChannel: e.channels,
        medianLevelDbfs: e.levels.length ? round([...e.levels].sort((a, b) => a - b)[e.levels.length >> 1]) : null }));
      for (const s of d.sources) say(`${plan.name}: signal source ${s.id} heard, ${s.seen} distinct test packets out of ${s.span} it sent meanwhile (${round(100 * s.share, 1)} %)` + (s.sentPowerDbm != null ? `, sent at ${s.sentPowerDbm} dBm` : '') + '.');
      const where = d.channels.filter(r => r.good).map(r => `${r.ch}: ${r.good}`).join(', ');
      say(`${plan.name}: ${d.good} packet${d.good === 1 ? '' : 's'} with a good checksum` + (d.devices ? ` from ${d.devices} address${d.devices === 1 ? '' : 'es'}` : '')
        + `, ${d.bad} failed it, ${d.cutOff} ran past the end of the ${d.captureMs} ms capture, in ${d.captures} captures` + (where ? ` (channel ${where}).` : '.') + (d.good ? '' : ` ${plan.hint}`));
      const caps = [...keptHit, ...keptPlain].slice(0, opt.keepCaptures);
      if (caps.length) {
        try {
          const rec = new SigmfRecorder(); rec.start(); for (const c of caps) rec.push(c);
          const a = rec.toArchive(`espsdr-selftest-${plan.file}-${who}`, { 'core:description': `espsdr-web self-test: ${plan.name}, ${keptHit.length} captures that held something and ${caps.length - keptHit.length} that did not`, 'espsdr:selftest': { family, decoder: plan.id, good: d.good, bad: d.bad } });
          recordings.push(a); d.recording = { name: a.name, captures: caps.length, withSignal: keptHit.length };
        } catch (e) { d.recordingError = message(e); }
      }
    }
  }

  // ---- 7. interrupt in the middle of a capture ----
  if (full && !stop() && !radio.failed) {
    if (typeof radio.interrupt !== 'function' || !live) steps.interrupt = { skipped: 'simulator: there is no link to interrupt' };
    else {
      progress('Interrupting a capture in flight…');
      const s = {}, t0 = now();
      const pending = capture({}).then(() => 'completed', e => e.code || message(e));
      await sleep(2);
      try { await radio.interrupt(); s.resyncMs = round(now() - t0); s.ok = true; } catch (e) { s.ok = false; s.error = message(e); }
      s.captureInFlight = await pending;
      try { const a0 = now(); const { lines } = await radio.send('INFO'); s.infoAfter = lines; s.infoMs = round(now() - a0); } catch (e) { s.ok = false; s.infoError = message(e); }
      try { await capture({}); s.captureAfter = true; } catch (e) { s.captureAfter = false; s.ok = false; s.captureError = message(e); }
      steps.interrupt = s;
      say(`Interrupt: ${s.ok ? `resynced in ${s.resyncMs} ms and the board answered and captured afterwards` : 'FAILED: ' + (s.error || s.infoError || s.captureError)}.`);
    }
  }

  // ---- 8. reset, last: on some USB ports the port goes away with the reboot ----
  if (full && !stop() && !radio.failed) {
    if (!opt.reset) steps.reset = { skipped: 'not selected' };
    else if (typeof radio.reset !== 'function' || !live) steps.reset = { skipped: 'simulator: there is no board to reset' };
    else {
      progress('Resetting the board…');
      const s = {}, t0 = now();
      try {
        const info = await radio.reset();
        s.ok = true; s.backMs = round(now() - t0); s.identity = info?.identity ?? null; s.portStayed = true;
        try { await capture({}); s.captureAfter = true; } catch (e) { s.captureAfter = false; s.captureError = message(e); }
      } catch (e) { s.ok = false; s.ms = round(now() - t0); s.error = message(e); s.portStayed = !radio.failed; }
      steps.reset = s;
      say(`Reset: ${s.ok ? `the board was back in ${s.backMs} ms on the same port` + (s.captureAfter ? ' and captured afterwards' : ', but the next capture failed') : 'FAILED: ' + s.error + (s.portStayed ? '' : ' (the port went away)')}.`);
    }
  }

  if (radio.failed) say('The link was lost during the test: ' + message(radio.failed));
  report.health = radio.health ? { ...radio.health } : null;
  if (report.cancelled) say('Cancelled before the end; the steps above are complete as far as they go.');
  // One file to hand over: a .tar holding each recording as its own .sigmf archive (extract one to replay it in the page).
  const recording = recordings.length ? { name: `espsdr-selftest-recordings-${who}-${report.generated.replace(/[:T]/g, '-').slice(0, 19)}.tar`, bytes: tar(recordings.map(r => ({ name: r.name, bytes: r.bytes }))), files: recordings.map(r => r.name) } : null;
  report.recordings = recording ? recording.files : [];
  return { report, recording };
}

/** The Diagnostics-tab UI. `run(options, progress, cancelled)` is supplied by the page and wraps runSelfTest. */
export function initSelfTest({ log, session, run }) {
  const ui = { run: $('#stRun'), quick: $('#stDecoders'), cancel: $('#stCancel'), json: $('#stDownload'), rec: $('#stRecording'), status: $('#stStatus'), summary: $('#stSummary'),
    label: $('#stLabel'), ch: $('#stApChannel'), width: $('#stApWidth'), reset: $('#stReset'), scale: $('#stScale') };
  let busy = false, cancel = false, result = null;
  const urls = [];
  function refresh() {
    ui.run.disabled = ui.quick.disabled = busy || !session.connected || session.replay;
    ui.cancel.hidden = !busy; ui.json.disabled = busy || !result; ui.rec.disabled = busy || !result?.recording;
    if (!busy && !result) ui.status.textContent = session.replay ? 'Replaying: there is no board to test.' : session.connected ? 'Ready. The full test takes about four minutes, the decoder check alone under a minute; the page\'s captures pause while it runs.' : 'Connect a board first (the simulator works too, as a dry run).';
  }
  function download(name, bytes, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type })); urls.push(url); while (urls.length > 4) URL.revokeObjectURL(urls.shift());
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    log(`[self-test] ${name}`);
  }
  const start = async only => {
    if (busy) return;
    busy = true; cancel = false; result = null; ui.summary.replaceChildren(); refresh();
    log('[self-test] started');
    try {
      result = await run({ label: ui.label.value.trim(), apChannel: ui.ch.value ? Number(ui.ch.value) : null, apWidth: ui.width.value ? Number(ui.width.value) : null, reset: ui.reset.checked, decoderScale: Number(ui.scale.value) || 1, only },
        text => { ui.status.textContent = text; }, () => cancel);
      for (const line of result.report.summary) { const li = document.createElement('li'); li.textContent = line; ui.summary.appendChild(li); log('[self-test] ' + line); }
      ui.status.textContent = (result.report.cancelled ? 'Cancelled. ' : 'Done. ') + 'Download the JSON' + (result.recording ? ` and the recordings (${result.recording.files.length} in one file).` : '.');
    } catch (e) { ui.status.textContent = 'Self-test failed: ' + message(e); log('⚠ [self-test] ' + message(e)); }
    busy = false; refresh();
  };
  ui.run.addEventListener('click', () => start(null));
  ui.quick.addEventListener('click', () => start('decoders'));
  ui.cancel.addEventListener('click', () => { cancel = true; ui.status.textContent = 'Cancelling after the current step…'; });
  ui.json.addEventListener('click', () => {
    if (!result) return;
    const r = result.report, who = (r.label || r.board.family || 'board').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    download(`espsdr-selftest-${r.scope === 'full' ? '' : 'decoders-'}${who}-${r.generated.replace(/[:T]/g, '-').slice(0, 19)}.json`, JSON.stringify(r, null, 1), 'application/json');
  });
  ui.rec.addEventListener('click', () => { if (result?.recording) download(result.recording.name, result.recording.bytes, 'application/x-tar'); });
  refresh();
  return { refresh, busy: () => busy };
}
