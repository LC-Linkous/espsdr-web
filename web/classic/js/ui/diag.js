'use strict';

/*
 * diag.js — the Diagnostics card. "Collect sample" records what the board
 * answers to a fixed set of text commands (with timing), runs three timed
 * test captures, and bundles it with browser and session details into a JSON
 * meant to be attached to a bug report. It changes nothing on the board:
 * every command is a query, and the test captures use the page's current
 * settings. Commands queue behind the capture in flight (the board-I/O
 * lock), so timings include that wait — representative of what the page
 * itself experiences.
 *
 * In the simulator the command section is marked as not sent; during replay
 * the card is disabled (there is no board to ask).
 */

import { $ } from '../plot/dom.js';

export const DIAG_COMMANDS = ['INFO', 'CAPS', 'VERSION?', 'TRANSPORT?', 'LIMITS?', 'GAIN?', 'GPIO?', 'RANGE?'];

/** Everything below is plain data collection — the UI wraps it. */
export async function collectDiagnostics({ radio, session, settings, version = 'dev' }) {
  const out = {
    tool: 'espsdr-web', version,
    generated: new Date().toISOString(),
    page: typeof location !== 'undefined' ? location.href : null,
    note: 'Collected by the Diagnostics card. Nothing on the board was changed. Command timings include waiting for any capture in flight.',
    browser: typeof navigator !== 'undefined' ? {
      userAgent: navigator.userAgent,
      webSerial: !!navigator.serial,
      secureContext: typeof isSecureContext !== 'undefined' ? isSecureContext : null,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    } : null,
    session: {
      simulated: !!session.simulated, replay: !!session.replay,
      device: radio.deviceName ?? null, family: radio.family ?? null,
      rates: radio.rxRates ?? null, bandwidth: radio.bwLimits ?? null,
      gain: radio.hasGain ? { min: radio.gainMin, max: radio.gainMax } : null,
      gpio: radio.gpioPins ?? null,
      settings: settings(),
    },
    commands: [],
    captures: [],
  };

  for (const cmd of DIAG_COMMANDS) {
    if (!radio.send) { out.commands.push({ cmd, skipped: 'simulator: commands are not sent' }); continue; }
    const t0 = performance.now();
    try {
      const { lines } = await radio.send(cmd);
      out.commands.push({ cmd, ms: Math.round(performance.now() - t0), lines });
    } catch (e) {
      out.commands.push({ cmd, ms: Math.round(performance.now() - t0), error: String(e.message || e) });
    }
  }

  const runs = [settings(), settings(), { ...settings(), fft: 512 }];
  for (const s of runs) {
    const t0 = performance.now();
    try {
      const cap = await radio.capture(s);
      out.captures.push({
        settings: { frequency: s.frequency, rate: s.rate, fft: s.fft, bits: s.bits, gainMode: s.gainMode },
        ms: Math.round(performance.now() - t0),
        captureUs: cap.captureUs, samples: cap.samples, retries: cap.retries,
        peakMHz: +(cap.peakHz / 1e6).toFixed(2), peakDb: +cap.peakDb.toFixed(1),
      });
    } catch (e) {
      out.captures.push({ settings: s, ms: Math.round(performance.now() - t0), error: String(e.message || e) });
    }
  }
  return out;
}

export function initDiag({ log, session, settings, version }) {
  const ui = { collect: $('#diagCollect'), download: $('#diagDownload'), status: $('#diagStatus') };
  let result = null, lastUrl = null, busy = false;

  function refresh() {
    ui.collect.disabled = busy || !session.connected || session.replay;
    ui.download.disabled = !result;
    if (!session.connected && !result) ui.status.textContent = session.replay ? 'Replaying — there is no board to ask.' : 'Connect a board (or the simulator) first.';
  }

  ui.collect.addEventListener('click', async () => {
    const radio = session.radio;
    if (!radio || busy) return;
    busy = true; refresh();
    ui.status.textContent = 'collecting…';
    try {
      result = await collectDiagnostics({ radio, session, settings, version });
      const answered = result.commands.filter(c => c.lines).length;
      const capsOk = result.captures.filter(c => !c.error);
      const avg = capsOk.length ? Math.round(capsOk.reduce((a, c) => a + c.ms, 0) / capsOk.length) : null;
      const retries = capsOk.reduce((a, c) => a + (c.retries || 0), 0);
      ui.status.textContent = result.session.simulated
        ? `simulator sample: ${capsOk.length}/3 test captures, ~${avg} ms each`
        : `${answered}/${result.commands.length} commands answered · ${capsOk.length}/3 test captures ok, ~${avg} ms each${retries ? `, ${retries} retries` : ''}`;
      log('[diag] sample collected — Download JSON and attach it to a bug report');
    } catch (e) {
      ui.status.textContent = 'collect failed: ' + e.message;
      log('⚠ [diag] ' + e.message);
    }
    busy = false; refresh();
  });

  ui.download.addEventListener('click', () => {
    if (!result) return;
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(new Blob([JSON.stringify(result, null, 1)], { type: 'application/json' }));
    const name = `espsdr-diag-${result.generated.replace(/[:T]/g, '-').slice(0, 19)}.json`;
    const a = document.createElement('a'); a.href = lastUrl; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    log(`[diag] ${name}`);
  });

  refresh();
  return { refresh };
}
