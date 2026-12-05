'use strict';

/*
 * recorder.js — the Recording panel: Record / Stop / Download (.sigmf) and
 * "Replay a recording…", which hands the chosen file(s) back to app.js to
 * start a SigmfPlayer source.
 */

import { $ } from '../plot/dom.js';
import { SigmfRecorder } from '../record/sigmf.js';

const fmtBytes = b => b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1024) + ' kB';

const STAGE_CAP = 128;   // bursts held awaiting a decode verdict before the oldest is dropped

export function initRecorder({ log, session, onReplayFiles, decoderActive = () => false }) {
  const recorder = new SigmfRecorder();
  let lastUrl = null;
  const staged = new Map();   // seq → prepared burst, in record-on-decode mode
  let kept = 0, dropped = 0;  // on-decode tallies since the last Record

  const onDecodeMode = () => $('#recMode').value === 'on-decode';

  recorder.onChange = r => {
    const st = $('#recStatus');
    $('#recStart').disabled = r.recording || !session.connected || session.replay;
    $('#recStart').classList.toggle('on', r.recording);
    $('#recStop').disabled = !r.recording;
    $('#recDownload').disabled = r.count === 0;
    $('#recMode').disabled = r.recording;
    if (r.recording && onDecodeMode()) {
      const warn = decoderActive() ? '' : ' — turn a decoder on, or nothing will be kept';
      st.textContent = `recording on decode · ${r.count} kept · ${staged.size} staged · ${dropped} dropped · ${fmtBytes(r.bytes)}${warn}`;
      st.className = 'recstatus on';
    } else if (r.recording) { st.textContent = `recording · ${r.count} bursts · ${fmtBytes(r.bytes)} · ${r.rate / 1e6} MS/s`; st.className = 'recstatus on'; }
    else if (r.count) { st.textContent = `${r.count} bursts · ${fmtBytes(r.bytes)} ready to download (.sigmf)`; st.className = 'recstatus'; }
    else { st.textContent = session.replay ? 'Replaying — recording is off.' : session.connected ? 'Ready to record.' : 'Connect or start the simulator, then record.'; st.className = 'recstatus'; }
  };

  $('#recStart').addEventListener('click', () => {
    recorder.start(); staged.clear(); kept = 0; dropped = 0;
    log(`[record] recording${onDecodeMode() ? ' (only bursts that decode)' : ''}${session.simulated ? ' (simulator)' : ''}`);
    if (onDecodeMode() && !decoderActive()) log('⚠ [record] on-decode mode needs a decoder on — nothing will be kept until you pick one');
  });
  $('#recStop').addEventListener('click', () => { recorder.stop(); staged.clear(); log(`[record] stopped: ${recorder.count} bursts`); });
  $('#recDownload').addEventListener('click', () => {
    try {
      const { name, bytes } = recorder.toArchive();
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/x-tar' }));
      const a = document.createElement('a'); a.href = lastUrl; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      log(`[record] ${name} (${fmtBytes(bytes.length)})`);
    } catch (e) { log('⚠ ' + e.message); }
  });

  $('#replayLoad').addEventListener('click', () => $('#replayFile').click());
  $('#replayFile').addEventListener('change', async () => {
    const files = [...($('#replayFile').files || [])];
    $('#replayFile').value = '';
    if (!files.length) return;
    const loaded = [];
    for (const f of files) loaded.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    onReplayFiles(loaded);
  });

  const rateChangeMsg = () => log('⚠ [record] stopped: the sample rate or bit depth changed — a SigMF file holds one of each. Download, then record again.');

  return {
    recorder,
    refresh: () => recorder.onChange(recorder),
    /** The capture loop hands every live frame here (before the decoder takes iq). */
    push(cap) {
      if (!recorder.recording) return;
      if (!onDecodeMode()) {
        if (!recorder.push(cap)) rateChangeMsg();
        return;
      }
      // Record-on-decode: quantize now (iq is still live), hold until the
      // decoder's verdict for this seq arrives.
      const prepared = recorder.prepare(cap);
      if (!prepared) { rateChangeMsg(); return; }
      staged.set(cap.seq, prepared);
      while (staged.size > STAGE_CAP) { staged.delete(staged.keys().next().value); dropped++; }
      recorder.onChange(recorder);
    },
    /** The decoder worker's verdict for a burst (from packets' onResult). */
    onDecode(seq, interesting) {
      const prepared = staged.get(seq);
      if (!prepared) return;               // not ours, or already evicted
      staged.delete(seq);
      if (interesting) { recorder.commit(prepared); kept++; } else { dropped++; recorder.onChange(recorder); }
    },
  };
}
