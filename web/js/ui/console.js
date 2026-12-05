// SPDX-License-Identifier: GPL-2.0-only
/**
 * The console panel: the page log, the command box, and what leaves the page
 * as a text file.
 *
 * Every line the page logs is kept with its time and a kind, worked out from
 * the prefix the rest of the code already uses:
 *   "→ …"  a command sent to the board        (cmd)
 *   "← …"  a reply line from the board         (reply)
 *   anything else: page events and warnings    (page)
 * The Log selector chooses which kinds are shown and the timestamps box
 * whether each line carries its time; Download and Copy write exactly what
 * is shown. Changing the selector never loses lines.
 */
import { $ } from '../plot/dom.js';

const MAX_LINES = 5000, MAX_HISTORY = 50;
const MODES = { all: ['cmd', 'reply', 'page'], io: ['cmd', 'reply'], cmd: ['cmd'] };
const MODE_LABEL = { all: 'everything', io: 'commands + replies', cmd: 'commands only' };

export const kindOf = line => line.startsWith('→ ') ? 'cmd' : line.startsWith('← ') ? 'reply' : 'page';
const two = n => String(n).padStart(2, '0');
export const stamp = d => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
export const formatLine = (e, stamps = true) => stamps ? `[${stamp(e.t)}] ${e.text}` : e.text;

/** The text file: a header describing the session, a blank line, then the lines. */
export function buildLogFile(entries, mode, header = [], stamps = true) {
  const kinds = MODES[mode] || MODES.all;
  const lines = entries.filter(e => kinds.includes(e.kind)).map(e => formatLine(e, stamps));
  return [...header.map(h => '# ' + h), `# log: ${MODE_LABEL[mode] || MODE_LABEL.all} (${lines.length} lines)`, '', ...lines, ''].join('\n');
}

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* not remembered, still works */ } },
};

/**
 * @param opts.send      async cmd => boolean: send one command; true clears the box
 * @param opts.describe  () => string[]: header lines for the downloaded file
 * @returns {{ log(line: string): void }}
 */
export function initConsole({ send, describe = () => [] }) {
  const ui = {
    log: $('#log'), cmd: $('#logcmd'), send: $('#logsend'), mode: $('#logMode'),
    download: $('#logDownload'), copy: $('#logCopy'), clear: $('#logClear'),
    hide: $('#logHide'), body: $('#consoleBody'), stamps: $('#logStamps'),
  };
  const entries = [];
  let mode = MODES[store.get('espsdr-web.logmode')] ? store.get('espsdr-web.logmode') : 'all';
  ui.mode.value = mode;
  ui.stamps.checked = store.get('espsdr-web.logstamps', true) !== false;
  const shownText = e => formatLine(e, ui.stamps.checked) + '\n';
  const shown = e => MODES[mode].includes(e.kind);

  // Follow new lines only while the reader is at the bottom; scrolling up to
  // read something holds the view still.
  const atBottom = () => ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 24;
  function render() {
    ui.log.textContent = entries.filter(shown).map(shownText).join('');
    ui.log.scrollTop = ui.log.scrollHeight;
  }
  function log(line) {
    const e = { t: new Date(), kind: kindOf(String(line)), text: String(line) };
    entries.push(e);
    if (entries.length > MAX_LINES) { entries.splice(0, entries.length - MAX_LINES); render(); return; }
    if (!shown(e)) return;
    const follow = atBottom();
    ui.log.appendChild(document.createTextNode(shownText(e)));
    if (follow) ui.log.scrollTop = ui.log.scrollHeight;
  }

  ui.mode.addEventListener('change', () => { mode = ui.mode.value; store.set('espsdr-web.logmode', mode); render(); });
  ui.stamps.addEventListener('change', () => { store.set('espsdr-web.logstamps', ui.stamps.checked); render(); });
  ui.clear.addEventListener('click', () => { entries.length = 0; render(); });

  // The log area has a drag handle (CSS resize); its height is remembered.
  const h = Number(store.get('espsdr-web.logheight'));
  if (h >= 100 && h <= 2000) ui.log.style.height = h + 'px';
  if (typeof ResizeObserver === 'function') {
    let t = null;
    new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => { if (ui.log.clientHeight >= 100) store.set('espsdr-web.logheight', ui.log.offsetHeight); }, 300);
    }).observe(ui.log);
  }

  const fileText = () => buildLogFile(entries, mode, describe(), ui.stamps.checked);
  let lastUrl = null;
  ui.download.addEventListener('click', () => {
    const d = new Date();
    const name = `espsdr-console-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.txt`;
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(new Blob([fileText()], { type: 'text/plain' }));
    const a = document.createElement('a'); a.href = lastUrl; a.download = name; a.click();
    log(`[console] saved ${name}`);
  });
  ui.copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(fileText()); log('[console] copied to the clipboard'); }
    catch { log('⚠ [console] the browser refused clipboard access; use Download instead'); }
  });

  // Hide keeps the toolbar (pause / interrupt / reset stay reachable) and folds the rest.
  function setHidden(hidden) {
    ui.body.hidden = hidden;
    ui.hide.textContent = hidden ? 'Show' : 'Hide';
    ui.hide.setAttribute('aria-expanded', String(!hidden));
  }
  ui.hide.addEventListener('click', () => { setHidden(!ui.body.hidden); store.set('espsdr-web.consolehidden', ui.body.hidden); });
  setHidden(store.get('espsdr-web.consolehidden', false) === true);

  // ---- command box: Enter sends, ↑ / ↓ walk the history ----
  const history = store.get('espsdr-web.cmdhistory', []).filter(c => typeof c === 'string').slice(-MAX_HISTORY);
  let at = history.length, draft = '';
  async function submit() {
    const cmd = ui.cmd.value.trim();
    if (!cmd) return;
    if (history[history.length - 1] !== cmd) { history.push(cmd); if (history.length > MAX_HISTORY) history.shift(); store.set('espsdr-web.cmdhistory', history); }
    at = history.length; draft = '';
    if (await send(cmd)) ui.cmd.value = '';
  }
  ui.send.addEventListener('click', submit);
  ui.cmd.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); return; }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    if (at === history.length) draft = ui.cmd.value;
    at = Math.max(0, Math.min(history.length, at + (e.key === 'ArrowUp' ? -1 : 1)));
    ui.cmd.value = at === history.length ? draft : history[at];
  });

  return { log };
}
