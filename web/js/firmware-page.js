// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Firmware page: one card per image in firmware/index.json, and flashing
 * the image's build for whatever chip is on the chosen port.
 */
import { initTheme } from './ui/theme.js';
import { variantFor, chipNames, manifestProblems, loadParts, sourceLinks } from './ui/firmware.js';
import { flash } from '../flasher/flasher.js';
import { settingsPart, DEFAULT_SETTINGS, WIFI5_ALLOWED } from './decode/xwsource.js';
import { initSnifferPanel } from './ui/snifferpanel.js';
import { initTonePanel } from './ui/tonepanel.js';

const byId = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const link = (text, href) => { const a = el('a', null, text); a.href = href; return a; };
const BASE = new URL('../firmware/', import.meta.url);          // web/firmware/, filled in when the site is deployed
const getJson = async url => { const r = await fetch(url, { cache: 'no-cache' }); if (!r.ok) throw new Error(`${r.status}`); return r.json(); };

initTheme(byId('themeToggle'));
const canFlash = 'serial' in navigator;
byId('fwNoSerial').hidden = canFlash;

function facts(rows) {
  const dl = el('dl', 'fwfacts');
  for (const [k, v] of rows) { if (v == null || v === '') continue; dl.append(el('dt', null, k)); const dd = el('dd'); dd.append(...(Array.isArray(v) ? v : [v])); dl.append(dd); }
  return dl;
}

async function card(image) {
  const root = el('section', 'panel fwcard'); root.dataset.image = image.id;
  root.append(el('h2', null, image.name), el('p', null, image.summary));
  let manifest = null, build = null, problems = [];
  const dir = new URL(image.path + '/', BASE);
  try { manifest = await getJson(new URL('manifest.json', dir)); problems = manifestProblems(manifest, image); } catch { /* not built yet */ }
  try { build = await getJson(new URL('build.json', dir)); } catch { /* optional */ }
  const src = sourceLinks(image, build).flatMap((l, i) => [i ? ', ' : '', link(l.text, l.href)]);
  const first = manifest && Object.values(manifest.variants)[0];
  root.append(facts([
    ['For', chipNames(image.profiles)],
    ['Licence', image.licence],
    ['Source', src.length ? src : null],
    ['Changes from that source', image.source?.commit ? (image.source.modified ? 'a small patch, linked above; listed in the provenance file' : 'none: built as it is') : null],
    ['Built', first ? `${first.build_timestamp || first.build_date || 'date not recorded'}` : null],
  ]));
  const state = el('p', 'fwstate'); root.append(state);
  if (!manifest) { state.textContent = 'Not built yet: nothing to flash. Run the "Build firmware" workflow in the repository\'s Actions tab, then deploy the site.'; state.classList.add('warn'); return root; }
  if (problems.length) { state.textContent = 'This build does not pass its checks, so it is not offered: ' + problems.join('; ') + '.'; state.classList.add('warn'); return root; }
  state.textContent = 'Ready. The chip on the port you choose is detected, and its build is the one written.';

  const settings = image.settings ? settingsForm(image) : null;
  if (settings) root.append(settings.root);
  const row = el('div', 'logrow');
  const erase = el('input'); erase.type = 'checkbox'; erase.checked = true; erase.id = `fwErase-${image.id}`;
  const eraseLabel = el('label', 'inline check'); eraseLabel.title = 'Erase the whole flash first. Leave this on when the board ran something else before (CircuitPython, Arduino).'; eraseLabel.append(erase, ' erase the whole flash first');
  const go = el('button', 'small primary', 'Flash a board…'); go.type = 'button'; go.disabled = !canFlash;
  const bar = el('progress', 'fwbar'); bar.max = 1; bar.value = 0; bar.hidden = true; bar.setAttribute('aria-label', 'Writing');
  row.append(go, eraseLabel, bar);
  const logBox = el('details', 'fwlog'), logText = el('pre'); logBox.append(el('summary', null, 'Flasher log'), logText); logBox.hidden = true;
  const done = el('p', 'fwdone'); done.hidden = true;
  root.append(row, done, logBox);

  go.addEventListener('click', async () => {
    go.disabled = true; done.hidden = true; bar.hidden = false; bar.value = 0; logBox.hidden = false; logText.textContent = '';
    const log = t => { logText.textContent += String(t).replace(/\r/g, '') + (String(t).endsWith('\n') ? '' : '\n'); logText.scrollTop = logText.scrollHeight; };
    try {
      const f = await flash(async target => {
        const v = variantFor(manifest, target);
        if (!v) throw new Error(`this image is built for ${chipNames(image.profiles)}; the board on that port is an ${chipNames([target])}. Nothing was erased or written.`);
        state.textContent = `Fetching and checking the ${chipNames([target])} build…`;
        const parts = await loadParts(v, async name => { const r = await fetch(new URL(`${v.id}/${name}`, dir)); if (!r.ok) throw new Error(`${name}: ${r.status}`); return new Uint8Array(await r.arrayBuffer()); });
        // the settings chosen on the card go into their own partition, written with the firmware
        if (settings) parts.push({ name: 'settings', address: image.settings.offset, data: settingsPart(settings.read(target), image.settings.size) });
        return parts.sort((a, b) => a.address - b.address);
      }, { eraseAll: erase.checked, onLog: log, onPhase: t => { state.textContent = t + '…'; log('— ' + t); }, onProgress: (frac, name) => { bar.value = frac; state.textContent = `Writing ${name} (${Math.round(frac * 100)} %)…`; } });
      bar.value = 1;
      state.textContent = `Done in ${f.seconds} s: ${image.name} is on the ${f.chip.split(' (')[0]}${f.mac ? ' ' + f.mac : ''}.`;
      done.replaceChildren('The board has restarted. ', link('Open the tool and connect', './'), '. If it does not answer, tap RESET once.'); done.hidden = false;
    } catch (e) {
      const wrote = e.facts?.erase_ok === 'yes' && e.facts?.flash_ok !== 'yes';
      state.textContent = 'Not flashed: ' + (e.message || e) + (wrote ? ' The flash was erased before this failed, so the board is empty: flash again.' : '');
      state.classList.add('warn'); log('✖ ' + (e.message || e));
      if (/already open|Failed to open/i.test(String(e.message))) state.textContent += ' The port is in use: disconnect the tool (or close the other tab) and try again.';
    }
    bar.hidden = true; go.disabled = !canFlash;
  });
  return root;
}

/** The signal source's start-up settings, chosen before flashing. They can be changed later over serial (and kept with SAVE). */
function settingsForm(image) {
  const root = el('fieldset', 'fwsettings'); root.append(el('legend', null, 'Settings written with the firmware'));
  const box = (key, text, title, checked) => { const i = el('input'); i.type = 'checkbox'; i.checked = checked; const l = el('label', 'inline check'); l.title = title; l.append(i, ' ' + text); root.append(l); return i; };
  const num = (text, title, value, min, max) => { const i = el('input'); i.type = 'number'; i.value = value; i.min = min; i.max = max; const l = el('label', 'inline'); l.title = title; l.append(text + ' ', i); root.append(l); return i; };
  const d = DEFAULT_SETTINGS;
  const autostart = box('autostart', 'transmit from power-up', 'On: the board starts sending as soon as it has power, with no computer needed. Off: it stays silent until it is sent START, for tests that need to control the timing.', d.autostart);
  const ble = box('ble', 'BLE advertisements', 'On channels 37, 38 and 39, every 100 ms.', d.ble);
  const z154 = box('z154', '802.15.4 frames (ESP32-C5 only)', 'On channels 15, 20, 25 and 26, every 50 ms. Ignored on chips without that radio.', d.z154);
  const wifi = box('wifi', 'Wi‑Fi frames (experimental)', 'Raw frames on channels 1, 6 and 11 at 1 Mbit/s. Untested on real hardware: off unless you are testing it.', d.wifi);
  const cycle = box('cycle', 'one signal type at a time', 'On: each enabled signal type takes a 2 s turn. Off: all of them run at once and the radio arbitrates. Try on if the counters in STATUS? show failures.', d.cycle);
  const id = num('source ID', 'A number carried in every packet, to tell several sources apart.', d.id, 0, 65535);
  const power = num('power (dBm)', 'Transmit power for 802.15.4 and Wi‑Fi, -24 to 20. BLE uses the radio\'s default. Keep it low with the boards close together: a receiver a few centimetres away clips.', d.powerDbm, -24, 20);
  const cc = el('input'); cc.type = 'text'; cc.value = d.country; cc.size = 3; cc.maxLength = 2;
  const ccl = el('label', 'inline'); ccl.title = 'Two-letter country code for Wi‑Fi channel and power rules (US, DE, JP…). "01" is the world-safe default. You are responsible for transmitting within your local rules.'; ccl.append('Wi‑Fi country ', cc); root.append(ccl);
  root.append(el('p', 'hint', 'This image transmits. It uses short packets at a low rate, marks every packet as a test, and never uses 5 GHz channels that require radar detection (only ' + WIFI5_ALLOWED.join(', ') + ').'));
  return { root, read: () => ({ autostart: autostart.checked, ble: ble.checked, z154: z154.checked, wifi: wifi.checked, cycle: cycle.checked, id: Number(id.value), powerDbm: Number(power.value), country: cc.value.trim().toUpperCase() }) };
}

function planned(p) {
  const root = el('section', 'panel fwcard planned');
  root.append(el('h2', null, p.name), el('p', null, p.summary), facts([['Licence', p.licence], ['Status', 'planned, not built yet']]));
  return root;
}

try {
  const index = await getJson(new URL('index.json', BASE));
  const cards = await Promise.all(index.images.map(card));
  byId('fwCards').replaceChildren(...cards, ...(index.planned || []).map(planned));
  byId('fwStatus').textContent = `${index.images.length} image${index.images.length === 1 ? '' : 's'} available, ${(index.planned || []).length} planned.`;
} catch (e) {
  byId('fwStatus').textContent = 'The list of images is not on this copy of the site (firmware/index.json did not load). On a local copy, run "node tools/firmware_fetch.mjs" once; on the published site it is added when the site is deployed.';
  byId('fwStatus').classList.add('warn');
}

// ---- signal source control: talk to a board running the source image ----
// One command per line, one reply line each (STATUS? replies with JSON).
{
  const ui = { connect: byId('srcConnect'), disconnect: byId('srcDisconnect'), state: byId('srcState'), status: byId('srcStatus'), log: byId('srcLog'), cmd: byId('srcCmd'), send: byId('srcSend'), buttons: byId('srcButtons') };
  let port = null, reader = null, writer = null, buffer = '', waiting = null, timer = null, alive = false;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const log = t => { ui.log.textContent = (ui.log.textContent + t + '\n').split('\n').slice(-200).join('\n'); ui.log.scrollTop = ui.log.scrollHeight; };
  const setOn = on => { alive = on; ui.connect.hidden = on; ui.disconnect.hidden = !on; for (const b of [ui.send, ui.cmd, ...ui.buttons.querySelectorAll('button')]) b.disabled = !on; };
  async function pump() {
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buffer += dec.decode(value, { stream: true });
        let k; while ((k = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, k).replace(/\r/g, '').trim(); buffer = buffer.slice(k + 1); if (!line) continue; if (waiting) { const w = waiting; waiting = null; w(line); } else log('← ' + line); }
      }
    } catch { /* port closed or lost */ }
    if (alive) { ui.state.textContent = 'The port closed.'; await close(); }
  }
  // commands go one at a time: each waits for its single reply line
  let chain = Promise.resolve();
  const ask = (cmd, quiet = false) => (chain = chain.catch(() => {}).then(async () => {
    if (!writer) throw new Error('not connected');
    const reply = new Promise((res, rej) => { waiting = res; setTimeout(() => { if (waiting === res) { waiting = null; rej(new Error(`no answer to ${cmd}`)); } }, 2000); });
    await writer.write(enc.encode(cmd + '\n'));
    const line = await reply; if (!quiet) log(`→ ${cmd}\n← ${line}`);
    return line;
  }));
  function show(st) {
    const one = (name, r, extra) => `${name}: ${!r.on ? 'off' : !r.ready ? 'on, not ready' : 'on'}${r.on ? `, every ${r.interval} ms${extra}, ${r.sent} sent, ${r.failed} failed${r.failed ? ` (last error ${r.err})` : ''}` : ''}`;
    ui.status.replaceChildren(...[
      `${st.running ? 'Transmitting' : 'Silent (send START)'} · source ID ${st.id} · ${st.cycle ? `one type at a time, ${st.dwell_ms / 1000} s each, now ${st.now}` : 'all enabled types at once'} · power ${st.power} dBm · starts ${st.autostart ? 'at power-up' : 'on command'}`,
      one('BLE', st.ble, ', channels 37 38 39'),
      st.z154.supported ? one('802.15.4', st.z154, `, channels ${st.z154.channels.join(' ')}`) : '802.15.4: this chip has no 802.15.4 radio',
      one('Wi‑Fi', st.wifi, `, ${st.wifi.rate === 'CYCLE' ? 'every rate in turn' : st.wifi.rate + ' Mbit/s'}, channels ${[...st.wifi.channels, ...st.wifi.channels5.filter(Boolean)].join(' ')}, country ${st.country}`),
    ].map(t => el('li', null, t)));
  }
  async function refresh() { try { const line = await ask('STATUS?', true); if (line.startsWith('STATUS ')) show(JSON.parse(line.slice(7))); } catch (e) { ui.state.textContent = 'No answer: ' + e.message; } }
  async function close() {
    setOn(false); clearInterval(timer);
    try { await reader?.cancel(); } catch {} try { writer?.releaseLock(); } catch {} try { await port?.close(); } catch {}
    port = reader = writer = null;
  }
  ui.connect.addEventListener('click', async () => {
    try {
      port = await navigator.serial.requestPort(); await port.open({ baudRate: 115200 });
      reader = port.readable.getReader(); writer = port.writable.getWriter(); buffer = ''; setOn(true); pump();
      const info = await ask('INFO');
      if (!/^XWSRC\b/.test(info)) { ui.state.textContent = `That board is not running the signal source (it answered "${info.slice(0, 40)}"). Flash the Signal source image first.`; await close(); return; }
      const [, proto, chip, id] = info.split(' ');
      ui.state.textContent = `Connected: signal source on ${chip}, ID ${id}, protocol ${proto}. ${(await ask('VERSION?', true)).replace(/^VERSION /, '')}`;
      await refresh(); timer = setInterval(refresh, 2000);
    } catch (e) { ui.state.textContent = /No port selected/i.test(e.message) ? 'No port chosen.' : 'Could not connect: ' + e.message + (/open/i.test(e.message) ? ' (is the tool or another tab holding the port?)' : ''); await close(); }
  });
  ui.disconnect.addEventListener('click', async () => { await close(); ui.state.textContent = 'Disconnected.'; });
  const run = async cmd => { try { await ask(cmd); await refresh(); } catch (e) { log('✖ ' + e.message); } };
  // a button sends its command; one with several (data-cmds, separated by ;) sends them in order
  ui.buttons.addEventListener('click', async e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.cmd) run(b.dataset.cmd); else if (b.dataset.cmds) for (const c of b.dataset.cmds.split(';')) await run(c.trim()); });
  const sendTyped = () => { const c = ui.cmd.value.trim(); if (c) { ui.cmd.value = ''; run(c); } };
  ui.send.addEventListener('click', sendTyped); ui.cmd.addEventListener('keydown', e => { if (e.key === 'Enter') sendTyped(); });
  ui.connect.disabled = !canFlash; setOn(false);
}

initSnifferPanel({ canSerial: canFlash });
initTonePanel({ canSerial: canFlash });
