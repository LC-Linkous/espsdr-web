// SPDX-License-Identifier: GPL-3.0-only
/**
 * Two plots that compare traced devices over the same stretch of time:
 *   LevelView  each device's signal level, one point per decoded packet
 *   HeardView  one lane per device with a tick per decoded packet, and how
 *              long ago each was last heard
 * Both take the same input, so they line up when stacked:
 *   series: [{ label, color, dash, points: [{ t, rssi }] }]   (t in seconds)
 *   now, windowS: the right edge and width of the time axis
 * A burst receiver misses most packets, so gaps here mean "not captured",
 * not "not sent".
 */
import { cssVar, fit } from './dom.js';

const ago = s => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${(s / 60).toFixed(1)} min` : `${(s / 3600).toFixed(1)} h`;
const EMPTY = 'Trace a device from the dock to compare it here.';

function frame(ctx, W, H, padL, padR, padT, padB, windowS) {
  ctx.clearRect(0, 0, W, H);
  ctx.font = '10px ui-monospace, monospace'; ctx.textBaseline = 'alphabetic';
  ctx.strokeStyle = cssVar('--grid'); ctx.fillStyle = cssVar('--faint'); ctx.lineWidth = 1;
  for (let k = 0; k <= 4; k++) {                       // time grid: five ticks across the window
    const x = padL + (W - padL - padR) * k / 4;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, H - padB); ctx.stroke();
    const label = k === 4 ? 'now' : `-${ago(windowS * (1 - k / 4))}`;
    ctx.fillText(label, Math.min(W - padR - ctx.measureText(label).width, Math.max(padL, x - ctx.measureText(label).width / 2)), H - 4);
  }
}
function message(ctx, W, H, text) {
  ctx.clearRect(0, 0, W, H); ctx.fillStyle = cssVar('--muted'); ctx.font = '13px system-ui, sans-serif';
  ctx.fillText(text, 12, Math.round(H / 2));
}

export class LevelView {
  constructor(canvas, onReadout = () => {}) { this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.onReadout = onReadout; }

  draw({ series, now, windowS, unit = 'dBFS' }) {
    const { canvas, ctx } = this, { W, H } = fit(canvas, ctx);
    if (!series.length) { message(ctx, W, H, EMPTY); this.onReadout(''); return; }
    const padL = 38, padR = 8, padT = 8, padB = 18, t0 = now - windowS;
    const vis = series.map(s => ({ ...s, points: s.points.filter(p => p.t >= t0 && p.rssi != null) }));
    const all = vis.flatMap(s => s.points.map(p => p.rssi));
    frame(ctx, W, H, padL, padR, padT, padB, windowS);
    if (!all.length) { ctx.fillStyle = cssVar('--muted'); ctx.font = '13px system-ui, sans-serif'; ctx.fillText('No packets from the traced devices in this window yet.', padL + 8, padT + 20); this.onReadout(''); return; }
    // y range: the data with 3 dB of air, at least 12 dB tall so a steady device is not drawn as noise
    let lo = Math.min(...all) - 3, hi = Math.max(...all) + 3;
    if (hi - lo < 12) { const mid = (hi + lo) / 2; lo = mid - 6; hi = mid + 6; }
    const X = t => padL + (t - t0) / windowS * (W - padL - padR), Y = v => padT + (hi - v) / (hi - lo) * (H - padT - padB);
    ctx.fillStyle = cssVar('--faint');
    for (const v of [hi, (hi + lo) / 2, lo]) { ctx.fillText(v.toFixed(0), 4, Math.min(H - padB, Math.max(padT + 9, Y(v) + 3))); }
    for (const s of vis) {
      if (!s.points.length) continue;
      ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 1.5; ctx.setLineDash(s.dash || []);
      ctx.beginPath(); s.points.forEach((p, i) => i ? ctx.lineTo(X(p.t), Y(p.rssi)) : ctx.moveTo(X(p.t), Y(p.rssi))); ctx.stroke();
      ctx.setLineDash([]);
      for (const p of s.points) ctx.fillRect(X(p.t) - 1.5, Y(p.rssi) - 1.5, 3, 3);
    }
    this.onReadout(vis.map(s => `${s.label}: ${s.points.length ? s.points[s.points.length - 1].rssi.toFixed(0) + ' ' + unit : 'not heard'}`).join(' · '));
  }
}

export class HeardView {
  constructor(canvas, onReadout = () => {}) { this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.onReadout = onReadout; }

  draw({ series, now, windowS }) {
    const { canvas, ctx } = this, { W, H } = fit(canvas, ctx);
    if (!series.length) { message(ctx, W, H, EMPTY); this.onReadout(''); return; }
    const padL = 38, padR = 96, padT = 8, padB = 18, t0 = now - windowS;
    frame(ctx, W, H, padL, padR, padT, padB, windowS);
    const lane = (H - padT - padB) / series.length, X = t => padL + (t - t0) / windowS * (W - padL - padR);
    ctx.textBaseline = 'middle';
    series.forEach((s, i) => {
      const y = padT + lane * i, mid = y + lane / 2, h = Math.max(6, Math.min(22, lane * 0.6));
      ctx.fillStyle = cssVar('--text'); ctx.font = '600 11px ui-monospace, monospace'; ctx.fillText(s.label, 6, mid);
      ctx.fillStyle = s.color;
      for (const p of s.points) if (p.t >= t0) ctx.fillRect(Math.round(X(p.t)) - 1, mid - h / 2, 2, h);
      const last = s.points.length ? s.points[s.points.length - 1].t : null;
      ctx.fillStyle = cssVar('--muted'); ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(last == null ? 'not heard' : `${ago(Math.max(0, now - last))} ago`, W - padR + 8, mid);
    });
    ctx.textBaseline = 'alphabetic';
    this.onReadout(series.map(s => `${s.label}: ${s.points.filter(p => p.t >= t0).length} in the window`).join(' · '));
  }
}
