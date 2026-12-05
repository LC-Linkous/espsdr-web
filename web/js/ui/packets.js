'use strict';

/*
 * packets.js — the Decoder panel: decoder choice, the auto tune/hop control,
 * the live counters, the packet table (text filter, click a row for its
 * fields and bytes), and export (JSON by default, pcap as a choice). Decoding itself runs in the Web Worker (js/decode/worker.js);
 * this module owns the worker and never blocks the capture loop: if a frame
 * arrives while the worker is busy, only the newest waiting frame is kept.
 */

import { $ } from '../plot/dom.js';
import { Cal } from '../plot/cal.js';
import { toJson, toPcap } from '../decode/export.js';
import { ADV_CHANNELS } from '../decode/ble.js';
import { Z154_CHANNELS } from '../decode/ieee802154.js';
import { WIFI_CHANNELS } from '../decode/ieee80211.js';

// Channel plan each decoder hops across in auto mode. A decoder with no entry
// (or whose signal fills the whole span) is left on whatever the user tuned.
const HOP_CHANNELS = { 'ble-adv': ADV_CHANNELS, 'ieee802154': Z154_CHANNELS, 'wifi-dsss': WIFI_CHANNELS, 'wifi-ofdm': WIFI_CHANNELS };

// How far above the channel to tune, to keep the chip's DC spike out of a
// narrow signal. Wide OFDM is the exception: it leaves its DC subcarrier null,
// so it tunes dead-centre and the spike lands on an unused bin.
const HOP_OFFSET = { 'wifi-ofdm': 0 }, HOP_OFFSET_DEFAULT = 2;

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
const DECODER_RATE = {
  'ble-adv': { unit: 4e6 },
  'ieee802154': { unit: 4e6 },
  'wifi-dsss': { min: 16e6 },
  'wifi-ofdm': { unit: 20e6 },   // 20 MHz channel → a clean 20 MS/s baseband (20/40/80)
};

export function preferredRate(decoder, rates) {
  const cfg = DECODER_RATE[decoder];
  if (!cfg || !rates || !rates.length) return null;
  const ok = rates.filter(r => cfg.unit ? r % cfg.unit === 0 : r >= cfg.min).sort((a, b) => a - b);
  return ok.length ? ok[0] : null;
}

export function initPackets({ log, session, setFrequency, setRate, rates = () => [], onResult = () => {} }) {
  // RSSI is a relative dBFS level; Cal shows it as dBm when calibrated.
  const fmtLevel = v => Cal.format(v);
  const ui = {
    decoder: $('#decDecoder'), auto: $('#decAuto'), optRate: $('#decOptRate'), counters: $('#decCounters'),
    body: $('#pktBody'), empty: $('#pktEmpty'),
    filter: $('#pktFilter'), shown: $('#pktShown'),
    clear: $('#pktClear'), format: $('#pktFormat'), export: $('#pktExport'), pause: $('#pktPause'),
  };
  const state = {
    decoder: 'off', packets: [], shown: 0, paused: false,
    bursts: 0, detections: 0, valid: 0, crcFails: 0, truncated: 0,
    busy: false, pending: null, seq: 0, t0: null,
    hopI: 0, lastHop: 0, airByRate: new Map(), filter: '', open: 0,
  };

  const worker = new Worker(new URL('../decode/worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ev => {
    const m = ev.data;
    if (m.type !== 'result') return;
    state.busy = false;
    if (m.error) log('⚠ decoder: ' + m.error);
    state.detections += m.detections; state.crcFails += m.crcFails;
    for (const p of m.packets) addPacket(p);
    if (state.filter && m.packets.length && !state.paused) shownNote();
    counters();
    onResult({ seq: m.seq, interesting: !!m.interesting });   // for record-on-decode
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
    return dl;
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
    tr.className = p.crcOk ? 'pkt' : 'pkt pkt-bad';
    tr.tabIndex = 0; tr.setAttribute('aria-expanded', 'false');
    tr.addEventListener('click', () => toggleRow(tr, p));
    tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRow(tr, p); } });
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
    const plan = HOP_CHANNELS[state.decoder];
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
    state.lastHop = 0;
    counters();
    log(state.decoder === 'off' ? '[decode] off' : `[decode] ${ui.decoder.selectedOptions[0].textContent}${ui.auto.checked ? ' · auto tune/hop' : ''}`);
    applyRateOpt();
  });
  ui.auto.addEventListener('change', () => { state.lastHop = 0; });
  ui.optRate.addEventListener('change', () => { applyRateOpt(); counters(); });
  ui.pause.addEventListener('click', () => {
    state.paused = !state.paused;
    ui.pause.textContent = state.paused ? 'Resume table' : 'Pause table';
    if (!state.paused) rebuild();     // show what arrived while the table was frozen
  });
  ui.clear.addEventListener('click', () => {
    state.packets = []; state.bursts = 0; state.detections = 0; state.valid = 0;
    state.crcFails = 0; state.truncated = 0; state.t0 = null; state.airByRate.clear();
    state.open = 0; ui.body.replaceChildren(); ui.empty.hidden = false; shownNote(); counters();
  });

  ui.filter.addEventListener('input', () => { state.filter = ui.filter.value.trim().toLowerCase(); rebuild(); });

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
  return { push, refreshHint: counters };
}
