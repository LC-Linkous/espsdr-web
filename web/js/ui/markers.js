// SPDX-License-Identifier: GPL-3.0-only
/**
 * The marker table under the spectrum: one row per marker with its frequency
 * (editable), live level, held level, the difference to a reference marker
 * and the channel it sits on. Two markers form the range the spectrum shades
 * and measures; with more than two placed, the Range boxes choose which.
 *
 * The markers themselves live in the SpectrumView; this file is the table.
 */
import { $ } from '../plot/dom.js';
import { Cal } from '../plot/cal.js';
import { BANDS, bandSets } from '../plot/bands.js';
import { MAX_MARKERS } from '../plot/spectrum.js';

/** "Wi‑Fi 6", "BLE 37"… for a frequency: the channel of the shown overlay whose width contains it, nearest centre first. */
export function channelAt(mhz, choice) {
  let best = null;
  for (const id of bandSets(choice) || []) {
    const b = BANDS[id]; if (!b) continue;
    for (const c of b.channels) {
      const d = Math.abs(c.mhz - mhz);
      if (d <= c.width / 2 && (!best || d < best.d)) best = { d, text: b.prefix + c.ch };
    }
  }
  return best ? best.text : '';
}

/** The table as CSV, in the display unit. */
export function markersCsv(markers, refId, choice) {
  const u = Cal.unit().toLowerCase(), ref = markers.find(m => m.id === refId);
  const rows = [`marker,freq_mhz,level_${u},hold_${u},delta_mhz,delta_db,channel`];
  for (const m of markers) rows.push([
    'M' + m.id, m.mhz.toFixed(2), m.db == null ? '' : Cal.toDisplay(m.db).toFixed(1), m.holdDb == null ? '' : Cal.toDisplay(m.holdDb).toFixed(1),
    ref && ref !== m ? (m.mhz - ref.mhz).toFixed(2) : '', ref && ref !== m && m.db != null && ref.db != null ? (m.db - ref.db).toFixed(1) : '', channelAt(m.mhz, choice),
  ].join(','));
  return rows.join('\n') + '\n';
}

const KEY = 'espsdr-web.markers';

export function initMarkers({ spectrum, log, tune, bands, redraw = () => {} }) {
  const ui = { body: $('#mkBody'), empty: $('#mkEmpty'), wrap: $('#mkWrap'), count: $('#mkCount'), peak: $('#mkPeak'), centre: $('#mkCentre'), clear: $('#mkClear'), csv: $('#mkCsv') };
  let refId = null, rangeIds = [];
  const cells = new Map();          // marker id -> the cells whose text changes with every capture
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ markers: spectrum.markers.map(m => ({ id: m.id, mhz: m.mhz })), refId, rangeIds })); } catch { /* not remembered */ } };
  const signed = (v, d) => (v >= 0 ? '+' : '') + v.toFixed(d);

  function applyRange() { rangeIds = rangeIds.filter(id => spectrum.markers.some(m => m.id === id)); spectrum.setRange(rangeIds[0], rangeIds[1]); }

  function build() {
    const ms = spectrum.markers;
    if (!ms.some(m => m.id === refId)) refId = ms[0]?.id ?? null;
    rangeIds = rangeIds.filter(id => ms.some(m => m.id === id));
    const pair = spectrum.rangePair() || [];
    cells.clear();
    ui.empty.hidden = ms.length > 0; ui.wrap.hidden = !ms.length;
    ui.count.textContent = ms.length ? `${ms.length} of ${MAX_MARKERS}` : '';
    ui.peak.disabled = ui.centre.disabled = ms.length >= MAX_MARKERS; ui.clear.disabled = ui.csv.disabled = !ms.length;
    ui.body.replaceChildren(...ms.map(m => {
      const tr = document.createElement('tr');
      const td = (...kids) => { const c = document.createElement('td'); c.append(...kids); tr.appendChild(c); return c; };
      const btn = (text, title, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'small'; b.textContent = text; b.title = title; b.addEventListener('click', fn); return b; };
      td('M' + m.id).className = 'mkname';
      const f = document.createElement('input'); f.type = 'number'; f.step = '0.1'; f.value = m.mhz; f.setAttribute('aria-label', `M${m.id} frequency in MHz`);
      f.addEventListener('change', () => { if (spectrum.moveMarker(m.id, Number(f.value))) { save(); redraw(); } });
      td(f);
      const level = td(''), hold = td(''), dF = td(''), dDb = td(''), chan = td('');
      const ref = document.createElement('input'); ref.type = 'radio'; ref.name = 'mkRef'; ref.checked = m.id === refId; ref.title = 'Measure the other markers against this one'; ref.setAttribute('aria-label', `Use M${m.id} as the reference`);
      ref.addEventListener('change', () => { refId = m.id; save(); update(spectrum.markers); });
      td(ref);
      const rng = document.createElement('input'); rng.type = 'checkbox'; rng.checked = pair.includes(m); rng.title = 'One end of the shaded range. Tick two markers; the spectrum shades between them and measures the power there.'; rng.setAttribute('aria-label', `Use M${m.id} as an end of the range`);
      rng.addEventListener('change', () => {
        const cur = (spectrum.rangePair() || []).map(x => x.id);
        rangeIds = rng.checked ? [...cur.filter(id => id !== m.id).slice(-1), m.id] : cur.filter(id => id !== m.id);
        applyRange(); save(); redraw(); build();
      });
      td(rng);
      td(btn('Tune', 'Centre the radio on this marker', () => tune(m.mhz)),
        btn('To peak', 'Move this marker to the strongest signal in the span', () => { const p = spectrum.peakMHz(); if (p != null && spectrum.moveMarker(m.id, p)) { save(); redraw(); } }),
        btn('Remove', `Remove M${m.id}`, () => { spectrum.removeMarker(m.id); applyRange(); save(); redraw(); build(); })).className = 'mkactions';
      cells.set(m.id, { level, hold, dF, dDb, chan, f });
      return tr;
    }));
    update(ms);
  }

  /** Live numbers only: called after every draw, so the frequency boxes keep their focus. */
  function update(ms) {
    const ref = ms.find(m => m.id === refId), choice = bands();
    for (const m of ms) {
      const c = cells.get(m.id); if (!c) continue;
      c.level.textContent = m.db == null ? 'outside the span' : Cal.format(m.db, 1);
      c.hold.textContent = m.holdDb == null ? '—' : Cal.format(m.holdDb, 1);
      c.dF.textContent = !ref || ref === m ? (ref === m ? 'reference' : '—') : `${signed(m.mhz - ref.mhz, 2)} MHz`;
      c.dDb.textContent = !ref || ref === m || m.db == null || ref.db == null ? '—' : `${signed(m.db - ref.db, 1)} dB`;
      c.chan.textContent = channelAt(m.mhz, choice) || '—';
      if (document.activeElement !== c.f && Number(c.f.value) !== m.mhz) c.f.value = m.mhz;
    }
  }

  /** The spectrum calls this after every draw. */
  let last = 0;
  function onList(ms, changed) {
    if (changed || cells.size !== ms.length) { save(); build(); return; }
    const t = performance.now(); if (t - last < 200) return; last = t;
    update(ms);
  }

  ui.peak.addEventListener('click', () => {
    const clear = (spectrum.axis.hi - spectrum.axis.lo) * 0.03;      // each press takes the next strongest signal, not the same one again
    const p = spectrum.peakMHz(clear);
    if (p == null) { log('[markers] no trace yet: connect a source first'); return; }
    if (spectrum.addMarker(p)) { save(); redraw(); build(); }
  });
  ui.centre.addEventListener('click', () => { if (spectrum.addMarker((spectrum.axis.lo + spectrum.axis.hi) / 2)) { save(); redraw(); build(); } });
  ui.clear.addEventListener('click', () => { spectrum.clearMarkers(); rangeIds = []; save(); redraw(); build(); });
  let url = null;
  ui.csv.addEventListener('click', () => {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([markersCsv(spectrum.markers, refId, bands())], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `espsdr-markers-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); log(`[markers] ${a.download}`);
  });

  // markers from the last visit
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && Array.isArray(s.markers)) {
      spectrum.markers = s.markers.filter(m => Number.isInteger(m.id) && m.id >= 1 && m.id <= MAX_MARKERS && Number.isFinite(m.mhz)).slice(0, MAX_MARKERS).map(m => ({ id: m.id, mhz: m.mhz }));
      refId = s.refId ?? null; rangeIds = Array.isArray(s.rangeIds) ? s.rangeIds.slice(0, 2) : [];
      applyRange();
    }
  } catch { /* start with none */ }
  build();
  return { onList, build };
}
