// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Settings tab: remember the page's controls between visits, reset them,
 * and move them between machines as a small JSON file.
 *
 * A "setting" is the value of one control, keyed by its element id. Applying
 * a setting sets the control and fires the same events a person would, so
 * every existing listener reacts as usual and nothing needs to know where the
 * value came from. Order matters in two places and the list reflects it: the
 * decoder's options come before the decoder, and the calibration offset
 * before the level unit.
 */
export const SETTING_IDS = [
  'freq', 'rate', 'agc', 'gain',
  'floor', 'range', 'avgmode', 'bands', 'hold', 'persist',
  'bw', 'fft', 'win', 'iqcorrect', 'bits', 'calOffset', 'levelUnit',
  'occband', 'occthr', 'occwin', 'tdmode', 'tdwin', 'wfSize', 'wfRow', 'iqMode', 'specSize', 'tdSource', 'cmpWindow',
  'recMode', 'pktFormat', 'decAuto', 'decOptRate', 'decDecoder',
];
const KEY = 'espsdr-web.settings', KEY_REMEMBER = 'espsdr-web.remember';

/**
 * Keep only known ids with the right type of value. `kinds` maps id →
 * 'checkbox' | 'value'. Anything else in the input (a hand-edited or foreign
 * file) is dropped, and the dropped keys are reported.
 */
export function sanitize(raw, kinds) {
  const settings = {}, dropped = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { settings, dropped };
  for (const [id, v] of Object.entries(raw)) {
    const kind = kinds[id];
    if (kind === 'checkbox' && typeof v === 'boolean') settings[id] = v;
    else if (kind === 'value' && (typeof v === 'string' || typeof v === 'number') && String(v).length <= 64) settings[id] = String(v);
    else dropped.push(id);
  }
  return { settings, dropped };
}

/** The settings file. `parseFile` accepts it back, or a bare { id: value } object. */
export const buildFile = (settings, version) => JSON.stringify({ app: 'espsdr-web', kind: 'settings', version, saved: new Date().toISOString(), settings }, null, 2) + '\n';
export function parseFile(text) {
  const data = JSON.parse(text);
  if (data && typeof data === 'object' && data.settings && typeof data.settings === 'object') {
    if (data.app && data.app !== 'espsdr-web') throw new Error(`this file is for ${data.app}, not espsdr-web`);
    return data.settings;
  }
  return data;
}

export function initSettings({ log, version }) {
  const el = id => document.getElementById(id);
  const ui = { remember: el('setRemember'), exportBtn: el('setExport'), importBtn: el('setImport'), file: el('setImportFile'), reset: el('setReset'), status: el('setStatus') };
  const controls = SETTING_IDS.map(id => [id, el(id)]).filter(([, e]) => e);
  const kinds = Object.fromEntries(controls.map(([id, e]) => [id, e.type === 'checkbox' ? 'checkbox' : 'value']));
  const store = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    set(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* not remembered, still works */ } },
    drop(key) { try { localStorage.removeItem(key); } catch { /* nothing stored */ } },
  };
  const say = text => { ui.status.textContent = text; };

  const read = () => Object.fromEntries(controls.map(([id, e]) => [id, e.type === 'checkbox' ? e.checked : e.value]));
  const defaults = read();                       // the page as authored, before anything is restored

  /** Set controls from { id: value }; returns the ids that changed. Only listed ids if `only` is given. */
  function apply(settings, only = null) {
    const changed = [];
    for (const [id, e] of controls) {
      if (!(id in settings) || (only && !only.includes(id))) continue;
      const v = settings[id];
      if (e.type === 'checkbox') { if (e.checked === v) continue; e.checked = v; }
      else {
        if (e.value === v) continue;
        if (e.tagName === 'SELECT' && ![...e.options].some(o => o.value === v)) continue;   // e.g. a rate this board lacks
        e.value = v;
        e.dispatchEvent(new Event('input', { bubbles: true }));
      }
      e.dispatchEvent(new Event('change', { bubbles: true }));
      changed.push(id);
    }
    return changed;
  }

  let applying = false, timer = null;
  function save() {
    if (applying || !ui.remember.checked) return;
    clearTimeout(timer);
    timer = setTimeout(() => store.set(KEY, read()), 250);
  }
  const withoutSaving = fn => { applying = true; try { return fn(); } finally { applying = false; } };

  // Any change to a control, by hand or by the page firing the control's events.
  document.addEventListener('change', e => { if (e.target.id in kinds) save(); });
  document.addEventListener('input', e => { if (e.target.id in kinds) save(); });

  ui.remember.checked = store.get(KEY_REMEMBER) !== false;
  ui.remember.addEventListener('change', () => {
    store.set(KEY_REMEMBER, ui.remember.checked);
    if (ui.remember.checked) { store.set(KEY, read()); say('Settings will be remembered on this device.'); }
    else { store.drop(KEY); say('Stored settings were removed; nothing is remembered.'); }
  });

  ui.reset.addEventListener('click', () => {
    const changed = withoutSaving(() => apply(defaults));
    if (ui.remember.checked) store.set(KEY, read());
    say(changed.length ? `Reset ${changed.length} setting${changed.length === 1 ? '' : 's'} to the defaults.` : 'Already at the defaults.');
    log(`[settings] reset to defaults (${changed.length} changed)`);
  });

  let lastUrl = null;
  ui.exportBtn.addEventListener('click', () => {
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(new Blob([buildFile(read(), version)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = lastUrl; a.download = 'espsdr-web-settings.json'; a.click();
    say('Saved espsdr-web-settings.json.');
  });
  ui.importBtn.addEventListener('click', () => ui.file.click());
  ui.file.addEventListener('change', async () => {
    const file = ui.file.files[0]; ui.file.value = '';
    if (!file) return;
    try {
      const { settings, dropped } = sanitize(parseFile(await file.text()), kinds);
      if (!Object.keys(settings).length) throw new Error('no settings this page knows were found in it');
      const changed = withoutSaving(() => apply(settings));
      if (ui.remember.checked) store.set(KEY, read());
      say(`Imported ${file.name}: ${changed.length} changed${dropped.length ? `, ${dropped.length} unknown ignored` : ''}.`);
      log(`[settings] imported ${file.name} (${changed.length} changed${dropped.length ? `, ignored: ${dropped.join(', ')}` : ''})`);
    } catch (e) { say(`Could not import ${file.name}: ${e.message}`); log(`⚠ [settings] ${file.name}: ${e.message}`); }
  });

  // Restore on load. Options that depend on the board (rate, analog filter)
  // may not exist yet; restore(ids) is called again once a board has reported.
  const stored = () => ui.remember.checked ? sanitize(store.get(KEY), kinds).settings : {};
  const restore = (only = null) => withoutSaving(() => apply(stored(), only));
  const restored = restore();
  if (restored.length) log(`[settings] restored ${restored.length} remembered setting${restored.length === 1 ? '' : 's'}`);

  return { save, restore, read };
}
