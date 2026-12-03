'use strict';

/*
 * app.js — espsdr-web glue. Runs a capture loop against either a real
 * ESP-SDR board (Web Serial) or the SimSdr and hands each capture to the
 * views. The modules:
 *
 *   js/device/espsdr.js   Web Serial client for ESP-SDR burst firmware
 *   js/device/sim.js      "Try without hardware": a simulated S3
 *   js/plot/dom.js        $, cssVar, canvas fit, console log writer
 *   js/plot/spectrum.js   power spectrum: averaging, hold, persistence,
 *                         band overlay, markers, click-to-tune
 *   js/plot/waterfall.js  scrolling waterfall
 *   js/plot/iq.js         I/Q scatter
 *   js/plot/timeview.js   one capture in time: envelope or I/Q, clipping
 *   js/plot/occupancy.js  per-channel busy share over recent captures
 *   js/plot/stats.js      numeric readouts
 *
 * Every capture frame flows: render (views) → stats → recorder (SigMF) →
 * decoder worker (js/ui/packets.js owns it; the frame's buffer is handed
 * over last, so the copy-free transfer is safe).
 */

import { EspSdr } from './device/espsdr.js';
import { SimSdr } from './device/sim.js';
import { SigmfPlayer } from './device/player.js';
import { initRecorder } from './ui/recorder.js';
import { initPackets } from './ui/packets.js';
import { initDiag } from './ui/diag.js';
import { $, makeLog } from './plot/dom.js';
import { SpectrumView } from './plot/spectrum.js';
import { WaterfallView } from './plot/waterfall.js';
import { IqView } from './plot/iq.js';
import { TimeView } from './plot/timeview.js';
import { OccupancyView } from './plot/occupancy.js';
import { Stats } from './plot/stats.js';
import { Cal } from './plot/cal.js';

const log = makeLog($('#log'));

// Shared, read live by the panels.
const session = { radio: null, running: false, simulated: false, connected: false, replay: false };

// ---- capture settings from the controls ----
function settings() {
  return {
    frequency: Number($('#freq').value),
    rate: Number($('#rate').value),
    bandwidth: $('#bw').value === 'auto' ? 'auto' : Number($('#bw').value),
    bits: Number($('#bits').value),
    fft: Number($('#fft').value),
    window: $('#win').value,
    iqCorrect: $('#iqcorrect').checked,
    gainMode: $('#agc').checked ? 'HARDWARE' : 'MANUAL',
    gain: Number($('#gain').value),
  };
}
const display = () => ({
  floor: Number($('#floor').value), range: Number($('#range').value),
  avgmode: $('#avgmode').value, hold: $('#hold').value,
  bands: $('#bands').value, persist: $('#persist').checked,
});

// ---- views ----
const spectrum = new SpectrumView($('#spectrum'), {
  display, log,
  onHover: t => { $('#specreadout').textContent = t; },
  onMarkers: t => { $('#markerreadout').textContent = t; },
  onTune: mhz => {
    const f = Math.round(mhz);
    if (f === Number($('#freq').value)) return;
    $('#freq').value = f;
    $('#freq').dispatchEvent(new Event('change'));
    log(`tune → ${f} MHz`);
  },
});
const waterfall = new WaterfallView($('#waterfall'));
const iqView = new IqView($('#iq'));
const timeView = new TimeView($('#timedomain'),
  () => ({ mode: $('#tdmode').value, window: Number($('#tdwin').value) }),
  (text, warn) => { const el = $('#tdreadout'); el.textContent = text; el.classList.toggle('warn', warn); });
const occupancy = new OccupancyView($('#occupancy'),
  () => ({ band: $('#occband').value, threshold: Number($('#occthr').value), window: Number($('#occwin').value) }),
  text => { $('#occreadout').textContent = text; });
const stats = new Stats();
const VERSION = '0.3.0-dev';
const recording = initRecorder({
  log, session,
  onReplayFiles: files => startReplay(files),
  decoderActive: () => $('#decDecoder').value !== 'off',
});
const diag = initDiag({ log, session, settings, version: VERSION });
const packets = initPackets({
  log, session,
  rates: () => [...$('#rate').options].map(o => Number(o.value)),
  onResult: ({ seq, interesting }) => recording.onDecode(seq, interesting),
  setFrequency: mhz => { $('#freq').value = mhz; },
  setRate: hz => {
    if (Number($('#rate').value) === hz || ![...$('#rate').options].some(o => Number(o.value) === hz)) return false;
    $('#rate').value = hz; $('#rate').dispatchEvent(new Event('change'));
    return true;
  },
});

/** Draw one capture frame into every view (phase 2 routes recorder + decoder through here too). */
function render({ bins, center, rate, iq }) {
  const d = display();
  spectrum.draw(bins, center, rate);
  waterfall.push(bins, d.floor, d.range);
  occupancy.push(bins, center, rate);
  if (iq) { iqView.draw(iq); timeView.draw(iq, rate); }
}

function setStatus(text, connected) {
  session.connected = connected;
  if (!connected) session.replay = false;
  recording.refresh();
  diag.refresh();
  $('#replayLoad').disabled = connected;
  $('#status').textContent = text;
  $('#status').title = text;
  $('#status').className = connected ? 'ok' : '';
  $('#connect').disabled = connected;
  $('#sim').disabled = connected;
  $('#disconnect').disabled = !connected;
  $('#holdreset').disabled = $('#hold').value === 'live';
}

// Fill the Span and Analog filter menus from what the board reported.
const BW_STEPS = [62, 50, 40, 30, 24, 20, 16, 14];
function applyLimits(info) {
  const rate = $('#rate'), keep = Number(rate.value);
  const rates = [...info.rates].sort((a, b) => b - a);
  rate.replaceChildren(...rates.map(r => new Option(`${r / 1e6} MHz · ${r / 1e6} MS/s`, r)));
  rate.value = rates.includes(keep) ? keep : rates[0];
  rate.disabled = rates.length < 2;
  const bw = $('#bw'), keepBw = bw.value, lim = info.bandwidth;
  const steps = lim ? BW_STEPS.filter(m => m >= lim[0] && m <= lim[1]) : [];
  if (lim && !steps.includes(lim[1])) steps.unshift(lim[1]);
  bw.replaceChildren(new Option('Auto (calibrated)', 'auto'), ...steps.map(m => new Option(`${m} MHz${m === lim[1] ? ' (widest)' : ''}`, m)));
  bw.value = [...bw.options].some(o => o.value === keepBw) ? keepBw : 'auto';
  bw.disabled = !lim;
  if (!lim) bw.title = 'This firmware does not report a characterised filter (LIMITS? bandwidth is null).';
}

// ---- main loop ----
// Capture, record and decode run as fast as the link allows and do NOT wait on
// requestAnimationFrame — rAF suspends in a backgrounded tab, which used to
// halt capture and recording the moment the window lost focus. Drawing is the
// only thing throttled to the display: each burst parks its latest frame and
// schedules one rAF draw, so intermediate frames are draw-skipped under load
// (visual only) while the data paths never miss a burst.
let latestFrame = null, drawScheduled = false, captureSeq = 0, lastPeakDbfs = null;
function scheduleDraw() {
  if (drawScheduled) return;
  drawScheduled = true;
  requestAnimationFrame(() => {
    drawScheduled = false;
    if (latestFrame) { render(latestFrame); latestFrame = null; }
  });
}

async function loop() {
  while (session.running) {
    const radio = session.radio;
    try {
      const cap = await radio.capture(settings());
      if (!session.running) break;              // Disconnect landed while the capture was in flight
      cap.seq = captureSeq++;
      cap.t = Date.now() / 1000;
      lastPeakDbfs = cap.peakDb;
      stats.update(cap);            // data cadence + duty cycle, every burst
      recording.push(cap);          // copies into int8/int16
      // The decoder takes over cap.iq's buffer (zero-copy transfer), so the
      // deferred draw gets its own small copy of the samples it needs.
      latestFrame = { bins: cap.spectrum, center: cap.frequency, rate: cap.rate, iq: cap.iq.slice() };
      scheduleDraw();
      packets.push(cap);            // transfers cap.iq — must be last
    } catch (e) {
      log('⚠ ' + e.message);
      if (radio.failed) { await stop(); setStatus('Disconnected: ' + e.message, false); break; }
      await new Promise(r => setTimeout(r, 300));
    }
    // Yield to the event loop without gating on the display. radio.capture()
    // already awaits real serial I/O (or the simulator's timer), so this loop
    // paces itself and never busy-spins.
    await Promise.resolve();
  }
}

async function start(useSim, player = null) {
  if (session.radio) await stop(true);
  session.simulated = useSim;
  session.replay = !!player;
  const radio = session.radio = player || (useSim ? new SimSdr() : new EspSdr());
  radio.onLog = log;
  try {
    log(useSim ? 'Starting simulator…' : 'Requesting serial port…');
    const info = await radio.connect();
    log(`Connected: ${info.device}${info.simulated ? '' : ' · ' + info.identity}`);
    applyLimits(info);
    setStatus(info.device, true);
    session.running = true; loop();
  } catch (e) {
    log('✖ ' + e.message); setStatus(e.message, false);
    session.radio = null; session.replay = false;
  }
}

function startReplay(files) {
  start(true, new SigmfPlayer(files, files[0].name.replace(/\.sigmf.*$/, '')));
}

async function stop(silent) {
  session.running = false;
  await new Promise(r => setTimeout(r, 60));
  if (session.radio) { try { await session.radio.disconnect(); } catch {} }
  session.radio = null;
  spectrum.reset();
  occupancy.reset();
  if (!silent) { setStatus('Not connected', false); log('Disconnected.'); }
}

// ---- wire up controls ----
$('#connect').addEventListener('click', () => start(false));
$('#sim').addEventListener('click', () => start(true));
$('#disconnect').addEventListener('click', () => stop(false));

$('#rate').addEventListener('change', () => { spectrum.reset(); packets.refreshHint(); log(`span → ${Number($('#rate').value) / 1e6} MHz`); });
$('#bw').addEventListener('change', () => log(`analog filter → ${$('#bw').value === 'auto' ? 'auto' : $('#bw').value + ' MHz'}`));
$('#win').addEventListener('change', () => { spectrum.reset(); log(`FFT window → ${$('#win').selectedOptions[0].textContent}`); });
$('#iqcorrect').addEventListener('change', () => { spectrum.reset(); log(`I/Q imbalance correction ${$('#iqcorrect').checked ? 'on (spectrum only; scatter stays raw)' : 'off'}`); });

// ---- spectrum export ----
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
$('#specCsv').addEventListener('click', () => {
  const csv = spectrum.traceCsv();
  if (!csv) { log('⚠ no trace yet'); return; }
  download(new Blob([csv], { type: 'text/csv' }), `espsdr-spectrum-${stamp()}.csv`);
  log('[export] spectrum CSV');
});
$('#specPng').addEventListener('click', () => {
  const src = $('#spectrum');
  // Compose on a solid background so the transparent plot is legible on its own.
  const out = document.createElement('canvas'); out.width = src.width; out.height = src.height;
  const c = out.getContext('2d');
  c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || '#0b0e13';
  c.fillRect(0, 0, out.width, out.height); c.drawImage(src, 0, 0);
  out.toBlob(b => { download(b, `espsdr-spectrum-${stamp()}.png`); log('[export] spectrum PNG'); });
});

// ---- amplitude calibration ----
$('#levelUnit').addEventListener('change', () => { Cal.dbm = $('#levelUnit').value === 'dbm'; log(`level units → ${Cal.unit()}${Cal.dbm ? ` (offset ${Cal.offset.toFixed(1)} dB)` : ''}`); });
$('#calOffset').addEventListener('change', () => { Cal.offset = Number($('#calOffset').value) || 0; });
$('#calFromPeak').addEventListener('click', () => {
  if (lastPeakDbfs == null) { log('⚠ no peak yet — connect and let it run, then calibrate'); return; }
  const off = Cal.calibrate(lastPeakDbfs, Number($('#calKnown').value));
  $('#calOffset').value = off.toFixed(1); $('#levelUnit').value = 'dbm';
  log(`calibrated: peak ${lastPeakDbfs.toFixed(1)} dBFS = ${Number($('#calKnown').value)} dBm → offset ${off.toFixed(1)} dB`);
});
$('#gain').addEventListener('input', () => { $('#gainval').textContent = $('#gain').value; });
$('#agc').addEventListener('change', () => { $('#gain').disabled = $('#agc').checked; });
$('#hold').addEventListener('change', () => { spectrum.resetHold(); $('#holdreset').disabled = $('#hold').value === 'live'; });
$('#holdreset').addEventListener('click', () => spectrum.resetHold());

// ---- console send box ----
// Commands queue behind the capture in flight (radio.send is exclusive with
// capture), so the reply printed is this command's, not a capture header.
async function sendFromLog() {
  const cmd = $('#logcmd').value.trim();
  const radio = session.radio;
  if (!cmd) return;
  if (!radio) { log('(connect a board first)'); return; }
  if (session.simulated) { log('(simulator: commands are not sent)'); return; }
  log('→ ' + cmd);
  try {
    const { lines, reapplied } = await radio.send(cmd);
    for (const l of lines) log('← ' + l);
    if (reapplied) log('(the page re-applies its own controls on the next capture)');
    $('#logcmd').value = '';
  } catch (e) { log('⚠ ' + e.message); }
}
$('#logsend').addEventListener('click', sendFromLog);
$('#logcmd').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); sendFromLog(); } });

// Browser capability hint
if (!navigator.serial) $('#nowebserial').hidden = false;

setStatus('Not connected', false);
log('Ready. Click "Try without hardware" for the simulator, or "Connect board" with a board running ESP-SDR burst firmware (XIAO ESP32-S3 is the tested default; C5 and C3 also work).');
