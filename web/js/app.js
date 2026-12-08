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

import { EspSdr, PROTOCOL_BASELINE } from './device/espsdr.js';
import { SimSdr } from './device/sim.js';
import { SigmfPlayer } from './device/player.js';
import { initRecorder } from './ui/recorder.js';
import { initPackets } from './ui/packets.js';
import { initDiag } from './ui/diag.js';
import { initSelfTest, runSelfTest } from './ui/selftest.js';
import { initMarkers } from './ui/markers.js';
import { $ } from './plot/dom.js';
import { initConsole } from './ui/console.js';
import { initTheme } from './ui/theme.js';
import { BurstStore } from './ui/bursts.js';
import { packetSamples, ofdmPoints, packetExport } from './ui/constellation.js';
import { receives, supports5GHz, rangeText } from './device/ranges.js';
import { SigmfRecorder } from './record/sigmf.js';
import { initBoard } from './ui/board.js';
import { initSettings } from './ui/settings.js';
import { SpectrumView } from './plot/spectrum.js';
import { WaterfallView } from './plot/waterfall.js';
import { IqView } from './plot/iq.js';
import { TimeView } from './plot/timeview.js';
import { OccupancyView } from './plot/occupancy.js';
import { Stats } from './plot/stats.js';
import { Cal } from './plot/cal.js';
import { BANDS } from './plot/bands.js';
import { createPanes } from './ui/panes.js';
import { DeviceBook, deviceKey } from './ui/devices.js';
import { TraceSet } from './ui/traces.js';
import { initTracePanel, TRACE_STYLE } from './ui/tracepanel.js';

// The console owns the log; sendCommand and describeSession are defined further
// down (function declarations), and are only called once the page is running.
const { log } = initConsole({ send: cmd => sendCommand(cmd), describe: () => describeSession() });

// Shared, read live by the panels.
let savedSettings = null;      // the Settings tab's store; set once every control is wired (end of this file)
const session = { radio: null, running: false, simulated: false, connected: false, replay: false, paused: false };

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
  onMarkerList: (ms, changed) => markerTable?.onList(ms, changed),
  onTune: mhz => {
    const f = Math.round(mhz);
    if (f === Number($('#freq').value)) return;
    $('#freq').value = f;
    $('#freq').dispatchEvent(new Event('change'));
    log(`tune → ${f} MHz`);
  },
});
const waterfall = new WaterfallView($('#waterfall'));
let markerTable = null;
markerTable = initMarkers({ spectrum, log, tune: mhz => tuneTo(Math.round(mhz)), bands: () => $('#bands').value, redraw: () => redrawHeld() });
const iqView = new IqView($('#iq'));
const timeView = new TimeView($('#timedomain'),
  () => ({ mode: $('#tdmode').value, window: Number($('#tdwin').value) }),
  (text, warn) => { const el = $('#tdreadout'); el.textContent = text; el.classList.toggle('warn', warn); });
const occupancy = new OccupancyView($('#occupancy'),
  () => ({ band: $('#occband').value, threshold: Number($('#occthr').value), window: Number($('#occwin').value) }),
  text => { $('#occreadout').textContent = text; });
const stats = new Stats();
const VERSION = '1.0.0';
const recording = initRecorder({
  log, session,
  onReplayFiles: files => startReplay(files),
  decoderActive: () => $('#decDecoder').value !== 'off',
});
const diag = initDiag({ log, session, settings, version: VERSION });
let selfTest = null;              // set up further down, next to the link controls it borrows
const board = initBoard({ session, log });
// Recent captures, so a packet can be traced back to the burst it came from.
const bursts = new BurstStore();
let held = null;                 // { seq, frame, packet } while the views are frozen on one burst
// Who has been heard, and the up-to-four things being followed (drawn by ui/tracepanel.js).
const book = new DeviceBook(), traces = new TraceSet();
let tracePanel = null;
let selectedFrame = null;         // the selected packet's burst, held here so it outlives the burst memory

const packets = initPackets({
  log, session,
  bursts: {
    has: seq => bursts.has(seq), keep: seq => bursts.keep(seq), hold: (seq, p) => holdBurst(seq, p), release: () => releaseBurst(),
    save: (seq, p) => saveBurst(seq, p), clear: () => bursts.clear(), held: () => held?.seq ?? null,
  },
  onPacket: (p, passes) => { tracePanel.onPacket(p); if (passes && !held && !packets.selected()) refreshSelection(); },
  onSelect: p => { selectedFrame = p ? bursts.get(p.burst) : null; if (!held) refreshSelection(); },
  traceOf: p => tracePanel.letterOf(p),
  extraActions: p => tracePanel.actionsFor(p),
  rates: () => [...$('#rate').options].map(o => Number(o.value)),
  onResult: ({ seq, interesting, packets: n }) => { recording.onDecode(seq, interesting); if (n) bursts.keep(seq); },
  setFrequency: mhz => { $('#freq').value = mhz; updateBand(); },
  setRate: hz => {
    if (Number($('#rate').value) === hz || ![...$('#rate').options].some(o => Number(o.value) === hz)) return false;
    $('#rate').value = hz; $('#rate').dispatchEvent(new Event('change'));
    return true;
  },
});
tracePanel = initTracePanel({
  book, traces, log,
  frameOf: p => bursts.get(p.burst),
  latestOf: key => packets.latestWhere(p => deviceKey(p) === key),
  hold: (p, frame) => holdBurst(p.burst, p, frame),
  save: (p, frame) => saveBurst(p.burst, p, frame),
  tick: (p, letter, lane) => tickPacket(p, letter, lane),
  filter: () => $('#pktFilter').value,
  showPackets: text => { packets.setFilter(text); setDockTab('packets'); },
  rebuildPackets: () => packets.rebuild(),
  t0: () => packets.t0(),
});

// ---- waterfall ticks: which row a capture landed on ----
// A packet is decoded after its capture has been drawn (or just before), so
// the page remembers which capture each waterfall row is and marks it after.
const wfRows = [], pendingTicks = [];
let wfCount = 0;
function tickPacket(p, letter, lane = 0) {
  const last = wfRows[wfRows.length - 1];
  if (!last || last.seq < p.burst) { pendingTicks.push({ p, letter, lane }); if (pendingTicks.length > 64) pendingTicks.shift(); return; }
  if (wfRows[0].seq > p.burst) return;                       // scrolled out of what is remembered
  const row = wfRows.find(r => r.seq >= p.burst);              // a capture that was not drawn marks the next row that was
  waterfall.tick(wfCount - row.row, TRACE_STYLE[letter].color, lane);
}
function noteRow(seq) {
  if (seq == null) return;
  wfRows.push({ seq, row: ++wfCount }); if (wfRows.length > 1500) wfRows.shift();
  for (const t of pendingTicks.splice(0)) tickPacket(t.p, t.letter, t.lane);
}

/** Draw one capture frame into every view (phase 2 routes recorder + decoder through here too). */
function render({ bins, center, rate, iq, seq }) {
  const d = display();
  // The history views always follow the live captures.
  waterfall.push(bins, d.floor, d.range); noteRow(seq);
  occupancy.push(bins, center, rate);
  // The per-capture views stay on the held burst while one is held.
  if (held) return;
  spectrum.draw(bins, center, rate);
  if (iq) { if (!iqSel()) iqView.draw(iq); if (tdSource() !== 'selected') timeView.draw(iq, rate); }
}

// ---- holding one burst ----
function drawHeld() {
  if (!held) return;
  const f = held.frame;
  spectrum.avg = null;             // this burst alone, not blended into the running average
  spectrum.draw(f.bins, f.center, f.rate);
  timeView.draw(f.iq, f.rate);
  if (!iqSel() || !held.packet || !drawPacketIq(held.packet)) iqView.draw(f.iq);
}
const redrawHeld = () => { if (held) requestAnimationFrame(drawHeld); };

function holdBurst(seq, packet, frame = bursts.keep(seq)) {
  if (!frame) return false;
  held = { seq, frame, packet };
  const what = packet ? [packet.type, packet.addr, packet.channel != null && `channel ${packet.channel}`].filter(Boolean).join(' · ') : '';
  $('#holdText').textContent = `Capture #${seq}${what ? ': ' + what : ''}, ${frame.center} MHz at ${frame.rate / 1e6} MS/s.`;
  $('#holdBar').hidden = false;
  drawHeld();
  log(`[hold] capture #${seq}${what ? ' (' + what + ')' : ''}: the views are frozen on it`);
  return true;
}

function releaseBurst() {
  if (!held) return;
  held = null;
  $('#holdBar').hidden = true;
  spectrum.avg = null;             // do not carry the held burst into the live average
  packets.released();
  refreshSelection();
  log('[hold] back to live');
}

// ---- I/Q scatter: the whole capture, or one packet's own samples ----
// On "Selection" the scatter and the time domain show one packet: the one
// held, else the one selected in the dock, else the newest that passes the
// dock's filter. Filter to one address and they follow that device alone.
const iqMode = () => $('#iqMode').value, tdSource = () => $('#tdSource').value;
const iqSel = () => iqMode() !== 'raw';      // either Selection mode: the packet's samples, or its OFDM subcarriers
const selectionPacket = () => held?.packet || packets.selected() || packets.latestMatching();
const RAW_IQ_NOTE = $('#iqreadout').textContent;
const frameFor = p => p === packets.selected() && selectedFrame ? selectedFrame : bursts.get(p.burst);
function drawPacketIq(p) {
  const frame = frameFor(p);
  const who = [p.type, p.addr && p.addr !== '—' ? p.addr : null].filter(Boolean).join(' · ');
  let why = '';
  if (frame && iqMode() === 'ofdm') {
    const o = ofdmPoints(frame, p);
    if (o) {
      const s = o.sub, legacy = s.format.name.startsWith('legacy');
      iqView.draw(o.iq, o.ideal);
      $('#iqreadout').textContent = `${who} on ${o.mhz} MHz: ${s.modulation} on 48 subcarriers, ${s.symbols.length} of ${s.symbolsInFrame} data symbols in capture #${p.burst}`
        + ` (${s.symbols.length * 48} points). Format: ${s.format.name}. Error ${s.evmDb == null ? 'n/a' : s.evmDb.toFixed(1) + ' dB'} against the circles; frequency offset ${(s.cfoHz / 1e3).toFixed(1)} kHz, removed.`
        + (legacy ? '' : ' Only the header of this frame is legacy: what follows is the newer format\'s own fields and data, laid out differently, so most points are not expected to land on the circles.');
      return true;
    }
    why = p.decoder === 'wifi-ofdm' ? ' Per-subcarrier view: this frame\'s header could not be found again, so its plain samples are shown.' : ' Per-subcarrier view is for Wi‑Fi OFDM frames; this packet\'s plain samples are shown.';
  }
  const r = frame && packetSamples(frame, p);
  if (!r) return false;
  iqView.draw(r.iq);
  $('#iqreadout').textContent = `${who || 'packet'} on ${r.mhz} MHz: ${r.kept} samples at ${r.rate / 1e6} MS/s, ${(r.cutoff * 2 / 1e6).toFixed(1)} MHz wide`
    + (r.gated ? `, the part of capture #${p.burst} where that channel was on the air` : ` (all of capture #${p.burst}: the packet did not stand out from the noise on its channel)`)
    + '. Scaled to fit; not full scale.' + why;
  return true;
}
function refreshPacketIq() {
  if (!iqSel()) { $('#iqreadout').textContent = RAW_IQ_NOTE; redrawHeld(); return; }
  const p = selectionPacket();
  if (p && drawPacketIq(p)) return;
  iqView.draw(new Float32Array(0));
  $('#iqreadout').textContent = $('#decDecoder').value === 'off'
    ? 'Selection: turn a decoder on. The scatter then shows each decoded packet by itself.'
    : 'Selection: waiting for a packet that passes the dock\'s filter.';
}
function refreshSelectionTime() {
  if (tdSource() !== 'selected' || held) return;
  const p = selectionPacket(), frame = p && frameFor(p);
  if (frame) { timeView.draw(frame.iq, frame.rate); return; }
  const c = $('#timedomain'); c.getContext('2d').clearRect(0, 0, c.width, c.height);
  $('#tdreadout').textContent = $('#decDecoder').value === 'off' ? 'Selection: turn a decoder on. This view then shows the capture each packet came from.' : 'Selection: waiting for a packet that passes the dock\'s filter.';
}
function refreshSelection() {
  $('#iq').closest('.viewblock').dataset.source = iqSel() ? 'selected' : 'live';
  $('#timedomain').closest('.viewblock').dataset.source = tdSource() === 'selected' ? 'selected' : 'live';
  if (iqSel()) refreshPacketIq();
  refreshSelectionTime();
}
$('#tdSource').addEventListener('change', refreshSelection);
// Export: every stage of the selected packet's samples, with nothing scaled or corrected away.
let iqExportUrl = null;
$('#iqExport').addEventListener('click', () => {
  const p = selectionPacket(), frame = p && frameFor(p), data = frame && packetExport(frame, p, { version: VERSION });
  if (!data) { log('[export] no packet to export: turn a decoder on and select a packet whose capture is still in memory'); return; }
  if (iqExportUrl) URL.revokeObjectURL(iqExportUrl);
  iqExportUrl = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = iqExportUrl;
  a.download = `espsdr-packet-${String(p.type || 'packet').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-capture${p.burst}-${data.exported.replace(/[:T]/g, '-').slice(0, 19)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  log(`[export] ${a.download}: capture samples, channel samples` + (data.ofdm ? `, ${data.ofdm.symbolsInCapture} OFDM symbols raw and equalised` : '') + ', nothing normalised');
});
$('#iqMode').addEventListener('change', () => { refreshPacketIq(); refreshSelection(); });
$('#pktClear').addEventListener('click', () => { tracePanel.clear(); refreshSelection(); });
$('#decDecoder').addEventListener('change', () => { if (!held) refreshSelection(); });
for (const ev of ['input', 'filterset']) $('#pktFilter').addEventListener(ev, () => tracePanel.renderDevices());

// One burst as a SigMF archive: the same format as a recording, so it replays
// here (Open recording…) and opens in numpy, GNU Radio or inspectrum.
let burstUrl = null;
function saveBurst(seq, packet, frame = bursts.get(seq)) {
  if (!frame) { log('⚠ [hold] that burst is no longer in memory'); return; }
  try {
    const rec = new SigmfRecorder();
    rec.start(); rec.push({ ...frame.meta, iq: frame.iq });
    const slug = packet?.type ? '-' + String(packet.type).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : '';
    const { name, bytes } = rec.toArchive(`espsdr-burst-${seq}${slug}`, {
      'core:description': `espsdr-web: one burst of ${frame.iq.length / 2} samples (capture #${seq})${packet ? ', kept because a packet was decoded from it' : ''}`,
      ...(packet ? { 'espsdr:packet': packet } : {}),
    });
    if (burstUrl) URL.revokeObjectURL(burstUrl);
    burstUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/x-tar' }));
    const a = document.createElement('a'); a.href = burstUrl; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    log(`[hold] saved ${name} (${Math.round(bytes.length / 1024)} kB)`);
  } catch (e) { log('⚠ [hold] ' + e.message); }
}
$('#holdRelease').addEventListener('click', releaseBurst);
$('#holdSave').addEventListener('click', () => { if (held) saveBurst(held.seq, held.packet); });
// A held burst has no next capture to repaint it, so repaint when something it depends on changes.
window.addEventListener('resize', redrawHeld);
document.addEventListener('change', redrawHeld);
document.addEventListener('input', redrawHeld);

function setStatus(text, connected) {
  session.connected = connected;
  if (!connected) session.replay = false;
  recording.refresh();
  diag.refresh(); selfTest?.refresh();
  $('#replayLoad').disabled = connected;
  // One source at a time: the bar shows either the three ways in, or Disconnect.
  for (const id of ['#connect', '#sim', '#replayLoad']) $(id).hidden = connected;
  $('#disconnect').hidden = !connected;
  // The invitation covers the windows only until the first source has run. After a
  // disconnect the last capture and the packet table stay on screen and usable
  // (export, hold, save); the Source bar offers the ways back in.
  if (connected) session.everConnected = true;
  $('#emptyState').hidden = connected || !!session.everConnected;
  $('#capPause').disabled = $('#linkInterrupt').disabled = !connected;
  $('#boardReset').disabled = !(connected && !session.simulated && !session.replay);
  board.refresh(); renderQuick(); renderHealth(); updateBand();
  document.body.classList.toggle('is-idle', !connected);
  updateTakeover();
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
  rate.dataset.single = rates.length < 2 ? '1' : '';
  savedSettings?.restore(['rate', 'bw']);   // the options just rebuilt may include what was remembered
  updateTakeover();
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
    // Paused: the connection stays up and the link stays quiet, so the console has it to itself.
    if (session.paused) { await new Promise(r => setTimeout(r, 100)); continue; }
    try {
      const cap = await radio.capture(settings());
      if (!session.running) break;              // Disconnect landed while the capture was in flight
      cap.seq = captureSeq++;
      cap.t = Date.now() / 1000;
      lastPeakDbfs = cap.peakDb;
      stats.update(cap);            // data cadence + duty cycle, every burst
      $('#gainUsed').textContent = cap.gainUsed ? (cap.gainUsed.min === cap.gainUsed.max ? String(cap.gainUsed.min) : `${cap.gainUsed.min}–${cap.gainUsed.max}`) : '—';
      recording.push(cap);          // copies into int8/int16
      // The decoder takes over cap.iq's buffer (zero-copy transfer), so the
      // deferred draw gets its own small copy of the samples it needs.
      latestFrame = { bins: cap.spectrum, center: cap.frequency, rate: cap.rate, iq: cap.iq.slice(), seq: cap.seq };
      {
        // Remember it for a while: if the decoder finds a packet in it, the burst can be shown or saved.
        const { iq: _iq, spectrum: _bins, ...meta } = cap;
        bursts.add({ seq: cap.seq, t: cap.t, bins: Float32Array.from(cap.spectrum), center: cap.frequency, rate: cap.rate, iq: latestFrame.iq, meta });
        noteCadence(cap.t);
      }
      scheduleDraw();
      packets.push(cap);            // transfers cap.iq — must be last
    } catch (e) {
      if (e.code === 'INTERRUPTED') continue;    // the Interrupt / Reset buttons report for themselves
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
  releaseBurst(); bursts.clear(); cadence = null; lastCapT = null; wfRows.length = 0; pendingTicks.length = 0;
  if (session.radio) await stop(true);
  session.simulated = useSim;
  session.replay = !!player;
  const radio = session.radio = player || (useSim ? new SimSdr() : new EspSdr());
  radio.onLog = log;
  try {
    log(useSim ? 'Starting simulator…' : 'Requesting serial port…');
    const info = await radio.connect();
    log(`Connected: ${info.device}${info.simulated ? '' : ' · ' + info.identity}`);
    if (info.build) log(`[firmware] build ${(info.build.revision || 'unknown').slice(0, 7)} · ${info.build.build_timestamp || info.build.build_date || 'undated'}${info.build.profile ? ' · ' + info.build.profile : ''}`);
    if (!useSim && info.protocol != null && info.protocol !== PROTOCOL_BASELINE) log(`⚠ [firmware] this board speaks protocol ${info.protocol}; the page is tested against ${PROTOCOL_BASELINE}. Captures may misbehave: see the Board tab and PROTOCOL.md.`);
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
  setPaused(false, true);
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
$('#emptyConnect').addEventListener('click', () => start(false));
$('#emptySim').addEventListener('click', () => start(true));

// ---- tuning helpers: ±5 MHz steps and a channel picker ----
function tuneTo(mhz) {
  const f = Math.min(6000, Math.max(100, Math.round(mhz)));
  if (f === Number($('#freq').value)) return;
  $('#freq').value = f;
  $('#freq').dispatchEvent(new Event('change'));
  log(`tune → ${f} MHz`);
}
$('#freqDown').addEventListener('click', () => tuneTo(Number($('#freq').value) - 5));
$('#freqUp').addEventListener('click', () => tuneTo(Number($('#freq').value) + 5));
{
  const jump = $('#chanJump');
  const group = (label, band, pick = () => true) => {
    const g = document.createElement('optgroup'); g.label = label;
    for (const c of BANDS[band].channels.filter(pick)) g.appendChild(new Option(`${BANDS[band].prefix}${c.ch} · ${c.mhz} MHz`, c.mhz));
    jump.appendChild(g);
    return g;
  };
  group('Wi‑Fi 2.4 GHz', 'wifi');
  group('Wi‑Fi 5 GHz', 'wifi5').dataset.band5 = '1';
  group('BLE advertising', 'ble', c => c.key);
  group('802.15.4 (Zigbee / Thread)', 'z154');
  jump.addEventListener('change', () => { if (jump.value) tuneTo(Number(jump.value)); jump.value = ''; });
}

// ---- presets: one click sets decoder, overlay and occupancy band together ----
// `in` is the band the preset belongs to and `home` where it tunes when the
// radio is somewhere else: a 2.4 GHz preset leaves a 2.4 GHz tuning alone, but
// brings the radio back from 5 GHz, and the other way round.
const BAND_24 = [2400, 2500], BAND_5 = [5150, 5850];
const PRESETS = {
  scan: { decoder: 'off', band: 'wifi', widest: true, in: BAND_24, home: 2442 },
  scan5: { decoder: 'off', band: 'wifi', occ: 'wifi5', widest: true, in: BAND_5, home: 5210, needs5: true },   // 5210: channels 36 to 48 in an 80 MHz span
  ble: { decoder: 'ble-adv', band: 'ble', in: BAND_24, home: 2442 },
  z154: { decoder: 'ieee802154', band: 'z154', in: BAND_24, home: 2442 },
  wifi: { decoder: 'wifi-dsss', band: 'wifi', in: BAND_24, home: 2442 },
  wifi5: { decoder: 'wifi-ofdm', band: 'wifi', occ: 'wifi5', in: BAND_5, home: 5180, needs5: true },
};
const at5GHz = () => Number($('#freq').value) >= 4900;
const presetFor = decoder => decoder === 'off' ? (at5GHz() ? 'scan5' : 'scan')
  : decoder === 'wifi-ofdm' ? (at5GHz() ? 'wifi5' : 'wifi')
  : ({ 'ble-adv': 'ble', 'ieee802154': 'z154', 'wifi-dsss': 'wifi' })[decoder] || 'scan';
const presetButtons = [...document.querySelectorAll('.preset')];
const markPreset = name => { for (const b of presetButtons) b.setAttribute('aria-pressed', String(b.dataset.preset === name)); };

// Which family is connected, for everything that depends on where a chip can receive.
// Recordings are not retuned, so they make no claim; the simulator simulates an S3.
const boardFamily = () => session.connected && !session.replay ? session.radio?.family ?? null : null;

/** The 5 GHz presets and channel list are offered only to a board that receives there. */
function updateBand() {
  const family = boardFamily(), has5 = supports5GHz(family);
  const why = has5 ? '' : family ? `The ${session.radio.deviceName || family} does not receive 5 GHz. An ESP32-C5 does.` : 'Needs a board that receives 5 GHz (the ESP32-C5). Connect one to use this.';
  for (const b of presetButtons) if (PRESETS[b.dataset.preset]?.needs5) {
    b.disabled = !has5;
    b.title = has5 ? (b.dataset.preset === 'scan5' ? 'Decoder off, widest span over channels 36 to 48, Wi-Fi overlay and 5 GHz occupancy' : 'OFDM airtime decoder stepping the 5 GHz channels, Wi-Fi overlay and 5 GHz occupancy') : why;
  }
  for (const g of $('#chanJump').querySelectorAll('optgroup[data-band5]')) { g.disabled = !has5; g.label = has5 ? 'Wi‑Fi 5 GHz' : 'Wi‑Fi 5 GHz (needs an ESP32-C5)'; }

  // Tuned somewhere this chip was not seen to receive: say so, since the firmware will not.
  const mhz = Number($('#freq').value), ok = family ? receives(family, mhz) : null, note = $('#tuneRange');
  note.hidden = ok !== false;
  if (ok === false) note.textContent = `${mhz} MHz is outside where the ${session.radio.deviceName || family} has been measured to receive (${rangeText(family)}). The firmware accepts any frequency and cannot tell whether it locked, so what you see here may be noise only.`;
  if (!held) markPreset(presetFor($('#decDecoder').value));
}
$('#freq').addEventListener('change', updateBand);
setInterval(updateBand, 1000);       // the decoder's hop moves the frequency without an event

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  if (p.needs5 && !supports5GHz(boardFamily())) return;
  $('#bands').value = p.band;
  $('#occband').value = p.occ || p.band; occupancy.reset();
  const now = Number($('#freq').value);
  if (now < p.in[0] || now > p.in[1]) tuneTo(p.home);
  if (p.widest) {
    const rate = $('#rate'), top = String(Math.max(...[...rate.options].map(o => Number(o.value))));
    if (rate.value !== top) { rate.value = top; rate.dispatchEvent(new Event('change')); }
  }
  if ($('#decDecoder').value !== p.decoder) { $('#decDecoder').value = p.decoder; $('#decDecoder').dispatchEvent(new Event('change')); }
  markPreset(name);
  savedSettings?.save();                    // the overlay and band were set without firing events
  log(`[preset] ${name}`);
}
for (const b of presetButtons) b.addEventListener('click', () => applyPreset(b.dataset.preset));

// ---- "the decoder is tuning for you" ----
// Auto tune + hop and Optimize rate overwrite the frequency and span on a live
// board. Say so next to those controls and lock them, instead of letting the
// values change under the user's hands.
function updateTakeover() {
  const dec = $('#decDecoder').value;
  const live = session.connected && !session.simulated && !session.replay;
  const hopping = live && dec !== 'off' && $('#decAuto').checked;
  const rateLocked = live && dec !== 'off' && $('#decOptRate').checked;
  for (const id of ['#freq', '#freqDown', '#freqUp', '#chanJump']) $(id).disabled = hopping;
  $('#rate').disabled = rateLocked || $('#rate').dataset.single === '1';
  $('#tuneAuto').hidden = !(hopping || rateLocked);
  $('#tuneAutoText').textContent = [
    hopping && 'It steps across its channels every 3 s, so the frequency is locked.',
    rateLocked && 'The span is held at the lowest rate the decoder can use.',
  ].filter(Boolean).join(' ');
}
$('#decDecoder').addEventListener('change', () => { markPreset(presetFor($('#decDecoder').value)); updateTakeover(); });
$('#decAuto').addEventListener('change', updateTakeover);
$('#decOptRate').addEventListener('change', updateTakeover);
$('#tuneManual').addEventListener('click', () => {
  for (const id of ['#decAuto', '#decOptRate']) if ($(id).checked) { $(id).checked = false; $(id).dispatchEvent(new Event('change')); }
  log('[decode] manual tuning: auto tune + hop and optimize rate are off (tick them in the Packets panel to hand control back)');
});

// ---- theme: dark by default, light on request ----
// The plots read their colours from the CSS variables on every draw, so they
// follow the theme at the next capture without being told.
initTheme($('#themeToggle'));

// ---- the plot area: 1, 2 or 4 windows ----
// Each window shows one view; the choice and the layout are remembered.
const winButtons = [...document.querySelectorAll('[data-layout]')];
const panes = createPanes($('#panes'), $('#viewStore'), {
  key: 'espsdr-web.windows2',
  defaults: ['time', 'iq', 'occ', 'level'], layout: 2,
  onChange: layout => { for (const b of winButtons) b.setAttribute('aria-pressed', String(Number(b.dataset.layout) === layout)); redrawHeld(); requestAnimationFrame(() => { if (!held) refreshSelection(); tracePanel?.redraw(); }); },
});
for (const b of winButtons) b.addEventListener('click', () => panes.setLayout(Number(b.dataset.layout)));

// ---- two workspaces over the same dock ----
// Windows: the general views in 1, 2 or 4 windows. Trace: up to four traced
// packets side by side with the two comparison plots. Traces, the selection
// and the dock carry across; the comparison plots have one canvas each, so
// they move to whichever workspace is showing.
const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* not remembered, still works */ } };
const recall = key => { try { return localStorage.getItem(key); } catch { return null; } };
function setWorkspace(ws) {
  const trace = ws === 'trace';
  $('#wsWindows').setAttribute('aria-selected', String(!trace)); $('#wsWindows').tabIndex = trace ? -1 : 0;
  $('#wsTrace').setAttribute('aria-selected', String(trace)); $('#wsTrace').tabIndex = trace ? 0 : -1;
  $('#panesWrap').hidden = trace; $('#traceSpace').hidden = !trace; $('#winSel').hidden = trace;
  $('#workHint').innerHTML = trace
    ? 'Each trace shows one packet by itself. A trace follows a device\'s newest packet, or stays on one; several traces can be on the same device.'
    : 'Each window shows one view; on <em>Selection</em> a view follows the packet selected in the dock.';
  if (trace) { panes.park(); $('#traceCompare').append(panes.block('level'), panes.block('heard')); }
  else panes.refresh();
  remember('espsdr-web.workspace', trace ? 'trace' : 'windows');
  requestAnimationFrame(() => { tracePanel.redraw(); if (!held) refreshSelection(); redrawHeld(); });
}
$('#wsWindows').addEventListener('click', () => setWorkspace('windows'));
$('#wsTrace').addEventListener('click', () => setWorkspace('trace'));

// ---- the packet dock: Packets and Devices tabs, collapsible ----
function setDockTab(tab) {
  const dev = tab === 'devices';
  $('#dockTabDevices').setAttribute('aria-selected', String(dev)); $('#dockTabDevices').tabIndex = dev ? 0 : -1;
  $('#dockTabPackets').setAttribute('aria-selected', String(!dev)); $('#dockTabPackets').tabIndex = dev ? -1 : 0;
  $('#dockDevices').hidden = !dev; $('#dockPackets').hidden = dev;
  remember('espsdr-web.docktab', dev ? 'devices' : 'packets');
  tracePanel.renderDevices();
}
$('#dockTabPackets').addEventListener('click', () => setDockTab('packets'));
$('#dockTabDevices').addEventListener('click', () => setDockTab('devices'));
function setDockOpen(open) {
  $('#dockBody').hidden = !open;
  $('#dockCollapse').textContent = open ? 'Collapse' : 'Expand'; $('#dockCollapse').setAttribute('aria-expanded', String(open));
  remember('espsdr-web.dock', open ? 'open' : 'closed');
}
$('#dockCollapse').addEventListener('click', () => setDockOpen($('#dockBody').hidden));
setDockTab(recall('espsdr-web.docktab') === 'devices' ? 'devices' : 'packets');
setDockOpen(recall('espsdr-web.dock') !== 'closed');
setWorkspace(recall('espsdr-web.workspace') === 'trace' ? 'trace' : 'windows');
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

// ---- console: commands, pause, interrupt, reset ----
// Commands queue behind the capture in flight (radio.send is exclusive with
// capture), so the reply printed is this command's, not a capture header.
// Returns true when the command went out, which clears the box.
async function sendCommand(cmd) {
  const radio = session.radio;
  if (!radio) { log('(connect a board first)'); return false; }
  if (session.simulated) { log('(simulator: commands are not sent)'); return false; }
  log('→ ' + cmd);
  try {
    const { lines, reapplied } = await radio.send(cmd);
    for (const l of lines) log('← ' + l);
    if (reapplied) log('(the page re-applies its own controls on the next capture)');
    return true;
  } catch (e) { log(e.code === 'INTERRUPTED' ? `(${cmd}: abandoned by Interrupt, no reply)` : '⚠ ' + e.message); return false; }
}

// Header of the downloaded console log: enough to read the file on its own.
function describeSession() {
  const radio = session.radio;
  return [
    `espsdr-web v${VERSION} console log`,
    `saved: ${new Date().toISOString()}`,
    `browser: ${navigator.userAgent}`,
    `source: ${!session.connected ? 'not connected' : session.replay ? 'recording' : session.simulated ? 'simulator' : 'board'} (${$('#status').textContent})`,
    ...(radio?.identity ? [`firmware: ${radio.identity}`] : []),
    `captures: ${session.paused ? 'paused' : 'running'}`,
    `settings: ${JSON.stringify(settings())}`,
  ];
}

function setPaused(paused, quiet = false) {
  if (session.paused === paused) return;
  session.paused = paused;
  $('#capPause').textContent = paused ? 'Resume captures' : 'Pause captures';
  $('#capPause').setAttribute('aria-pressed', String(paused));
  if (!quiet) log(paused ? '[link] captures paused: the connection stays open and the link is quiet' : '[link] captures resumed');
}
$('#capPause').addEventListener('click', () => setPaused(!session.paused));

const liveBoard = () => session.connected && !session.simulated && !session.replay;
async function linkLost(radio, e) {
  if (!radio.failed) return false;
  await stop(true); setStatus('Disconnected: ' + e.message, false);
  return true;
}

// ---- hardware self-test (Diagnostics tab) ----
// The page's loop is paused while the test owns the radio, except for the one
// step that measures the loop itself. Afterwards the board's limits are read
// again (the test resets it) and captures carry on with the page's settings.
selfTest = initSelfTest({
  log, session,
  run: async (options, progress, cancelled) => {
    const radio = session.radio, wasPaused = session.paused;
    setPaused(true, true);
    try {
      return await runSelfTest({
        radio, session, settings, options, progress, cancelled, version: VERSION,
        pageRate: async seconds => {
          const from = captureSeq, t0 = performance.now();
          setPaused(false, true); await new Promise(r => setTimeout(r, seconds * 1000)); setPaused(true, true);
          return { captures: captureSeq - from, seconds: +((performance.now() - t0) / 1000).toFixed(2), decoder: $('#decDecoder').value, windows: panes.layout };
        },
      });
    } finally {
      if (radio.failed) await linkLost(radio, radio.failed);
      else if (session.radio === radio) { board.refresh(); renderQuick(); setPaused(wasPaused, true); }
    }
  },
});

// Interrupt: the soft way out of a stuck exchange. Leaves captures paused, the
// way an interrupted program leaves you at a prompt.
$('#linkInterrupt').addEventListener('click', async () => {
  const radio = session.radio;
  if (!radio) return;
  const wasPaused = session.paused;
  setPaused(true, true);
  if (!liveBoard()) { log('[link] interrupt: captures paused (the simulator and recordings have no link to resync)'); return; }
  log('[link] interrupt: abandoning the exchange in flight and resyncing…');
  try {
    await radio.interrupt();
    log(`[link] resynced. Captures ${wasPaused ? 'stay' : 'are'} paused; send commands, then Resume captures.`);
  } catch (e) {
    log('⚠ [link] interrupt failed: ' + e.message);
    if (!(await linkLost(radio, e))) log('[link] the firmware is not answering; try Reset board');
  }
});

// Reset: the hard way. Reboots the chip, then starts over as after Connect.
$('#boardReset').addEventListener('click', async () => {
  const radio = session.radio;
  if (!radio || !liveBoard()) return;
  setPaused(true, true);
  log('[link] reset: rebooting the board through the serial control lines…');
  try {
    const info = await radio.reset();
    applyLimits(info);
    board.refresh(); renderQuick();
    log(`[link] board is back: ${info.identity}`);
    setPaused(false, true); log('[link] captures resumed');
  } catch (e) {
    log('⚠ [link] reset failed: ' + e.message);
    if (await linkLost(radio, e)) log('[link] the port went away with the reboot; click Connect board again');
  }
});

// ---- waterfall: how much of the window it gets, and how thick a capture is ----
// A capture is one row. Seeing more of it is either more room (tall / only) or
// thicker rows; seeing further back is thinner rows and more room.
let cadence = null, lastCapT = null;          // smoothed seconds between captures
function noteCadence(t) {
  if (lastCapT != null && t > lastCapT) { const dt = Math.min(5, t - lastCapT); cadence = cadence == null ? dt : cadence * 0.9 + dt * 0.1; }
  lastCapT = t;
}
function renderWaterfallInfo() {
  const rows = waterfall.rows, el = $('#wfreadout');
  if (!session.connected || !cadence || $('#waterfall').clientHeight < 4) { el.textContent = ''; return; }
  const secs = rows * cadence;
  el.textContent = `waterfall: ${rows} captures on screen, about ${secs >= 90 ? (secs / 60).toFixed(1) + ' min' : Math.round(secs) + ' s'} of history at ${(1 / cadence).toFixed(1)} captures/s`;
}
function applyWaterfall() {
  const wrap = $('#waterfall').closest('.specwrap');
  wrap.dataset.wf = $('#wfSize').value; wrap.dataset.size = $('#specSize').value;
  waterfall.rowPx = Number($('#wfRow').value) || 1;
  renderWaterfallInfo(); redrawHeld();
}
$('#wfSize').addEventListener('change', applyWaterfall);
$('#wfRow').addEventListener('change', applyWaterfall);
$('#specSize').addEventListener('change', applyWaterfall);
applyWaterfall();
setInterval(renderWaterfallInfo, 1000);

// ---- quick commands: read-only queries the connected firmware says it answers ----
function renderQuick() {
  const radio = session.radio, bar = $('#quickCmds');
  const caps = liveBoard() && radio ? radio.caps || [] : null;
  const cmds = !caps ? [] : ['INFO', 'CAPS', ...(caps.includes('RXLIMITS') ? ['LIMITS?'] : []), ...(caps.includes('GAIN') ? ['GAIN?'] : []), ...(caps.includes('GPIO') ? ['GPIO?'] : [])];
  bar.hidden = !cmds.length;
  bar.replaceChildren(...cmds.map(c => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'small'; b.textContent = c;
    b.addEventListener('click', () => sendCommand(c));
    return b;
  }));
}

// ---- link health: what has gone wrong on the serial link since Connect ----
function renderHealth() {
  const radio = session.radio, el = $('#linkHealth');
  if (!session.connected || !radio) { el.textContent = 'link: not connected'; return; }
  if (!liveBoard()) { el.textContent = `link: ${session.replay ? 'recording' : 'simulator'} (no serial link)${session.paused ? ' · captures paused' : ''}`; return; }
  const h = radio.health || {}, n = (k, one, many = one + 's') => `${h[k] || 0} ${h[k] === 1 ? one : many}`;
  const ago = h.lastErrorAt ? Math.round((Date.now() - h.lastErrorAt) / 1000) : null;
  el.textContent = [
    `link: ${session.paused ? 'captures paused' : 'capturing'}`,
    n('timeouts', 'timeout'), n('damaged', 'damaged capture'), n('resyncs', 'resync'), n('interrupts', 'interrupt'), n('resets', 'reset'),
    h.lastError ? `last error ${ago < 90 ? ago + ' s' : Math.round(ago / 60) + ' min'} ago: ${h.lastError}` : 'no errors',
  ].join(' · ');
}
setInterval(renderHealth, 1000);

// ---- settings tabs: Advanced / Recording options / Board / Settings / Diagnostics ----
for (const list of document.querySelectorAll('.stabs')) {
  const stabs = [...list.querySelectorAll('.stab')];
  const pick = tab => {
    for (const t of stabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1;
      document.getElementById(t.dataset.panel).hidden = !on;
    }
  };
  stabs.forEach((t, i) => {
    t.addEventListener('click', () => pick(t));
    t.addEventListener('keydown', e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = stabs[(i + (e.key === 'ArrowRight' ? 1 : stabs.length - 1)) % stabs.length];
      pick(next); next.focus();
    });
  });
}

// Remembered settings are applied last, once every control has its listeners.
savedSettings = initSettings({ log, version: VERSION });

// Browser capability hint
if (!navigator.serial) $('#nowebserial').hidden = false;

setStatus('Not connected', false);
log('Ready. Click "Try simulator" for the simulator, "Open recording…" for a .sigmf file, or "Connect board" with a board running ESP-SDR burst firmware (XIAO ESP32-S3 is the tested default; C5 and C3 also work).');
