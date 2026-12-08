// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Firmware page: one card per image in firmware/index.json, and flashing
 * the image's build for whatever chip is on the chosen port.
 */
import { initTheme } from './ui/theme.js';
import { variantFor, chipNames, manifestProblems, loadParts, sourceLinks } from './ui/firmware.js';
import { flash } from '../flasher/flasher.js';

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
    ['Changes from that source', image.source ? (image.source.modified ? 'see the provenance file' : 'none: built as it is') : null],
    ['Built', first ? `${first.build_timestamp || first.build_date || 'date not recorded'}` : null],
  ]));
  const state = el('p', 'fwstate'); root.append(state);
  if (!manifest) { state.textContent = 'Not built yet: nothing to flash. Run the "Build firmware" workflow in the repository\'s Actions tab, then deploy the site.'; state.classList.add('warn'); return root; }
  if (problems.length) { state.textContent = 'This build does not pass its checks, so it is not offered: ' + problems.join('; ') + '.'; state.classList.add('warn'); return root; }
  state.textContent = 'Ready. The chip on the port you choose is detected, and its build is the one written.';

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
        return loadParts(v, async name => { const r = await fetch(new URL(`${v.id}/${name}`, dir)); if (!r.ok) throw new Error(`${name}: ${r.status}`); return new Uint8Array(await r.arrayBuffer()); });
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
