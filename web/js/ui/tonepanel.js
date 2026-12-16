// SPDX-License-Identifier: GPL-3.0-only
/**
 * The Firmware page's panel for a board running the test tone image: a steady
 * carrier at a chosen frequency and attenuation, or a run of test packets.
 * The board stops any output by itself after its hold time; the panel shows
 * the countdown and turns the output off when it disconnects.
 */
import { LinePort } from '../device/lineport.js';

const byId = id => document.getElementById(id);
/** The command for a carrier: frequency in MHz (even, 2402 to 2480) and attenuation in dB (quarter-dB steps). */
export const toneCommand = (mhz, attenDb) => `TONE MHZ ${mhz} ${Math.round(attenDb * 4)}`;
/** The command for Wi-Fi test packets. */
export const packetCommand = (channel, rate, attenDb, bytes) => `PKT WIFI ${channel} ${rate} ${Math.round(attenDb * 4)} ${bytes}`;
/** One line for a STATUS reply. */
export function describeTone(st) {
  if (st.output === 'off') return `Nothing on the air. ${st.starts} started so far, ${st.auto_stops} stopped by the timer.`;
  const what = st.output.startsWith('tone') ? 'Carrier' : st.output === 'pkt-wifi' ? `Wi‑Fi test packets at ${st.rate}${/^MCS/.test(st.rate) ? '' : ' Mbit/s'}` : 'BLE test packets';
  return `${what} on ${st.mhz} MHz` + (st.output === 'pkt-ble' ? '' : `, ${st.atten_qdb / 4} dB below full power`) + `; stops by itself in ${st.left_s} s.`;
}

export function initTonePanel({ canSerial }) {
  const ui = Object.fromEntries(['Connect', 'Disconnect', 'State', 'Status', 'Controls', 'Mhz', 'Atten', 'Hold', 'Start', 'Off', 'PktCh', 'PktRate', 'PktStart'].map(k => [k, byId('tone' + k)]));
  let timer = null;
  const setOn = on => { ui.Connect.hidden = on; ui.Disconnect.hidden = !on; for (const b of ui.Controls.querySelectorAll('button, select, input')) b.disabled = !on; };
  const port = new LinePort({ onClose: () => { clearInterval(timer); setOn(false); ui.State.textContent = 'The port closed. The board stops its output by itself when the hold time runs out.'; } });
  async function refresh() { try { const line = await port.ask('STATUS?'); if (line.startsWith('STATUS ')) ui.Status.textContent = describeTone(JSON.parse(line.slice(7))); } catch (e) { ui.State.textContent = 'No answer: ' + e.message; } }
  async function send(cmd) {
    try {
      const hold = await port.ask('HOLD ' + ui.Hold.value); if (!hold.startsWith('OK')) { ui.State.textContent = 'The board refused the hold time: ' + hold; return; }
      const line = await port.ask(cmd);
      ui.State.textContent = line.startsWith('OK') ? line.slice(3) + '.' : `The board refused ${cmd}: ${line}`;
      await refresh();
    } catch (e) { ui.State.textContent = e.message; }
  }
  ui.Connect.addEventListener('click', async () => {
    try {
      await port.connect(); setOn(true);
      const info = await port.ask('INFO');
      if (!/^XWTONE\b/.test(info)) { ui.State.textContent = `That board is not running the test tone image (it answered "${info.slice(0, 40)}"). Flash the Test tone image first.`; await port.close(); setOn(false); return; }
      ui.State.textContent = `Connected: test tone on ${info.split(' ')[2]}.`;
      await refresh(); timer = setInterval(refresh, 1000);
    } catch (e) { ui.State.textContent = /No port selected/i.test(e.message) ? 'No port chosen.' : 'Could not connect: ' + e.message; await port.close(); setOn(false); }
  });
  ui.Disconnect.addEventListener('click', async () => { clearInterval(timer); await port.close('OFF'); setOn(false); ui.State.textContent = 'Disconnected; the output was turned off.'; ui.Status.textContent = ''; });
  ui.Start.addEventListener('click', () => send(toneCommand(Number(ui.Mhz.value), Number(ui.Atten.value))));
  ui.PktStart.addEventListener('click', () => send(packetCommand(Number(ui.PktCh.value), ui.PktRate.value, Number(ui.Atten.value), 100)));
  ui.Off.addEventListener('click', async () => { try { await port.ask('OFF'); ui.State.textContent = 'Off.'; await refresh(); } catch (e) { ui.State.textContent = e.message; } });
  ui.Connect.disabled = !canSerial; setOn(false);
}
