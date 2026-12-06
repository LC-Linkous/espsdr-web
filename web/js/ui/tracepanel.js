// SPDX-License-Identifier: GPL-3.0-only
/**
 * Everything on screen about traces and devices:
 *   the trace cards of the Trace workspace (one packet-only scatter each),
 *   the trace chips in the dock and the legend above the waterfall,
 *   the dock's Devices tab, and the two comparison plots.
 * The models are in traces.js and devices.js; this file only draws them and
 * turns clicks into changes.
 */
import { $, cssVar, fit } from '../plot/dom.js';
import { Cal } from '../plot/cal.js';
import { IqView } from '../plot/iq.js';
import { LevelView, HeardView } from '../plot/tracesview.js';
import { DeviceBook, deviceKey } from './devices.js';
import { packetSamples } from './constellation.js';

// One colour and one dash pattern per letter, so traces can be told apart
// without relying on colour alone. Mid-tones that read on both themes.
export const TRACE_STYLE = {
  A: { color: '#3b82f6', dash: [] },
  B: { color: '#f59e0b', dash: [7, 3] },
  C: { color: '#10b981', dash: [2, 3] },
  D: { color: '#d946ef', dash: [9, 3, 2, 3] },
};

const ago = s => s == null ? '—' : s < 1.5 ? 'just now' : s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${(s / 60).toFixed(1)} min ago` : `${(s / 3600).toFixed(1)} h ago`;
const gapText = s => s == null ? '—' : s < 1 ? `${Math.round(s * 1000)} ms` : s < 90 ? `${s.toFixed(1)} s` : `${(s / 60).toFixed(1)} min`;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const short = key => key.length > 20 ? key.slice(0, 19) + '…' : key;

function chip(letter) {
  const c = el('span', 'tracekey', letter);
  c.style.background = TRACE_STYLE[letter].color; c.dataset.trace = letter;
  return c;
}

/** The magnitude of a packet's samples as a small filled trace: its envelope. */
function drawEnvelope(canvas, iq, color) {
  const ctx = canvas.getContext('2d'), { W, H } = fit(canvas, ctx);
  ctx.clearRect(0, 0, W, H);
  const n = iq.length / 2; if (!n) return;
  ctx.fillStyle = color; ctx.globalAlpha = 0.85;
  for (let x = 0; x < W; x++) {
    const a = Math.floor(x / W * n), b = Math.max(a + 1, Math.floor((x + 1) / W * n));
    let m = 0; for (let k = a; k < b; k++) m = Math.max(m, Math.hypot(iq[2 * k], iq[2 * k + 1]));
    const h = Math.min(H, m / 1.25 * H);
    ctx.fillRect(x, H - h, 1, h);
  }
  ctx.globalAlpha = 1;
}

/**
 * @param o.book, o.traces   the models
 * @param o.hold(packet, frame), o.save(packet, frame)   freeze the views on / save a traced packet's burst
 * @param o.tick(packet, letter, lane)                   mark a packet's capture on the waterfall
 * @param o.filter(), o.setFilter(text)                  the dock's filter text
 * @param o.rebuildPackets()                             redraw the packet table (its rows are tinted by trace)
 * @param o.frameOf(packet)                              the burst a packet came from, if still in memory
 * @param o.t0()                                         time of the first packet, for "at 12.3 s"
 */
export function initTracePanel(o) {
  const { book, traces, log } = o;
  const ui = { cols: $('#traceCols'), chips: $('#traceChips'), legend: $('#traceLegend'), devBody: $('#devBody'), devEmpty: $('#devEmpty'), devPanel: $('#dockDevices'), window: $('#cmpWindow') };
  const level = new LevelView($('#levelView'), t => { $('#levelreadout').textContent = t; });
  const heard = new HeardView($('#heardView'), t => { $('#heardreadout').textContent = t ? t + '. Gaps are captures that missed the device, not silence.' : ''; });
  const cards = new Map();            // trace id -> { root, iq, env, read, heard, mode }
  const now = () => Date.now() / 1000;
  const label = t => `${t.id} ${short(t.key)}`;

  // ---- changes ----
  function changed(what) {
    renderCards(); renderChips(); renderDevices(); drawCompare(); o.rebuildPackets();
    if (what) log(what);
  }
  /** Follow a device: its newest packet, starting from the last one heard if its burst is still around. */
  function traceDevice(key, packet = null) {
    if (traces.full) { log('[trace] all four traces are in use: remove one first'); return null; }
    const t = traces.add(key, { packet, frame: packet ? o.frameOf(packet) : null });
    changed(`[trace] ${t.id} follows ${key}`);
    return t;
  }
  /** Keep one packet: a trace that stays on it. This is how several packets of one device sit side by side. */
  function tracePacket(p, frame = o.frameOf(p)) {
    if (traces.full) { log('[trace] all four traces are in use: remove one first'); return null; }
    if (!frame) { log('⚠ [trace] that packet\'s burst is no longer in memory'); return null; }
    const t = traces.add(deviceKey(p), { packet: p, frame, pinned: true });
    o.tick(p, t.id, traces.forDevice(t.key).indexOf(t));
    changed(`[trace] ${t.id} keeps one packet of ${t.key}`);
    return t;
  }
  function untrace(id) { if (traces.remove(id)) changed(`[trace] ${id} removed`); }

  // ---- trace cards (Trace workspace) ----
  function renderCards() {
    cards.clear();
    const list = traces.list();
    if (!list.length) {
      const empty = el('div', 'traceempty');
      empty.append(el('p', 'emptytitle', 'No traces yet'),
        el('p', null, 'Open the dock\'s Devices tab and press Trace on a device to follow its newest packet here. To compare several packets of one device, open a packet in the Packets tab and press "Keep this packet in a trace", or use "Keep this one too" on a trace. Up to four at once.'));
      ui.cols.replaceChildren(empty); ui.cols.dataset.count = 0; return;
    }
    ui.cols.dataset.count = list.length;
    ui.cols.replaceChildren(...list.map(t => {
      const style = TRACE_STYLE[t.id], root = el('section', 'tracecard'); root.dataset.trace = t.id; root.style.setProperty('--trace', style.color);
      const head = el('div', 'tracehead'), who = el('span', 'tracewho', t.key); who.title = t.key;
      const rm = el('button', 'small', 'Remove'); rm.type = 'button'; rm.title = `Stop trace ${t.id}`; rm.addEventListener('click', () => untrace(t.id));
      head.append(chip(t.id), who, rm);
      const tools = el('div', 'tracetools');
      const mode = el('button', 'small'); mode.type = 'button';
      mode.addEventListener('click', () => { if (t.mode === 'pinned') traces.follow(t.id); else if (!traces.pin(t.id).packet) { log('[trace] nothing to stay on yet: no packet from this device so far'); return; } changed(`[trace] ${t.id} ${t.mode === 'pinned' ? 'stays on this packet' : 'follows the newest packet'}`); });
      const more = el('button', 'small', 'Keep this one too'); more.type = 'button';
      more.title = 'Keep this packet in a trace of its own, while this trace carries on. Use it to put several packets of one device side by side.';
      more.addEventListener('click', () => { if (t.packet) tracePacket(t.packet, t.frame); });
      const hold = el('button', 'small', 'Hold'); hold.type = 'button'; hold.title = 'Freeze the spectrum on the capture this packet came from';
      hold.addEventListener('click', () => { if (t.packet && t.frame) o.hold(t.packet, t.frame); });
      const save = el('button', 'small', 'Save I/Q'); save.type = 'button'; save.title = 'Save the capture this packet came from as a SigMF archive';
      save.addEventListener('click', () => { if (t.packet && t.frame) o.save(t.packet, t.frame); });
      tools.append(mode, more, hold, save);
      const iqc = el('canvas', 'traceiq'), env = el('canvas', 'traceenv');
      env.title = 'Envelope: the size of this packet\'s samples, in time order';
      const read = el('div', 'traceread spechint'), heardEl = el('div', 'traceheard');
      root.append(head, tools, iqc, env, read, heardEl);
      cards.set(t.id, { root, iq: new IqView(iqc), env, read, heard: heardEl, mode, buttons: [more, hold, save] });
      return root;
    }));
    for (const t of list) drawCard(t);
  }

  function drawCard(t) {
    const c = cards.get(t.id); if (!c) return;
    c.mode.textContent = t.mode === 'pinned' ? 'Follow newest' : 'Stay on this packet';
    c.mode.title = t.mode === 'pinned' ? 'This trace stays on one packet. Press to follow the device\'s newest packet again.' : 'This trace moves to each new packet from the device. Press to stay on the one shown.';
    c.root.dataset.mode = t.mode;
    const p = t.packet, has = !!(p && t.frame);
    for (const b of c.buttons) b.disabled = !has;
    updateHeard(t);
    if (c.root.offsetParent === null) return;                 // workspace not on screen: nothing to paint
    const r = has ? packetSamples(t.frame, p) : null;
    c.iq.draw(r ? r.iq : new Float32Array(0));
    drawEnvelope(c.env, r ? r.iq : new Float32Array(0), TRACE_STYLE[t.id].color);
    if (!p) { c.read.textContent = 'Waiting for a packet from this device.'; return; }
    const t0 = o.t0();
    c.read.textContent = [
      p.type, p.channel != null && `ch ${p.channel}`, p.rssiDbfs != null && Cal.format(p.rssiDbfs), p.snrDb != null && `SNR ${p.snrDb.toFixed(0)} dB`,
      p.len != null && `${p.len} bytes`, p.crcOk ? 'CRC ok' : (p.truncated ? 'truncated' : 'CRC failed'),
      `capture #${p.burst}` + (t0 != null ? ` at ${(p.t - t0).toFixed(1)} s` : ''),
      r ? `${r.kept} samples on ${r.mhz} MHz` : 'no samples: the burst is gone',
    ].filter(Boolean).join(' · ');
  }
  function updateHeard(t) {
    const c = cards.get(t.id), d = book.get(t.key); if (!c) return;
    const mode = t.mode === 'pinned' ? 'One packet, kept' : 'Newest packet';
    c.heard.textContent = `${mode} · device last heard ${d ? ago(now() - d.last) : 'not yet'}` + (d ? ` · ${d.count} packets` : '');
  }

  // ---- chips in the dock, legend above the waterfall ----
  function renderChips() {
    const list = traces.list();
    ui.chips.replaceChildren(...list.map(t => {
      const b = el('button', 'tracechip'); b.type = 'button'; b.title = `Trace ${t.id}: ${t.key} (${t.mode === 'pinned' ? 'one packet, kept' : 'newest packet'}). Press to remove.`;
      b.append(chip(t.id), el('span', null, `${short(t.key)}${t.mode === 'pinned' ? ' · kept' : ''}`), el('span', 'x', '×'));
      b.setAttribute('aria-label', `Remove trace ${label(t)}`);
      b.addEventListener('click', () => untrace(t.id));
      return b;
    }));
    ui.legend.replaceChildren(...(list.length ? [el('span', 'hint', 'Ticks at the waterfall\'s left edge:'), ...traces.deviceKeys().map(k => { const s = el('span', 'legenditem'); s.append(chip(traces.letterOf(k)), el('span', null, short(k))); return s; })] : []));
  }

  // ---- Devices tab ----
  // Rows are kept and updated in place, and stay in the order devices were
  // first heard (traced ones first). Rebuilding or re-sorting the table a few
  // times a second would move buttons out from under the pointer mid-click.
  const devRows = new Map();          // device key -> { tr, cells…, spark, btn, chips, letters }
  function drawSpark(c, d) {
    const ctx = c.getContext('2d'), pts = d.hist.slice(-60).filter(h => h.rssi != null);
    ctx.clearRect(0, 0, c.width, c.height);
    if (pts.length < 2) return;
    let lo = Infinity, hi = -Infinity; for (const p of pts) { if (p.rssi < lo) lo = p.rssi; if (p.rssi > hi) hi = p.rssi; }
    if (hi - lo < 6) { const m = (hi + lo) / 2; lo = m - 3; hi = m + 3; }
    const letter = traces.letterOf(d.key);
    ctx.strokeStyle = letter ? TRACE_STYLE[letter].color : cssVar('--muted'); ctx.lineWidth = 1.5; ctx.beginPath();
    pts.forEach((p, i) => { const x = 1 + i / (pts.length - 1) * 138, y = 2 + (hi - p.rssi) / (hi - lo) * 16; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke();
  }
  function makeDevRow(d) {
    const tr = el('tr'), cell = (...kids) => { const td = el('td'); td.append(...kids); tr.appendChild(td); return td; };
    const chips = el('span', 'devchips'), btn = el('button', 'small', 'Trace'); btn.type = 'button';
    btn.addEventListener('click', () => traceDevice(d.key, o.latestOf(d.key)));
    cell(chips, btn);
    const show = el('button', 'linklike', d.key); show.type = 'button'; show.title = 'Show only this device\'s packets';
    show.addEventListener('click', () => o.showPackets(d.addr || d.key));
    cell(show);
    const r = { tr, chips, btn, letters: null, name: cell(''), kind: cell(''), count: cell(''), heard: cell(''), gap: cell(''), chans: cell(''), level: cell(''), spark: el('canvas', 'devspark'), seen: -1 };
    r.spark.width = 140; r.spark.height = 20; cell(r.spark);
    return r;
  }
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  function renderDevices() {
    if (ui.devPanel.hidden) return;
    const f = o.filter().trim().toLowerCase(), t = now();
    ui.devEmpty.hidden = book.size > 0;
    if (!book.size && devRows.size) { devRows.clear(); ui.devBody.replaceChildren(); return; }
    const all = [...book.devices.values()].filter(d => !f || `${d.key} ${d.name || ''} ${d.kind} ${[...d.channels].join(' ')}`.toLowerCase().includes(f));
    const list = [...all.filter(d => traces.letterOf(d.key)), ...all.filter(d => !traces.letterOf(d.key))].slice(0, 150);
    const full = traces.full;
    list.forEach((d, i) => {
      let r = devRows.get(d.key); if (!r) { r = makeDevRow(d); devRows.set(d.key, r); }
      const mine = traces.forDevice(d.key), letters = mine.map(m => m.id).join('');
      if (r.letters !== letters) {
        r.letters = letters; r.chips.replaceChildren(...mine.map(m => chip(m.id)));
        if (mine.length) r.tr.dataset.trace = mine[0].id; else delete r.tr.dataset.trace;
        r.seen = -1;                                        // the sparkline takes the trace's colour
      }
      if (r.btn.disabled !== full) r.btn.disabled = full;
      r.btn.title = full ? 'All four traces are in use' : mine.length ? 'Add another trace on this device' : 'Follow this device\'s newest packet';
      setText(r.name, d.name || '—'); setText(r.kind, d.kind || '—'); setText(r.count, String(d.count)); setText(r.heard, ago(t - d.last));
      if (r.seen !== d.count) {                              // only when a packet arrived
        r.seen = d.count;
        setText(r.gap, gapText(DeviceBook.interval(d))); setText(r.chans, [...d.channels].sort((a, b) => a - b).join(' '));
        setText(r.level, d.rssi != null ? Cal.format(d.rssi) : '—'); drawSpark(r.spark, d);
      }
      if (ui.devBody.children[i] !== r.tr) ui.devBody.insertBefore(r.tr, ui.devBody.children[i] || null);   // moves only when the order really changed
    });
    while (ui.devBody.children.length > list.length) ui.devBody.lastChild.remove();
    for (const k of devRows.keys()) if (!book.get(k)) devRows.delete(k);
  }

  // ---- the two comparison plots ----
  function drawCompare() {
    const windowS = Number(ui.window.value) || 120, t = now();
    const series = traces.deviceKeys().map(k => {
      const letter = traces.letterOf(k), d = book.get(k);
      return { label: letter, color: TRACE_STYLE[letter].color, dash: TRACE_STYLE[letter].dash,
        points: (d ? d.hist : []).map(h => ({ t: h.t, rssi: h.rssi == null ? null : Cal.toDisplay(h.rssi) })) };
    });
    if ($('#levelView').offsetParent !== null) level.draw({ series, now: t, windowS, unit: Cal.unit() });
    if ($('#heardView').offsetParent !== null) heard.draw({ series, now: t, windowS });
  }

  // ---- packets arriving ----
  let dirty = false;
  function onPacket(p) {
    const d = book.add(p), frame = o.frameOf(p);
    const moved = frame ? traces.onPacket(d.key, p, frame) : [];
    const letter = traces.letterOf(d.key);
    if (letter) o.tick(p, letter, 0);
    for (const t of moved) drawCard(t);
    dirty = true;
  }
  // Tables and plots repaint a few times a second at most, however fast packets arrive.
  setInterval(() => { if (dirty) { dirty = false; renderDevices(); drawCompare(); } }, 300);
  setInterval(() => { for (const t of traces.list()) updateHeard(t); renderDevices(); drawCompare(); }, 1000);
  ui.window.addEventListener('change', drawCompare);
  window.addEventListener('resize', () => { for (const t of traces.list()) drawCard(t); drawCompare(); });

  /** Buttons for a packet's row in the Packets tab. */
  function actionsFor(p) {
    const key = deviceKey(p), has = !!o.frameOf(p);
    return [
      { text: 'Trace this device', run: () => traceDevice(key, has ? p : null), disabled: traces.full, title: 'Follow the newest packet from this device in a trace' },
      { text: 'Keep this packet in a trace', run: () => tracePacket(p), disabled: traces.full || !has, title: 'A trace that stays on this one packet. Keep several to compare packets of one device.' },
    ];
  }

  function redraw() { for (const t of traces.list()) drawCard(t); renderDevices(); drawCompare(); }
  function clear() { book.clear(); devRows.clear(); ui.devBody.replaceChildren(); renderDevices(); drawCompare(); }
  renderCards(); renderChips(); renderDevices();
  return { onPacket, actionsFor, redraw, clear, renderDevices, letterOf: p => traces.letterOf(deviceKey(p)), traceDevice, tracePacket, untrace };
}
