// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Board tab: what the connected board reported about itself when it was
 * negotiated, in readable form, plus a control for the GPIO pins the firmware
 * exposes. Nothing here asks the board anything new except a GPIO change.
 */
import { $ } from '../plot/dom.js';
import { PROTOCOL_BASELINE } from '../device/espsdr.js';

const mhz = hz => `${hz / 1e6}`;

/** Label / value pairs for the current source. Pure, so it can be tested without a page. */
export function boardFacts(radio, session, baseline = PROTOCOL_BASELINE) {
  if (!radio || !session.connected) return [];
  const source = session.replay ? 'Recording' : session.simulated ? 'Simulator' : 'Board';
  const facts = [['Source', source]];
  if (radio.deviceName) facts.push(['Device', radio.deviceName]);
  if (radio.identity) facts.push(['Firmware reply', radio.identity]);
  if (session.replay) return facts;
  if (radio.protocol != null && !session.simulated) {
    facts.push(['Protocol', radio.protocol === baseline ? `${radio.protocol} (the version this page is tested against)`
      : `${radio.protocol}, but this page is tested against ${baseline}: ${radio.protocol > baseline ? 'the firmware is newer than the page' : 'the firmware is older than the page'}`]);
  }
  if (radio.build && !session.simulated) {
    const b = radio.build, rev = b.revision ? b.revision.slice(0, 7) + (b.revision.endsWith('-dirty') ? ' (modified)' : '') : 'unknown';
    facts.push(['Firmware build', [`revision ${rev}`, b.build_timestamp || b.build_date, b.profile && `profile ${b.profile}`].filter(Boolean).join(' · ')]);
  } else if (!session.simulated && radio.caps?.length) facts.push(['Firmware build', 'not reported (this firmware has no VERSION query)']);
  if (radio.maxSamples) facts.push(['Burst length', `up to ${radio.maxSamples} samples`]);
  if (radio.caps?.length) facts.push(['Capabilities', radio.caps.join(' ')]);
  if (radio.rxRates?.length) facts.push(['Sample rates', radio.rxRates.map(mhz).join(', ') + ' MS/s']);
  if (radio.sampleBits?.length) facts.push(['Sample depth', radio.sampleBits.join(' or ') + '-bit I/Q']);
  if (radio.gainMax != null && !session.simulated) {
    facts.push(['Gain', radio.hasGain === false ? 'not adjustable'
      : `index ${radio.gainMin} to ${radio.gainMax}, step ${radio.gainStep}${radio.hasHwAgc ? ', hardware AGC available' : ''}`]);
  }
  if (!session.simulated) {
    facts.push(['Analog filter', radio.bwLimits ? `${radio.bwLimits[0]} to ${radio.bwLimits[1]} MHz, step ${radio.bwLimits[2]}` : 'not adjustable']);
    facts.push(['GPIO', radio.hasGpio && radio.gpioPins?.length ? radio.gpioPins.map(p => p.pin).join(', ') : 'none exposed']);
  }
  return facts;
}

const PIN_STATES = [['Z', 'Float'], ['0', 'Low'], ['1', 'High']];
// Pins the chip samples at reset to choose its boot mode (Espressif's datasheets
// call them strapping pins). Driving one is harmless while running, but a level
// left on it can stop the board booting normally at the next reset. Listed only
// for the families where this has been checked against the datasheet.
export const BOOT_PINS = { C3: [2, 8, 9], S3: [0, 3, 45, 46] };

export function initBoard({ session, log }) {
  const ui = { empty: $('#boardEmpty'), facts: $('#boardFacts'), gpio: $('#boardGpio'), pins: $('#gpioPins') };

  function renderPins(radio) {
    const live = session.connected && !session.simulated && !session.replay;
    const pins = live && radio.hasGpio ? radio.gpioPins || [] : [];
    ui.gpio.hidden = !pins.length;
    ui.pins.replaceChildren(...pins.map(p => {
      const row = document.createElement('div'); row.className = 'gpiorow'; row.setAttribute('role', 'group'); row.setAttribute('aria-label', `GPIO ${p.pin}`);
      const name = document.createElement('span'); name.textContent = `GPIO ${p.pin}`; row.appendChild(name);
      if ((BOOT_PINS[radio.family] || []).includes(p.pin)) {
        row.classList.add('bootpin');
        row.title = 'Boot-mode pin: the chip reads it at reset. Leave it floating unless you know what is wired to it.';
        name.textContent += ' · boot';
      }
      for (const [state, label] of PIN_STATES) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'small';
        b.textContent = label; b.setAttribute('aria-pressed', String(p.state === state));
        b.addEventListener('click', async () => {
          try { await radio.setGpio(p.pin, state); log(`[board] GPIO ${p.pin} → ${label.toLowerCase()}`); }
          catch (e) { log(`⚠ [board] GPIO ${p.pin}: ${e.message}`); }
          refresh();
        });
        row.appendChild(b);
      }
      return row;
    }));
  }

  function refresh() {
    const radio = session.radio, facts = boardFacts(radio, session);
    ui.empty.hidden = facts.length > 0; ui.facts.hidden = !facts.length;
    ui.facts.replaceChildren(...facts.flatMap(([k, v]) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = v; return [dt, dd];
    }));
    if (radio) renderPins(radio); else { ui.gpio.hidden = true; ui.pins.replaceChildren(); }
  }

  refresh();
  return { refresh };
}
