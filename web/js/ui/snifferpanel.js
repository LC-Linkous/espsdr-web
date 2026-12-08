// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Firmware page's panel for a board running the sniffer image: choose
 * what its radio listens to, watch what it hears, and take away the counts.
 * The frame lines are read by ../decode/sniffer.js.
 *
 * Frames from other people's devices are shown while the panel is open and
 * are part of the optional frame log; the summary holds counts only.
 */
import { parseFrameLine, describe, SniffTally, SNIFF_KIND } from '../decode/sniffer.js';

const byId = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ROWS = 200, LOG_MAX = 50000;

export function initSnifferPanel({ canSerial }) {
  const ui = Object.fromEntries(['Connect', 'Disconnect', 'State', 'Status', 'Buttons', 'WifiCh', 'ZCh', 'Wifi', 'Z154', 'Ble', 'Off', 'Filter', 'Snap', 'Body', 'Sources', 'Summary', 'Log', 'Clear', 'Wrap'].map(k => [k, byId('snf' + k)]));
  let port = null, reader = null, writer = null, buffer = '', waiting = null, timer = null, alive = false, board = null, status = null;
  const enc = new TextEncoder(), dec = new TextDecoder(), tally = new SniffTally(), log = [];
  let pending = [], drawQueued = false;

  const setOn = on => { alive = on; ui.Connect.hidden = on; ui.Disconnect.hidden = !on; for (const b of ui.Buttons.querySelectorAll('button, select, input')) b.disabled = !on; ui.Summary.disabled = ui.Log.disabled = !tally.frames; };
  function draw() {
    drawQueued = false;
    const rows = pending.splice(0).slice(-ROWS).map(f => {
      const d = describe(f), tr = el('tr', f.source ? 'ours' : null);
      for (const t of [(f.tUs / 1e6).toFixed(3), SNIFF_KIND[f.kind], f.channel ?? '—', f.rssiDbm, f.length, d.what, d.from ?? '—']) tr.append(el('td', null, String(t)));
      return tr;
    });
    ui.Body.prepend(...rows.reverse());
    while (ui.Body.children.length > ROWS) ui.Body.lastChild.remove();
    ui.Wrap.hidden = false;
    const s = tally.summary();
    ui.Sources.replaceChildren(...(s.sources.length ? s.sources.map(x => el('li', null,
      `Signal source ${x.id}, ${x.kind}: ${x.seen} distinct test packet${x.seen === 1 ? '' : 's'} out of ${x.span} it sent meanwhile (${(100 * x.share).toFixed(1)} %), ` +
      `received at ${x.medianRssiDbm} dBm (from ${x.minRssiDbm} to ${x.maxRssiDbm})` + (x.sentPowerDbm != null ? `, sent at ${x.sentPowerDbm} dBm` : '') +
      (Object.keys(x.byChannel).length ? `, channel ${Object.entries(x.byChannel).map(([c, n]) => `${c}: ${n}`).join(', ')}` : '') + '.'))
      : [el('li', 'muted', `${s.frames} frames from ${s.otherSenders} other senders so far; none from a signal source.`)]));
    ui.Summary.disabled = ui.Log.disabled = !tally.frames;
  }
  function onFrame(line) {
    const f = parseFrameLine(line); if (!f) return;
    tally.add(f); pending.push(f); if (pending.length > ROWS) pending.shift();
    if (log.length < LOG_MAX) log.push(line);
    if (!drawQueued) { drawQueued = true; setTimeout(draw, 250); }
  }
  async function pump() {
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buffer += dec.decode(value, { stream: true });
        let k; while ((k = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, k).replace(/\r/g, '').trim(); buffer = buffer.slice(k + 1);
          if (!line) continue;
          if (line.startsWith('F ')) onFrame(line); else if (waiting) { const w = waiting; waiting = null; w(line); }
        }
      }
    } catch { /* port closed or lost */ }
    if (alive) { ui.State.textContent = 'The port closed.'; await close(); }
  }
  // commands go one at a time; frame lines keep flowing between a command and its reply
  let chain = Promise.resolve();
  const ask = cmd => (chain = chain.catch(() => {}).then(async () => {
    if (!writer) throw new Error('not connected');
    const reply = new Promise((res, rej) => { waiting = res; setTimeout(() => { if (waiting === res) { waiting = null; rej(new Error(`no answer to ${cmd}`)); } }, 4000); });
    await writer.write(enc.encode(cmd + '\n'));
    return reply;
  }));
  function showStatus(st) {
    status = st;
    const where = st.mode === 'off' ? 'Not listening' : st.mode === 'ble' ? 'Listening for BLE advertisements (channels 37, 38, 39)' : `Listening on ${st.mode === 'wifi' ? 'Wi‑Fi' : '802.15.4'} channel ${st.channel}`;
    ui.Status.textContent = `${where}. Heard ${st.seen}, reported ${st.reported}` + (st.filter === 'xw' ? `, ${st.filtered} left out as not from a signal source` : '') +
      (st.dropped ? `, ${st.dropped} dropped because the USB link was full (use "signal source only" or a shorter frame start)` : ', none dropped') + '.';
  }
  async function refresh() { try { const line = await ask('STATUS?'); if (line.startsWith('STATUS ')) showStatus(JSON.parse(line.slice(7))); } catch (e) { ui.State.textContent = 'No answer: ' + e.message; } }
  async function close() {
    setOn(false); clearInterval(timer);
    try { if (writer) await writer.write(enc.encode('OFF\n')); } catch {}
    try { await reader?.cancel(); } catch {} try { writer?.releaseLock(); } catch {} try { await port?.close(); } catch {}
    port = reader = writer = null;
  }
  const wipe = () => { tally.reset(); log.length = 0; pending = []; ui.Body.replaceChildren(); ui.Sources.replaceChildren(); ui.Summary.disabled = ui.Log.disabled = true; };
  async function listen(cmd) {
    try {
      const line = await ask(cmd);
      if (!line.startsWith('OK')) { ui.State.textContent = /unsupported/.test(line) ? 'This chip has no 802.15.4 radio (only the ESP32-C5 here does).' : `The board refused ${cmd}: ${line}` + (/^ERR WIFI \d/.test(line) ? ' (that channel may not be allowed by its Wi‑Fi country setting)' : ''); return; }
      wipe(); await refresh();
    } catch (e) { ui.State.textContent = e.message; }
  }
  ui.Connect.addEventListener('click', async () => {
    try {
      port = await navigator.serial.requestPort(); await port.open({ baudRate: 115200 });
      reader = port.readable.getReader(); writer = port.writable.getWriter(); buffer = ''; setOn(true); pump();
      const info = await ask('INFO');
      if (!/^XWSNF\b/.test(info)) { ui.State.textContent = `That board is not running the sniffer (it answered "${info.slice(0, 40)}"). Flash the Sniffer image first.`; await close(); return; }
      const caps = (await ask('CAPS')).split(' ');
      board = { chip: info.split(' ')[2], z154: caps.includes('Z154'), wifi5: caps.includes('WIFI5') };
      ui.Z154.disabled = ui.ZCh.disabled = !board.z154; ui.Z154.title = board.z154 ? '' : 'This chip has no 802.15.4 radio';
      for (const o of ui.WifiCh.querySelectorAll('option[data-band="5"]')) o.disabled = !board.wifi5;
      ui.State.textContent = `Connected: sniffer on ${board.chip}` + (board.z154 ? '' : ' (no 802.15.4 radio)') + (board.wifi5 ? '' : ' (2.4 GHz only)') + '.';
      await ask('FILTER ' + (ui.Filter.checked ? 'XW' : 'ALL')); await ask('SNAP ' + ui.Snap.value);
      await refresh(); timer = setInterval(refresh, 2000);
    } catch (e) { ui.State.textContent = /No port selected/i.test(e.message) ? 'No port chosen.' : 'Could not connect: ' + e.message + (/open/i.test(e.message) ? ' (is the tool or another tab holding the port?)' : ''); await close(); }
  });
  ui.Disconnect.addEventListener('click', async () => { await close(); ui.State.textContent = 'Disconnected; the board has stopped listening.'; });
  ui.Ble.addEventListener('click', () => listen('BLE'));
  ui.Wifi.addEventListener('click', () => listen('WIFI ' + ui.WifiCh.value));
  ui.Z154.addEventListener('click', () => listen('Z154 ' + ui.ZCh.value));
  ui.Off.addEventListener('click', async () => { try { await ask('OFF'); await refresh(); } catch (e) { ui.State.textContent = e.message; } });
  ui.Filter.addEventListener('change', async () => { try { await ask('FILTER ' + (ui.Filter.checked ? 'XW' : 'ALL')); } catch { /* shown by the next status */ } });
  ui.Snap.addEventListener('change', async () => { try { await ask('SNAP ' + ui.Snap.value); } catch { /* shown by the next status */ } });
  ui.Clear.addEventListener('click', wipe);
  const save = (name, text, type) => { const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
  const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  ui.Summary.addEventListener('click', () => save(`espsdr-sniffer-summary-${board?.chip || 'board'}-${stamp()}.json`,
    JSON.stringify({ tool: 'espsdr-web', kind: 'sniffer-summary', format: 1, generated: new Date().toISOString(), board, listening: status && { mode: status.mode, channel: status.channel, filter: status.filter, snap: status.snap }, counters: status && { seen: status.seen, reported: status.reported, dropped: status.dropped, filtered: status.filtered }, ...tally.summary() }, null, 1) + '\n', 'application/json'));
  ui.Log.addEventListener('click', () => save(`espsdr-sniffer-frames-${board?.chip || 'board'}-${stamp()}.txt`, log.join('\n') + '\n', 'text/plain'));
  ui.Connect.disabled = !canSerial; setOn(false);
}
