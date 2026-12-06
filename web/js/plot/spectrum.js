'use strict';

/*
 * spectrum.js — the power-spectrum plot: averaged live trace, optional
 * peak/max hold, an optional persistence (density) layer, a band overlay (Wi-Fi / BLE / 802.15.4, bands.js), up to eight markers with live dB
 * readouts, a hover cursor, and click-to-tune / shift-click-for-marker.
 */

import { cssVar, fit } from './dom.js';
import { drawBands } from './bands.js';
import { heat } from './waterfall.js';
import { Cal } from './cal.js';

const HEAT = Array.from({ length: 256 }, (_, i) => heat(i / 255));
const PERSIST_DECAY = 0.94;   // per frame: a hit fades to ~10 % in about 40 frames
// Equivalent noise bandwidth of the Hann window, in bins. Summing bins
// over-counts spread-out power by this much, because neighbouring bins'
// windows overlap; dividing by it makes "power between markers" honest.
const HANN_ENBW = 1.5;

export const MAX_MARKERS = 8;

export class SpectrumView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} o
   * @param {() => {floor:number, range:number, avgmode:string, hold:string, bands:string, persist:boolean}} o.display  current display settings
   * @param {(mhz:number) => void} o.onTune     plain click
   * @param {(text:string) => void} o.onHover   hover readout text ('' when the mouse leaves)
   * @param {(msg:string) => void} o.log
   * @param {(text:string) => void} [o.onMarkers]  range readout ('' without a range)
   * @param {(markers:object[], changed:boolean) => void} [o.onMarkerList]  after every draw: the markers with their levels; `changed` when one was added, moved or removed
   */
  constructor(canvas, { display, onTune, onHover, log, onMarkers = () => {}, onMarkerList = () => {} }) {
    this.onMarkers = onMarkers; this.onMarkerList = onMarkerList;
    this.range = null;                                 // [idA, idB]: the pair shaded and measured; null = the first two markers
    this.markersChanged = false;
    this.canvas = canvas; this.ctx = canvas.getContext('2d');
    this.display = display; this.log = log;
    this.avg = null;                                   // trace averaging buffer
    this.hold = null;                                  // peak/max hold buffer (dB per bin)
    this.axis = { lo: 2402, hi: 2482, n: 2048 };       // what was last drawn, for click → MHz
    this.hoverX = null;                                // CSS px under the mouse, or null
    this.markers = [];                                 // [{id, mhz, db, holdDb}] up to MAX_MARKERS; id 1 is shown as M1

    const toMHz = ev => {
      const r = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      return { x, mhz: this.axis.lo + x / r.width * (this.axis.hi - this.axis.lo) };
    };
    canvas.addEventListener('mousemove', ev => { const { x, mhz } = toMHz(ev); this.hoverX = x; onHover(`${mhz.toFixed(1)} MHz`); });
    canvas.addEventListener('mouseleave', () => { this.hoverX = null; onHover(''); });
    canvas.addEventListener('click', ev => {
      const { mhz } = toMHz(ev);
      if (ev.shiftKey) this.toggleMarker(mhz);
      else onTune(mhz);
    });
  }

  /** Forget averaging and hold (new connection, new replay). */
  reset() { this.avg = null; this.hold = null; this.dens = null; }

  /** The current averaged trace (and hold, if any) as CSV, in the display unit. */
  traceCsv() {
    const avg = this.avg;
    if (!avg || !avg.length) return null;
    const { lo, hi } = this.axis, n = avg.length, u = Cal.unit().toLowerCase();
    const hold = this.hold && this.hold.length === n ? this.hold : null;
    const rows = [`freq_mhz,level_${u}` + (hold ? `,${this.holdMode}_hold_${u}` : '')];
    for (let i = 0; i < n; i++) {
      const f = lo + i / (n - 1) * (hi - lo);
      rows.push(f.toFixed(4) + ',' + Cal.toDisplay(avg[i]).toFixed(2) + (hold ? ',' + Cal.toDisplay(hold[i]).toFixed(2) : ''));
    }
    return rows.join('\n') + '\n';
  }
  resetHold() { this.hold = null; }

  // clicking within 1 MHz of an existing marker removes it
  toggleMarker(mhz) {
    const near = Math.max(0.15, (this.axis.hi - this.axis.lo) * 0.012);       // "on a marker": within about 1 % of the span
    const m = this.markers.find(m => Math.abs(m.mhz - mhz) < near);
    if (m) this.removeMarker(m.id); else this.addMarker(mhz);
  }
  /** Place a marker; returns it, or null when all are in use. Numbers are reused, lowest free first. */
  addMarker(mhz) {
    if (this.markers.length >= MAX_MARKERS) { this.log(`all ${MAX_MARKERS} markers are placed: remove one first`); return null; }
    let id = 1; while (this.markers.some(m => m.id === id)) id++;
    const m = { id, mhz: Math.round(mhz * 100) / 100 };
    this.markers.push(m); this.markers.sort((a, b) => a.id - b.id); this.markersChanged = true;
    this.log(`marker M${id} at ${m.mhz} MHz`);
    return m;
  }
  moveMarker(id, mhz) { const m = this.markers.find(m => m.id === id); if (m && Number.isFinite(mhz)) { m.mhz = Math.round(mhz * 100) / 100; this.markersChanged = true; } return m || null; }
  removeMarker(id) {
    const n = this.markers.length; this.markers = this.markers.filter(m => m.id !== id);
    if (this.markers.length < n) { this.markersChanged = true; this.log(`marker M${id} removed`); }
    if (this.range && this.range.includes(id)) this.range = null;
  }
  clearMarkers() { if (this.markers.length) { this.markers = []; this.range = null; this.markersChanged = true; this.log('markers cleared'); } }
  /** The two markers whose range is shaded and measured: the chosen pair, else the first two. */
  rangePair() {
    const pick = this.range && this.range.map(id => this.markers.find(m => m.id === id));
    if (pick && pick[0] && pick[1] && pick[0] !== pick[1]) return pick;
    return this.markers.length >= 2 ? [this.markers[0], this.markers[1]] : null;
  }
  setRange(idA, idB) { this.range = idA && idB && idA !== idB ? [idA, idB] : null; this.markersChanged = true; }
  /** Frequency (MHz) of the strongest bin of the averaged trace, skipping bins within `clearMHz` of existing markers. */
  peakMHz(clearMHz = 0) {
    const avg = this.avg; if (!avg || !avg.length) return null;
    const { lo, hi } = this.axis, n = avg.length; let best = -1;
    for (let i = 1; i < n - 1; i++) {
      const f = lo + i / (n - 1) * (hi - lo);
      if (clearMHz && this.markers.some(m => Math.abs(m.mhz - f) < clearMHz)) continue;
      if (best < 0 || avg[i] > avg[best]) best = i;
    }
    return best < 0 ? null : lo + best / (n - 1) * (hi - lo);
  }

  // Persistence: a decaying 2-D histogram (column × dB row) of the raw,
  // unaveraged bins at CSS-pixel resolution, drawn under everything else.
  drawPersistence(bins, { W, H, floor, range, key }) {
    const w = Math.max(1, Math.round(W)), h = Math.max(1, Math.round(H));
    let d = this.dens;
    if (!d || d.w !== w || d.h !== h || d.key !== key) {
      const off = document.createElement('canvas'); off.width = w; off.height = h;
      d = this.dens = { w, h, key, cell: new Float32Array(w * h), off, octx: off.getContext('2d'), img: null };
      d.img = d.octx.createImageData(w, h);
    }
    const { cell, img } = d;
    for (let k = 0; k < cell.length; k++) cell[k] *= PERSIST_DECAY;
    const n = bins.length;
    for (let x = 0; x < w; x++) {
      const a = Math.floor(x / w * n), z = Math.max(a + 1, Math.floor((x + 1) / w * n));
      for (let i = a; i < z; i++) {
        const y = Math.floor((1 - (bins[i] - floor) / range) * h);
        if (y >= 0 && y < h) cell[y * w + x] += 1 / (z - a);
      }
    }
    let max = 1e-6; for (let k = 0; k < cell.length; k++) if (cell[k] > max) max = cell[k];
    const lmax = Math.log1p(max), px = img.data;
    for (let k = 0; k < cell.length; k++) {
      const v = cell[k], o = k * 4;
      if (v < 0.02) { px[o + 3] = 0; continue; }
      const c = HEAT[Math.min(255, Math.round(Math.log1p(v) / lmax * 255))];
      px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 255;
    }
    d.octx.putImageData(img, 0, 0);
    this.ctx.drawImage(d.off, 0, 0, W, H);
  }

  draw(bins, centerMHz, rateHz) {
    const { canvas, ctx } = this;
    const { W, H } = fit(canvas, ctx);
    const { floor, range, avgmode, hold: hm, bands = 'wifi', persist = false } = this.display();
    ctx.clearRect(0, 0, W, H);

    // grid + channel markers
    ctx.strokeStyle = cssVar('--grid'); ctx.lineWidth = 1;
    ctx.fillStyle = cssVar('--muted'); ctx.font = '11px system-ui, sans-serif';
    const spanMHz = rateHz / 1e6;
    const loMHz = centerMHz - spanMHz / 2, hiMHz = centerMHz + spanMHz / 2;

    // frequency axis: ticks + MHz labels along the bottom, about 8 across
    const step = [1, 2, 5, 10, 20, 50].find(s => spanMHz / s <= 9) || 50;
    ctx.save(); ctx.fillStyle = cssVar('--faint'); ctx.font = '10px ui-monospace, monospace'; ctx.textBaseline = 'alphabetic';
    for (let f = Math.ceil(loMHz / step) * step; f <= hiMHz; f += step) {
      const x = (f - loMHz) / spanMHz * W;
      ctx.beginPath(); ctx.moveTo(x, H); ctx.lineTo(x, H - 5); ctx.stroke();
      const t = String(f), tw = ctx.measureText(t).width;
      if (x - tw / 2 > 2 && x + tw / 2 < W - 2) ctx.fillText(t, x - tw / 2, H - 7);
    }
    ctx.restore();
    if (persist) this.drawPersistence(bins, { W, H, floor, range, key: `${centerMHz}|${rateHz}|${floor}|${range}` });
    else this.dens = null;
    const labelsEnd = drawBands(ctx, { W, H, loMHz, hiMHz, choice: bands });

    // averaging
    if (avgmode === 'off' || !this.avg || this.avg.length !== bins.length) this.avg = Float32Array.from(bins);
    else {
      const a = avgmode === 'short' ? 0.5 : avgmode === 'medium' ? 0.25 : 0.12;
      for (let i = 0; i < bins.length; i++) this.avg[i] = this.avg[i] * (1 - a) + bins[i] * a;
    }
    const avg = this.avg;

    // trace
    ctx.strokeStyle = cssVar('--accent'); ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < avg.length; i++) {
      const x = i / (avg.length - 1) * W;
      const y = H - (avg[i] - floor) / range * H;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke();
    this.axis = { lo: loMHz, hi: hiMHz, n: bins.length };

    // peak hold (decays ~1 dB/frame) or max hold (frozen), drawn thin over the live trace
    if (hm === 'live') this.hold = null;
    else {
      if (!this.hold || this.hold.length !== bins.length || this.holdMode !== hm) { this.hold = Float32Array.from(bins); this.holdMode = hm; }
      const hold = this.hold;
      for (let i = 0; i < bins.length; i++) {
        if (hm === 'peak') hold[i] = Math.max(bins[i], hold[i] - 1);
        else if (hm === 'min') hold[i] = Math.min(bins[i], hold[i]);
        else hold[i] = Math.max(bins[i], hold[i]);
      }
      ctx.strokeStyle = cssVar(hm === 'peak' ? '--yellow' : hm === 'min' ? '--accent' : '--magenta'); ctx.lineWidth = 1; ctx.globalAlpha = .9;
      ctx.beginPath();
      for (let i = 0; i < hold.length; i++) { const x = i / (hold.length - 1) * W, y = H - (hold[i] - floor) / range * H; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke(); ctx.globalAlpha = 1;
    }

    // the range: shade between its two markers and do the arithmetic
    const pair = this.rangePair();
    const vis = (pair || []).filter(m => m.mhz >= loMHz && m.mhz <= hiMHz);
    if (vis.length === 2) {
      const [a, b] = vis[0].mhz < vis[1].mhz ? vis : [vis[1], vis[0]];
      const xa = (a.mhz - loMHz) / spanMHz * W, xb = (b.mhz - loMHz) / spanMHz * W;
      ctx.save(); ctx.fillStyle = cssVar('--green'); ctx.globalAlpha = 0.07; ctx.fillRect(xa, 0, xb - xa, H); ctx.restore();
      const n = avg.length, ia = Math.round((a.mhz - loMHz) / spanMHz * (n - 1)), ib = Math.round((b.mhz - loMHz) / spanMHz * (n - 1));
      let p = 0; for (let i = ia; i <= ib; i++) p += 10 ** (avg[i] / 10);
      const sorted = Float32Array.from(avg).sort(), floorDb = sorted[Math.floor(n * 0.2)];
      // SNR: (power − the floor's share of it) / the floor's share, same bins
      const noiseIn = 10 ** (floorDb / 10) * (ib - ia + 1), snr = 10 * Math.log10(Math.max(p - noiseIn, 1e-12) / noiseIn);
      const m1 = pair[0], m2 = pair[1];
      const db1 = avg[Math.max(0, Math.min(n - 1, Math.round((m1.mhz - loMHz) / spanMHz * (n - 1))))];
      const db2 = avg[Math.max(0, Math.min(n - 1, Math.round((m2.mhz - loMHz) / spanMHz * (n - 1))))];
      // Absolute levels (power, floor) go through Cal; Δ and SNR are ratios and stay dB.
      this.onMarkers(`M${m2.id}−M${m1.id}: ${(m2.mhz - m1.mhz).toFixed(2)} MHz, ${(db2 - db1) >= 0 ? '+' : ''}${(db2 - db1).toFixed(1)} dB · `
        + `power between: ${Cal.format(10 * Math.log10(p / HANN_ENBW), 1)} · floor ${Cal.format(floorDb)}/bin · `
        + `SNR ≈ ${snr > -30 ? snr.toFixed(1) + ' dB' : 'below the floor'}`);
    } else this.onMarkers(pair ? `range M${pair[0].id} to M${pair[1].id}: a marker is outside the span` : '');

    // markers: dashed line + live dB readout at that bin
    ctx.font = '11px ui-monospace, monospace';
    this.markers.forEach((m, k) => {
      if (m.mhz < loMHz || m.mhz > hiMHz) { m.db = null; m.holdDb = null; return; }
      const x = (m.mhz - loMHz) / spanMHz * W, bi = Math.max(0, Math.min(bins.length - 1, Math.round((m.mhz - loMHz) / spanMHz * (bins.length - 1))));
      const db = avg[bi];
      m.holdDb = this.hold && this.hold.length === avg.length ? this.hold[bi] : null;
      ctx.save(); ctx.strokeStyle = cssVar('--green'); ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); ctx.restore();
      const label = this.markers.length > 3 ? `M${m.id}` : `M${m.id} ${m.mhz.toFixed(1)} MHz ${Cal.format(db)}`;   // many markers: the table has the numbers
      ctx.fillStyle = cssVar('--green'); ctx.fillText(label, Math.min(x + 4, W - ctx.measureText(label).width - 2), H - 22 - 14 * (k % 4));
      m.db = db;
    });
    { const changed = this.markersChanged; this.markersChanged = false; this.onMarkerList(this.markers, changed); }

    // hover cursor
    if (this.hoverX != null) {
      const hx = this.hoverX, mhz = loMHz + hx / W * spanMHz;
      ctx.save(); ctx.strokeStyle = cssVar('--muted'); ctx.globalAlpha = .7; ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, H); ctx.stroke(); ctx.restore();
      ctx.fillStyle = cssVar('--text'); const t = `${mhz.toFixed(1)} MHz`; ctx.fillText(t, Math.min(hx + 5, W - ctx.measureText(t).width - 2), Math.max(26, labelsEnd + 2));
    }
  }
}
