// SPDX-License-Identifier: GPL-3.0-only
/**
 * The dark / light theme toggle, shared by the tool and the About page.
 * Dark is the default; the choice is remembered. The page's <head> applies a
 * remembered light theme before first paint, so this only wires the button.
 */
const KEY = 'espsdr-web.theme';

export function initTheme(btn) {
  const root = document.documentElement;
  const show = () => {
    const light = root.dataset.theme === 'light';
    btn.textContent = light ? 'Dark theme' : 'Light theme';
    btn.setAttribute('aria-pressed', String(light));
  };
  btn.addEventListener('click', () => {
    const light = root.dataset.theme !== 'light';
    if (light) root.dataset.theme = 'light'; else delete root.dataset.theme;
    try { localStorage.setItem(KEY, light ? 'light' : 'dark'); } catch { /* not remembered, still switches */ }
    show();
  });
  show();
}
