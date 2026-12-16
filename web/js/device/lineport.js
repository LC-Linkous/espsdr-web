// SPDX-License-Identifier: GPL-3.0-only
/**
 * A serial port that speaks one command per line and one reply line each:
 * the shape of this project's own firmware images. Lines that start with a
 * given prefix (a stream of events between replies) go to a handler instead.
 */
export class LinePort {
  /** @param o.onEvent(line) for lines matching o.eventPrefix; o.onClose() when the port goes away by itself */
  constructor({ eventPrefix = null, onEvent = null, onClose = null, timeoutMs = 3000 } = {}) {
    Object.assign(this, { eventPrefix, onEvent, onClose, timeoutMs });
    this.port = this.reader = this.writer = null; this.buffer = ''; this.waiting = null; this.open = false; this.chain = Promise.resolve();
    this.enc = new TextEncoder(); this.dec = new TextDecoder();
  }
  async connect() {
    this.port = await navigator.serial.requestPort(); await this.port.open({ baudRate: 115200 });
    this.reader = this.port.readable.getReader(); this.writer = this.port.writable.getWriter(); this.buffer = ''; this.open = true;
    this._pump();
  }
  async _pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read(); if (done) break;
        this.buffer += this.dec.decode(value, { stream: true });
        let k; while ((k = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, k).replace(/\r/g, '').trim(); this.buffer = this.buffer.slice(k + 1);
          if (!line) continue;
          if (this.eventPrefix && line.startsWith(this.eventPrefix)) this.onEvent?.(line);
          else if (this.waiting) { const w = this.waiting; this.waiting = null; w(line); }
        }
      }
    } catch { /* closed or lost */ }
    if (this.open) { await this.close(); this.onClose?.(); }
  }
  /** Send a command and wait for its reply line. Commands queue: one at a time. */
  ask(cmd) {
    return (this.chain = this.chain.catch(() => {}).then(async () => {
      if (!this.writer) throw new Error('not connected');
      const reply = new Promise((res, rej) => { this.waiting = res; setTimeout(() => { if (this.waiting === res) { this.waiting = null; rej(new Error(`no answer to ${cmd}`)); } }, this.timeoutMs); });
      await this.writer.write(this.enc.encode(cmd + '\n'));
      return reply;
    }));
  }
  /** @param last a command to send without waiting, on the way out (e.g. OFF) */
  async close(last = null) {
    this.open = false;
    try { if (last && this.writer) await this.writer.write(this.enc.encode(last + '\n')); } catch { /* already gone */ }
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    try { this.writer?.releaseLock(); } catch { /* already gone */ }
    try { await this.port?.close(); } catch { /* already gone */ }
    this.port = this.reader = this.writer = null;
  }
}
