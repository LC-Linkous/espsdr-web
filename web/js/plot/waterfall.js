'use strict';

/*
 * waterfall.js — the scrolling waterfall under the spectrum. One row per
 * capture (rowPx CSS pixels tall, 1 by default), newest at the top; marks are painted straight
 * into the bitmap so they scroll with the history they tag.
 */

import { cssVar } from './dom.js';

// Waterfall colormap (0..1 -> rgb). The bottom of the range fades into the
// page background so quiet bins recede and only energy lights up; above that
// it runs blue -> green -> yellow -> red like a conventional waterfall.
export function heat(t) {
  t = Math.max(0, Math.min(1, t));
  const r = 255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 3)));
  const g = 255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 2)));
  const b = 255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 1)));
  const k = Math.min(1, t / 0.35);                 // 0 at the floor, 1 from 35 % up
  return [Math.round(r * k + 20 * (1 - k)), Math.round(g * k + 26 * (1 - k)), Math.round(b * k + 34 * (1 - k))];
}

export class WaterfallView {
  constructor(canvas) {
    this.canvas = canvas;
    // No willReadFrequently: the hot path scrolls with a GPU self-blit
    // (drawImage), not a readback, so a GPU-backed canvas is what we want.
    this.ctx = canvas.getContext('2d');
    this.rowCanvas = null;          // offscreen strip for the newest row
    this.rowPx = 1;                 // CSS pixels per capture: thicker rows read better, thinner ones hold more history
  }

  /** How many captures fit on screen at the current height and row thickness. */
  get rows() { return Math.max(1, Math.floor(this.canvas.clientHeight / this.rowPx)); }

  // The waterfall scrolls by copying its own pixels, so a resize must carry the
  // old rows across rather than wipe them. One bitmap row per capture; the row
  // height follows DPR so it stays one CSS pixel tall.
  fit() {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width === w && canvas.height === h) return;
    let old = null;
    try { old = canvas.width && canvas.height ? ctx.getImageData(0, 0, canvas.width, canvas.height) : null; } catch {}
    canvas.width = w; canvas.height = h;
    this.rowCanvas = null;          // rebuilt at the new width on the next push
    if (old) {
      // stretch the old history onto the new size (stays readable; exact pixels don't matter)
      const tmp = document.createElement('canvas'); tmp.width = old.width; tmp.height = old.height;
      tmp.getContext('2d').putImageData(old, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, w, h);
    }
  }

  /** Add one capture's bins (dBFS, lowest frequency first) as a new top row. */
  push(bins, floor, range) {
    this.fit();
    const { canvas, ctx } = this;
    const wfW = canvas.width, wfH = canvas.height;
    const rowH = Math.max(1, Math.round((window.devicePixelRatio || 1) * this.rowPx));

    // Scroll everything down one row with a self-blit. drawImage from the
    // canvas onto itself stays GPU-side; the old getImageData/putImageData
    // pair read the whole bitmap back to the CPU every frame and stalled the
    // pipeline (the audit's biggest per-frame cost).
    if (wfH > rowH) ctx.drawImage(canvas, 0, rowH);

    // Build the newest row in a reused offscreen strip, then stamp it on top.
    if (!this.rowCanvas || this.rowCanvas.width !== wfW || this.rowCanvas.height !== rowH) {
      this.rowCanvas = document.createElement('canvas');
      this.rowCanvas.width = wfW; this.rowCanvas.height = rowH;
      this.rowCtx = this.rowCanvas.getContext('2d');
      this.rowImg = this.rowCtx.createImageData(wfW, rowH);
    }
    const data = this.rowImg.data;
    for (let x = 0; x < wfW; x++) {
      const i = Math.floor(x / wfW * bins.length);
      const [r, g, b] = heat((bins[i] - floor) / range);
      for (let y = 0; y < rowH; y++) {
        const o = (y * wfW + x) * 4;
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
      }
    }
    this.rowCtx.putImageData(this.rowImg, 0, 0);
    ctx.drawImage(this.rowCanvas, 0, 0);
  }

  /**
   * A small coloured tick at the left edge of a row already on screen:
   * `rowsAgo` captures back from the newest (0 = the top row). Painted into
   * the bitmap, so it scrolls away with the capture it marks. `lane` shifts
   * it right, so ticks of different traces on one capture sit side by side.
   */
  tick(rowsAgo, color, lane = 0) {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1, rowH = Math.max(1, Math.round(dpr * this.rowPx));
    const y = rowsAgo * rowH, h = Math.max(rowH, Math.round(3 * dpr)), w = Math.round(12 * dpr);
    if (y >= canvas.height) return;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = color; ctx.fillRect(lane * (w + Math.round(2 * dpr)), y, w, h);
    ctx.restore();
  }

  /** A mark: a magenta row with its label, painted into the bitmap. */
  mark(label) {
    this.fit();
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1, rowH = Math.max(1, Math.round(dpr));
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = cssVar('--magenta'); ctx.fillRect(0, 0, canvas.width, rowH);
    ctx.font = `${Math.round(10 * dpr)}px system-ui, sans-serif`; ctx.textBaseline = 'top';
    const w = ctx.measureText(label).width + 6 * dpr;
    ctx.fillStyle = 'rgba(7,9,12,.75)'; ctx.fillRect(4 * dpr, rowH + 2 * dpr, w, 13 * dpr);
    ctx.fillStyle = cssVar('--magenta'); ctx.fillText(label, 7 * dpr, rowH + 3 * dpr);
    ctx.restore();
  }
}
