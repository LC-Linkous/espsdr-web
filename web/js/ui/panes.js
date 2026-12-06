// SPDX-License-Identifier: GPL-3.0-only
/**
 * The plot area as 1, 2 or 4 windows, each showing one view.
 *
 * Same idea as the windows in nanovna-web, with one difference: here every
 * view is an existing block of DOM (its canvas, its own tools and readout)
 * that the plot code already draws into, so a window does not own a canvas —
 * it adopts a view's block. A view can therefore be on screen once; choosing
 * a view that another window is showing swaps the two.
 *
 * Views not on screen are parked in `store` (a hidden element). Their
 * canvases have no size there, so drawing into them costs next to nothing.
 */
const LAYOUTS = [1, 2, 4];

/**
 * @param container  element that receives the windows
 * @param store      hidden element holding the `.viewblock[data-view][data-label]` blocks
 * @param opts.key       localStorage key for the remembered layout
 * @param opts.defaults  view key for each window, in window order
 * @param opts.layout    how many windows to start with when nothing is remembered
 * @param opts.onChange  called with the layout (1, 2 or 4) after any layout or view change
 */
export function createPanes(container, store, { key = 'panes', defaults = [], layout = 1, onChange = () => {} } = {}) {
  const blocks = new Map([...store.querySelectorAll('.viewblock')].map(b => [b.dataset.view, b]));
  const keys = [...blocks.keys()];
  const st = { layout: LAYOUTS.includes(layout) ? layout : 1, views: [0, 1, 2, 3].map(i => blocks.has(defaults[i]) ? defaults[i] : keys[i % keys.length]) };
  try {
    const s = JSON.parse(localStorage.getItem(key) || 'null');
    if (s && LAYOUTS.includes(s.layout) && Array.isArray(s.views)) {
      st.layout = s.layout;
      st.views = st.views.map((v, i) => blocks.has(s.views[i]) ? s.views[i] : v);
    }
  } catch { /* storage unavailable: start from the defaults */ }
  const save = () => { try { localStorage.setItem(key, JSON.stringify(st)); } catch { /* not remembered, still works */ } };

  /** Each visible window needs a different view; later windows give way. */
  function dedupe() {
    const used = new Set();
    for (let i = 0; i < st.layout; i++) {
      if (used.has(st.views[i])) st.views[i] = keys.find(k => !used.has(k) && !st.views.slice(i + 1, st.layout).includes(k)) ?? keys.find(k => !used.has(k)) ?? st.views[i];
      used.add(st.views[i]);
    }
  }

  function build() {
    dedupe();
    for (const b of blocks.values()) store.appendChild(b);          // park everything first
    container.replaceChildren();
    container.dataset.layout = st.layout;
    for (let i = 0; i < st.layout; i++) {
      const pane = document.createElement('section');
      pane.className = 'pane'; pane.dataset.view = st.views[i];
      const head = document.createElement('div');
      head.className = 'pane-head'; head.setAttribute('role', 'group'); head.setAttribute('aria-label', `Window ${i + 1} view`);
      for (const k of keys) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'small paneview'; b.textContent = blocks.get(k).dataset.label || k;
        b.setAttribute('aria-pressed', String(st.views[i] === k));
        b.addEventListener('click', () => setView(i, k));
        head.appendChild(b);
      }
      pane.append(head, blocks.get(st.views[i]));
      container.appendChild(pane);
    }
    save(); onChange(st.layout);
  }

  function setView(i, k) {
    if (!blocks.has(k) || i >= st.layout || st.views[i] === k) return;
    const other = st.views.findIndex((v, j) => j < st.layout && v === k);
    if (other >= 0) st.views[other] = st.views[i];                  // already on screen: swap
    st.views[i] = k;
    build();
  }

  /** Make sure view `k` is on screen: a second window if there is only one, otherwise the last window. */
  function ensure(k) {
    if (!blocks.has(k) || st.views.slice(0, st.layout).includes(k)) return;
    if (st.layout === 1) st.layout = 2;
    st.views[st.layout - 1] = k;
    build();
  }

  function setLayout(n) { if (LAYOUTS.includes(n) && n !== st.layout) { st.layout = n; build(); } }

  /** Hand every view back to the store and empty the windows, e.g. while another workspace borrows some views. */
  function park() {
    for (const b of blocks.values()) store.appendChild(b);
    container.replaceChildren();
  }

  build();
  return { get layout() { return st.layout; }, viewOf: i => st.views[i], setLayout, setView, ensure, park, refresh: build, block: k => blocks.get(k) || null };
}
