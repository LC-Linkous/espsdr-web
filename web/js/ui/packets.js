'use strict';

/*
 * packets.js — the decoder and the dock's Packets tab: decoder choice, the
 * auto tune/hop control, the live counters, the packet table (text filter;
 * click a row to select it and see its fields and bytes), the selection the
 * "Selection" views follow, and export (JSON by default, pcap as a choice). Decoding itself runs in the Web Worker (js/decode/worker.js);
 * this module owns the worker and never blocks the capture loop: if a frame
 * arrives while the worker is busy, only the newest waiting frame is kept.
 */

import { $ } from '../plot/dom.js';
import { Cal } from '../plot/cal.js';
import { toJson, toPcap } from '../decode/export.js';
import { ADV_CHANNELS } from '../decode/ble.js';
import { Z154_CHANNELS } from '../decode/ieee802154.js';
import { WIFI_CHANNELS } from '../decode/ieee80211.js';
import { WIFI5_CHANNELS } from '../decode/ieee80211g.js';

// Channel plan each decoder hops across in auto mode. A decoder with no entry
// (or whose signal fills the whole span) is left on whatever the user tuned.
const HOP_CHANNELS = { 'ble-adv': ADV_CHANNELS, 'ieee802154': Z154_CHANNELS, 'wifi-dsss': WIFI_CHANNELS, 'wifi-ofdm': WIFI_CHANNELS };
// OFDM exists in both Wi-Fi bands, so its plan follows the band the radio is in:
// tuned at 5 GHz it steps the 5 GHz channels, otherwise 1 / 6 / 11.
export const hopPlan = (decoder, mhz) => decoder === 'wifi-ofdm' && mhz >= 4900 ? WIFI5_CHANNELS : HOP_CHANNELS[decoder];

// Said on screen while a decoder is on: what it can and cannot read.
const DECODER_NOTE = {
  'wifi-ofdm': 'Reads the legacy header that every OFDM frame sends on each 20 MHz channel it uses: rate, length and airtime, not the payload. A 40 or 80 MHz frame repeats that header on each of its channels; when the span covers more than one of them, matching copies in a capture are shown as one frame with its width. With a 20 MS/s span (what Optimize rate picks) you see one channel, in the longest window.',
};

// How far above the channel to tune, to keep the chip's DC spike out of a
// narrow signal. Wide OFDM is the exception: it leaves its DC subcarrier null,
// so it tunes dead-centre and the spike lands on an unused bin.
const HOP_OFFSET = { 'wifi-ofdm': 0 }, HOP_OFFSET_DEFAULT = 2;
/** How far off a channel's centre the radio is tuned for a decoder, in MHz (keeps the chip's DC spike out of the channel). */
export const hopOffset = decoder => HOP_OFFSET[decoder] ?? HOP_OFFSET_DEFAULT;

const MAX_KEPT = 5000;     // packets kept for export
const MAX_ROWS = 200;      // rows shown
const HOP_DWELL_MS = 3000; // dwell per channel in auto mode — wall-clock, so it
                           // means the same on hardware (~18 bursts) and sim

// How each decoder prefers its capture rate. `unit`: the rate must be a
// multiple of it (the channelizer decimates by an integer), and the lowest
// such rate gives the longest listen window. `min`: any rate at or above this
// works (the decoder channelizes without decimation), and again the lowest is
// the longest window — used by Wi-Fi, which needs ~20 MHz of span but no exact
// ratio. Either way the toggle picks the lowest qualifying rate (audit item 4).
// `edge`: how far from the edge of the span the channel's centre must stay
// (the same figure each decoder uses to decide a channel is inside the span).
// Because the radio is tuned off the channel's centre (hopOffset), the span
// must reach offset + edge to either side: a rate that is a valid multiple
// but too narrow for that puts the channel out of the span. That was the case
// for BLE and 802.15.4 at 4 MS/s on the ESP32-C5, which decoded nothing there
// until December 2026: the lowest rate that fits is 8 MS/s.
const DECODER_RATE = {
  'ble-adv': { unit: 4e6, edge: 1e6 },
  'ieee802154': { unit: 4e6, edge: 1.2e6 },
  'wifi-dsss': { min: 16e6, edge: 5.5e6 },
  'wifi-ofdm': { unit: 20e6, edge: 8.5e6 },   // 20 MHz channel → a clean 20 MS/s baseband (20/40/80)
};

export function preferredRate(decoder, rates) {
  const cfg = DECODER_RATE[decoder];
  if (!cfg || !rates || !rates.length) return null;
  const reach = (Math.abs(HOP_OFFSET[decoder] ?? HOP_OFFSET_DEFAULT) * 1e6 + cfg.edge) * 2;      // narrowest span that still holds the off-tuned channel
  const ok = rates.filter(r => (cfg.unit ? r % cfg.unit === 0 : r >= cfg.min) && r >= reach).sort((a, b) => a - b);
  return ok.length ? ok[0] : null;
}

const NO_BURSTS = { has: () => false, hold: () => false, release() {}, save() {}, clear() {}, held: () => null };

export function initPackets({ log, session, setFrequency, setRate, rates = () => [], onResult = () => {}, bursts = NO_BURSTS, onPacket = () => {}, onSelect = () => {}, traceOf = () => null, extraActions = () => [] }) {
  // RSSI is a relative dBFS level; Cal shows it as dBm when calibrated.
  const fmtLevel = v => Cal.format(v);
  const ui = {
    decoder: $('#decDecoder'), auto: $('#decAuto'), optRate: $('#decOptRate'), counters: $('#decCounters'),
    body: $('#pktBody'), empty: $('#pktEmpty'),
    filter: $('#pktFilter'), shown: $('#pktShown'),
    clear: $('#pktClear'), format: $('#pktFormat'), export: $('#pktExport'), pause: $('#pktPause'),
    holdNext: $('#pktHoldNext'), note: $('#decNote'), freq: $('#freq'),
    selection: $('#pktSelection'), follow: $('#pktFollow'),
  };
  const state = {
    decoder: 'off', packets: [], shown: 0, paused: false,
    bursts: 0, detections: 0, valid: 0, crcFails: 0, truncated: 0,
    busy: false, pending: null, seq: 0, t0: null,
    hopI: 0, lastHop: 0, airByRate: new Map(), filter: '', open: 0, heldPacket: null, holdNext: false, autoPaused: false,
    selected: null,        // the packet the Selection views stay on; null = follow the newest that passes the filter
  };

  const worker = new Worker(new URL('../decode/worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ev => {
    const m = ev.data;
    if (m.type !== 'result') return;
    state.busy = false;
    if (m.error) log('⚠ decoder: ' + m.error);
    state.detections += m.detections; state.crcFails += m.crcFails;
    for (const p of m.packets) { p.burst = m.seq; addPacket(p); }   // burst: which capture it was decoded from
    if (state.filter && m.packets.length && !state.paused) shownNote();
    counters();
    onResult({ seq: m.seq, interesting: !!m.interesting, packets: m.packets.length });   // record-on-decode, burst memory
    if (state.pending) { const f = state.pending; state.pending = null; submit(f); }
  };

  function submit(frame) {
    state.busy = true;
    worker.postMessage({ type: 'frame', seq: frame.seq, iq: frame.iq, rateHz: frame.rateHz, centerHz: frame.centerHz, t: frame.t }, [frame.iq.buffer]);
  }

  /** The capture loop hands every frame here; iq's buffer is taken over. */
  function push(cap) {
    if (state.decoder === 'off') return;
    state.bursts++;
    hopTick();
    const frame = { seq: cap.seq, iq: cap.iq, rateHz: cap.rate, centerHz: cap.frequency * 1e6, t: cap.t ?? Date.now() / 1000 };
    if (state.busy) {
      // newest frame wins; the one it replaces is dropped and will get no
      // decode result, so tell record-on-decode to stop waiting on it.
      if (state.pending) onResult({ seq: state.pending.seq, interesting: false, dropped: true });
      state.pending = frame;
      return;
    }
    submit(frame);
  }

  // ---- table rows ----
  function cellsFor(p) {
    const f = p.fields || {};
    const info = p.truncated ? '(truncated by the end of the burst)'
      : f.summary != null ? f.summary                                     // 802.15.4: MAC/NWK/6LoWPAN summary
      : [f.name && `“${f.name}”`, f.company, f.txPower != null && `${f.txPower} dBm`].filter(Boolean).join(' · ');
    return [
      (p.t - state.t0).toFixed(1) + ' s', String(p.channel ?? ''), p.type || '',
      p.addr || '—',
      p.rssiDbfs != null ? fmtLevel(p.rssiDbfs) : '—',
      p.snrDb != null ? p.snrDb.toFixed(0) : '—',
      info, p.len ?? '', p.crcOk ? '✓' : '✗',
    ];
  }
  const matches = cells => !state.filter || cells.join(' ').toLowerCase().includes(state.filter);

  // Everything the decoder knew about one packet, as label/value pairs:
  // scalars first, then the parsed fields, then the raw bytes.
  const show = v => v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  function detailFor(p) {
    const dl = document.createElement('dl'); dl.className = 'pktfields';
    const add = (k, v) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = show(v); dl.append(dt, dd);
    };
    for (const [k, v] of Object.entries(p)) if (k !== 'fields' && k !== 'raw' && (v == null || typeof v !== 'object')) add(k, v);
    for (const [k, v] of Object.entries(p.fields || {})) add(k, v);
    for (const [k, v] of Object.entries(p)) if (k !== 'fields' && v != null && typeof v === 'object') add(k, v);
    add('bytes', p.raw ? p.raw.replace(/(..)(?=.)/g, '$1 ') : 'none (truncated or CRC failed)');

    // The burst this packet was decoded from: show it in the views, or save its I/Q.
    const wrap = document.createElement('div'), actions = document.createElement('div');
    actions.className = 'pktactions';
    const there = bursts.has(p.burst), isHeld = state.heldPacket === p;
    const button = (text, fn) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'small'; b.textContent = text;
      b.disabled = !there && !isHeld;
      b.addEventListener('click', e => { e.stopPropagation(); fn(); });
      actions.appendChild(b); return b;
    };
    // Tracing: follow this device, or keep this very packet in a trace of its own.
    for (const a of extraActions(p)) { const b = button(a.text, a.run); b.disabled = !!a.disabled; if (a.title) b.title = a.title; }
    if (isHeld) button('Back to live', () => bursts.release());
    else button('Show this burst in the views', () => hold(p));
    button('Save burst I/Q (.sigmf)', () => bursts.save(p.burst, p));
    if (!there && !isHeld) {
      const note = document.createElement('span'); note.className = 'hint';
      note.textContent = 'This burst is no longer in memory; the page keeps the most recent ones that decoded.';
      actions.appendChild(note);
    }
    wrap.append(actions, dl);
    return wrap;
  }

  // ---- holding one packet's burst ----
  // The views freeze on the burst a packet came from, and the table freezes
  // with them so the row stays put. "Hold next packet" does it for the first
  // packet that arrives (and passes the filter), which is the practical way to
  // catch one when the list is moving.
  function setPaused(paused, auto = false) {
    if (state.paused === paused) return;
    state.paused = paused; state.autoPaused = paused && auto;
    ui.pause.textContent = paused ? 'Resume table' : 'Pause table';
    if (!paused) rebuild();           // show what arrived while the table was frozen
  }
  function armHoldNext(on) {
    state.holdNext = on;
    ui.holdNext.setAttribute('aria-pressed', String(on));
    ui.holdNext.textContent = on ? 'Waiting for a packet…' : 'Hold next packet';
  }
  function hold(p) {
    if (!bursts.hold(p.burst, p)) { log('⚠ [hold] that burst is no longer in memory'); return false; }
    state.heldPacket = p;
    setPaused(true, !state.paused);
    rebuild();
    const tr = [...ui.body.children].find(r => r._packet === p);
    if (tr) { toggleRow(tr, p); tr.scrollIntoView({ block: 'nearest' }); }
    return true;
  }
  /** The page calls this when the hold ends (Back to live, Clear, a new session). */
  function released() {
    if (!state.heldPacket) return;
    state.heldPacket = null;
    if (state.autoPaused) setPaused(false); else rebuild();
  }

  // ---- the selection ----
  // One packet the "Selection" views (I/Q scatter, time domain) stay on.
  // Nothing selected means they follow the newest packet that passes the filter.
  const describe = p => [p.type, p.addr && p.addr !== '—' ? p.addr : null, p.channel != null ? `ch ${p.channel}` : null].filter(Boolean).join(' · ');
  function select(p) {
    state.selected = p || null;
    if (p) bursts.keep?.(p.burst);
    ui.selection.textContent = p ? `Selection: ${describe(p)} at ${(p.t - state.t0).toFixed(1)} s` : 'Selection: the newest packet' + (state.filter ? ' that passes the filter' : '');
    ui.selection.classList.toggle('on', !!p);
    ui.follow.hidden = !p;
    for (const r of ui.body.children) if (r._packet) r.classList.toggle('selected', r._packet === state.selected);
    onSelect(state.selected);
  }

  function toggleRow(tr, p) {
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('pkt-detail')) { next.remove(); state.open--; tr.classList.remove('open'); tr.setAttribute('aria-expanded', 'false'); return; }
    const d = document.createElement('tr'); d.className = 'pkt-detail';
    const td = document.createElement('td'); td.colSpan = tr.children.length; td.appendChild(detailFor(p));
    d.appendChild(td); tr.after(d);
    state.open++; tr.classList.add('open'); tr.setAttribute('aria-expanded', 'true');
  }

  function makeRow(p, cells) {
    const tr = document.createElement('tr');
    for (const c of cells) { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); }
    tr.className = (p.crcOk ? 'pkt' : 'pkt pkt-bad') + (state.heldPacket === p ? ' held' : '') + (state.selected === p ? ' selected' : '');
    tr._packet = p;
    const letter = traceOf(p); if (letter) tr.dataset.trace = letter;   // tinted with its trace's colour
    tr.tabIndex = 0; tr.setAttribute('aria-expanded', 'false');
    const pick = () => { const opening = !tr.classList.contains('open'); if (opening) select(p); toggleRow(tr, p); };
    tr.addEventListener('click', pick);
    tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    return tr;
  }

  function shownNote() {
    if (!state.filter) { ui.shown.textContent = ''; return; }
    const n = state.packets.reduce((k, p) => k + (matches(cellsFor(p)) ? 1 : 0), 0);
    ui.shown.textContent = `${n} of ${state.packets.length} match`;
  }

  /** Redraw the table from the kept packets (after a filter change or Resume). */
  function rebuild() {
    const rows = [];
    for (let i = state.packets.length - 1; i >= 0 && rows.length < MAX_ROWS; i--) {
      const p = state.packets[i], cells = cellsFor(p);
      if (matches(cells)) rows.push(makeRow(p, cells));
    }
    state.open = 0;
    ui.body.replaceChildren(...rows);
    ui.empty.hidden = state.packets.length > 0;
    shownNote();
  }

  function addPacket(p) {
    if (p.truncated) state.truncated++; else state.valid++;
    if (p.airtimeUs && p.rateMbps) state.airByRate.set(p.rateMbps, (state.airByRate.get(p.rateMbps) || 0) + p.airtimeUs);
    if (state.t0 == null) state.t0 = p.t;
    state.packets.push(p);
    if (state.packets.length > MAX_KEPT) state.packets.shift();
    const passes = matches(cellsFor(p));
    if (state.holdNext && passes && bursts.has(p.burst)) { armHoldNext(false); hold(p); }
    onPacket(p, passes);                // the device list and traces see every packet; the Selection views only those that pass
    if (state.paused) return;
    ui.empty.hidden = true;
    const cells = cellsFor(p);
    if (!matches(cells)) return;
    ui.body.prepend(makeRow(p, cells));
    while (ui.body.children.length > MAX_ROWS + state.open) {
      if (ui.body.lastChild.classList.contains('pkt-detail')) state.open--;
      ui.body.lastChild.remove();
    }
  }

  function counters() {
    if (state.decoder === 'off') { ui.counters.textContent = ''; ui.counters.classList.remove('warn'); return; }
    let s = `${state.bursts} bursts · ${state.detections} detections · ${state.valid} valid · ${state.truncated} truncated · ${state.crcFails} CRC fail`;
    // Airtime by rate: the point of the OFDM decoder — who is using the air,
    // at what rate. Summed captured airtime per PHY rate, fastest first.
    if (state.decoder === 'wifi-ofdm' && state.airByRate.size) {
      const parts = [...state.airByRate.entries()].sort((a, b) => b[0] - a[0])
        .map(([r, us]) => `${r}M ${us >= 1000 ? (us / 1000).toFixed(1) + ' ms' : us + ' µs'}`);
      s += ` · airtime: ${parts.join(' · ')}`;
    }
    // Inform, don't hide: on a live board with Optimize rate off, a high sample
    // rate means a short listen window and few packets. Say so, with the gain.
    let warn = false;
    if (!ui.optRate.checked && !session.simulated && !session.replay) {
      const cur = Number($('#rate').value) || 0, pref = preferredRate(state.decoder, rates());
      if (pref && cur > pref) { s += ` · low duty at ${cur / 1e6} MS/s — enable Optimize rate for ~${Math.round(cur / pref)}× more on-air`; warn = true; }
    }
    ui.counters.textContent = s;
    ui.counters.classList.toggle('warn', warn);
  }

  // ---- auto tune + hop ----
  // With a real board: step across the active decoder's channel plan every
  // HOP_DWELL_MS (offset +2 MHz so the chip's DC spike stays out of the
  // channel — the channelizer mixes it back to baseband). The channel is
  // recorded per packet. Replay and the simulator are never retuned. The
  // sample rate is handled separately by applyRateOpt, so hopping works at any
  // rate (just with worse duty cycle at high rates).
  function hopTick() {
    const plan = hopPlan(state.decoder, Number(ui.freq.value));
    if (!ui.auto.checked || !plan || session.simulated || session.replay) return;
    const now = performance.now();
    if (state.lastHop && now - state.lastHop < HOP_DWELL_MS) return;
    state.lastHop = now;
    const ch = plan[state.hopI++ % plan.length];
    const offMHz = HOP_OFFSET[state.decoder] ?? HOP_OFFSET_DEFAULT;
    setFrequency(ch.mhz + offMHz);
    log(`[auto] ch ${ch.ch} (${ch.mhz} MHz${offMHz ? `, +${offMHz} MHz off` : ', centred'})`);
  }

  // Optimize the sample rate for the active decoder (audit item 4): a toggle,
  // on by default, that drops a live board to the lowest rate the decoder can
  // use — a longer window per burst, so more packets land in it. Off leaves
  // the rate exactly as the user set it.
  function applyRateOpt() {
    if (!ui.optRate.checked || state.decoder === 'off' || !session.connected || session.simulated || session.replay) return;
    const pref = preferredRate(state.decoder, rates());
    if (pref && setRate(pref)) log(`[decode] rate → ${pref / 1e6} MS/s · ${(16380 / pref * 1e3).toFixed(1)} ms/burst (longer listen window; untick "Optimize rate" to keep your rate)`);
  }

  // ---- controls ----
  ui.decoder.addEventListener('change', () => {
    state.decoder = ui.decoder.value;
    worker.postMessage({ type: 'config', decoder: state.decoder });
    ui.note.textContent = DECODER_NOTE[state.decoder] || ''; ui.note.hidden = !DECODER_NOTE[state.decoder];
    state.lastHop = 0;
    counters();
    log(state.decoder === 'off' ? '[decode] off' : `[decode] ${ui.decoder.selectedOptions[0].textContent}${ui.auto.checked ? ' · auto tune/hop' : ''}`);
    applyRateOpt();
  });
  ui.auto.addEventListener('change', () => { state.lastHop = 0; });
  ui.optRate.addEventListener('change', () => { applyRateOpt(); counters(); });
  ui.pause.addEventListener('click', () => setPaused(!state.paused));
  ui.holdNext.addEventListener('click', () => {
    if (!state.holdNext && state.decoder === 'off') { log('[hold] turn a decoder on first: there are no packets to wait for'); return; }
    if (!state.holdNext && state.heldPacket) bursts.release();   // let go of the current one and wait for another
    armHoldNext(!state.holdNext);
  });
  ui.clear.addEventListener('click', () => {
    state.packets = []; state.bursts = 0; state.detections = 0; state.valid = 0;
    state.crcFails = 0; state.truncated = 0; state.t0 = null; state.airByRate.clear();
    state.open = 0; ui.body.replaceChildren(); ui.empty.hidden = false; shownNote(); counters();
    armHoldNext(false); bursts.release(); bursts.clear(); select(null);
  });
  ui.follow.addEventListener('click', () => select(null));

  const applyFilter = () => { state.filter = ui.filter.value.trim().toLowerCase(); rebuild(); if (!state.selected) select(null); };
  ui.filter.addEventListener('input', applyFilter);
  /** Set the filter text from code (the Devices tab's "show its packets"). */
  function setFilter(text) { ui.filter.value = text; applyFilter(); ui.filter.dispatchEvent(new Event('filterset')); }

  let lastUrl = null;
  ui.export.addEventListener('click', () => {
    if (!state.packets.length) { log('⚠ nothing to export yet'); return; }
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    let blob, name;
    let pcap = ui.format.value === 'pcap';
    if (pcap) {
      // Some decoders (OFDM, which reads only the PHY header) have no MAC bytes
      // to write — fall back to JSON rather than an empty or bogus pcap.
      try { toPcap(state.packets.slice(0, 1), state.decoder); }
      catch { pcap = false; log('[export] no MAC bytes for this decoder — exporting JSON instead of pcap'); }
    }
    if (pcap) {
      const { bytes, skipped } = toPcap(state.packets, state.decoder);
      blob = new Blob([bytes], { type: 'application/vnd.tcpdump.pcap' });
      name = `espsdr-${stamp}.pcap`;
      if (skipped) log(`[export] ${skipped} truncated packet(s) have no bytes and stay out of the pcap`);
    } else {
      blob = new Blob([toJson(state.packets)], { type: 'application/json' });
      name = `espsdr-${stamp}.json`;
    }
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = lastUrl; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    log(`[export] ${name} (${state.packets.length} packets)`);
  });

  counters();
  /** The newest packet for which `ok(p)` holds and whose burst is still in memory, or null. */
  function latestWhere(ok) {
    for (let i = state.packets.length - 1; i >= 0; i--) {
      const p = state.packets[i];
      if (bursts.has(p.burst) && ok(p)) return p;
    }
    return null;
  }
  /** The newest packet that passes the table filter and whose burst is still in memory, or null. */
  const latestMatching = () => latestWhere(p => matches(cellsFor(p)));

  return { push, refreshHint: counters, released, latestMatching, latestWhere, rebuild, select, selected: () => state.selected, setFilter, hold, count: () => state.packets.length, t0: () => state.t0 };
}
