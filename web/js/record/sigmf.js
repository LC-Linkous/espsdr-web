'use strict';

/*
 * sigmf.js — write and read SigMF recordings of burst captures.
 *
 * A recording is a SigMF archive: a tar file named <name>.sigmf holding
 * <name>.sigmf-meta (JSON) and <name>.sigmf-data (interleaved I/Q).
 * 8-bit captures are stored as ci8 and 10-bit as ci16_le, scaled so the
 * stored integers are exactly the values the board sent — record → replay
 * is bit-identical.
 *
 * Bursts have gaps between them, which SigMF represents as one entry in
 * `captures` per burst: `core:sample_start` marks where each burst begins in
 * the data file, and `core:frequency` / `core:datetime` can change per burst.
 * The sample rate is global in SigMF, so a recording holds one rate; the
 * recorder stops itself if the rate or bit depth changes mid-recording.
 *
 * espsdr:* fields are this project's extension namespace (gain, filter,
 * capture time). The same files open in any SigMF-aware tool; siglang tools
 * that only read a plain .sigmf-data + .sigmf-meta pair can untar the archive.
 */

export const SIGMF_VERSION = '1.0.0';

// ---- tiny tar (ustar) ----
const enc = new TextEncoder();

function tarHeader(name, size) {
  const h = new Uint8Array(512);
  const put = (s, off, len) => { const b = enc.encode(s); h.set(b.subarray(0, len), off); };
  put(name, 0, 100);
  put('0000644\0', 100, 8);
  put('0000000\0', 108, 8);
  put('0000000\0', 116, 8);
  put(size.toString(8).padStart(11, '0') + ' ', 124, 12);
  put(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + ' ', 136, 12);
  h.fill(32, 148, 156);              // checksum field counts as spaces
  h[156] = 48;                        // typeflag '0'
  put('ustar\0', 257, 6); put('00', 263, 2);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

/** entries: [{name, bytes:Uint8Array}] → one tar as a Uint8Array. */
export function tar(entries) {
  const parts = [];
  for (const { name, bytes } of entries) {
    parts.push(tarHeader(name, bytes.length), bytes);
    const pad = (512 - bytes.length % 512) % 512;
    if (pad) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(1024));
  let total = 0; for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0; for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** tar bytes → [{name, bytes}]. Tolerates any ustar/pre-posix writer. */
export function untar(bytes) {
  const dec = new TextDecoder();
  const out = [];
  let off = 0;
  while (off + 512 <= bytes.length) {
    const block = bytes.subarray(off, off + 512);
    if (block.every(b => b === 0)) break;
    const name = dec.decode(block.subarray(0, 100)).replace(/\0.*$/, '');
    const size = parseInt(dec.decode(block.subarray(124, 136)).replace(/\0.*$/, '').trim(), 8);
    if (!Number.isFinite(size)) throw new Error('not a tar file');
    out.push({ name, bytes: bytes.subarray(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

// ---- recorder ----

export class SigmfRecorder {
  constructor() { this.reset(); }
  reset() {
    this.recording = false;
    this.rate = null; this.bits = null;
    this.chunks = [];                 // Int8Array | Int16Array per burst
    this.captures = [];               // SigMF capture entries
    this.samples = 0; this.bytes = 0;
    this.onChange = this.onChange || (() => {});
  }

  start() { this.reset(); this.recording = true; this.onChange(this); }
  stop() { this.recording = false; this.onChange(this); }

  /**
   * One capture frame. Returns false (and stops) if the rate or bit depth
   * changed mid-recording — a SigMF file holds one of each.
   */
  /**
   * Quantize a burst and build its metadata, but do NOT append it yet.
   * Returns a prepared burst to pass to commit(), or null (and stops) on a
   * rate/bit-depth change. Splitting prepare from commit lets record-on-decode
   * quantize now (while cap.iq is still live, before the decoder transfers it)
   * and decide whether to keep it once the decode result comes back.
   */
  prepare(cap) {
    if (!this.recording) return null;
    if (this.rate == null) { this.rate = cap.rate; this.bits = cap.bits; }
    if (cap.rate !== this.rate || cap.bits !== this.bits) { this.stop(); return null; }
    const n = cap.iq.length / 2, scale = this.bits === 8 ? 128 : 512;
    const arr = this.bits === 8 ? new Int8Array(cap.iq.length) : new Int16Array(cap.iq.length);
    const lo = this.bits === 8 ? -128 : -512, hi = -lo - 1;
    for (let j = 0; j < cap.iq.length; j++) arr[j] = Math.max(lo, Math.min(hi, Math.round(cap.iq[j] * scale)));
    const entry = {
      'core:frequency': cap.frequency * 1e6,
      'core:datetime': new Date().toISOString(),
      'espsdr:gain_mode': cap.gain?.mode ?? '',
      'espsdr:capture_us': cap.captureUs,
    };
    if (cap.gain?.index != null) entry['espsdr:gain_index'] = cap.gain.index;
    if (cap.bandwidth != null) entry['espsdr:filter_mhz'] = cap.bandwidth;
    if (cap.gainUsed) entry['espsdr:gain_used'] = cap.gainUsed;              // measured by the board: { first, min, max, changes }
    if (cap.boardUs != null) entry['espsdr:board_time_us'] = cap.boardUs;      // the board's clock when the capture finished
    return { arr, entry, n };
  }

  /** Append a prepared burst. sample_start is assigned here, in commit order. */
  commit(prepared) {
    if (!this.recording || !prepared) return;
    const { arr, entry, n } = prepared;
    entry['core:sample_start'] = this.samples;
    this.chunks.push(arr);
    this.captures.push(entry);
    this.samples += n; this.bytes += arr.byteLength;
    this.onChange(this);
  }

  /** Record every burst (the default mode): prepare + commit in one step. */
  push(cap) {
    if (!this.recording) return true;
    const p = this.prepare(cap);
    if (!p) return false;                 // prepare stopped on a rate/bit change
    this.commit(p);
    return true;
  }

  get count() { return this.captures.length; }

  meta(extra = {}) {
    return {
      global: {
        'core:datatype': this.bits === 8 ? 'ci8' : 'ci16_le',
        'core:sample_rate': this.rate,
        'core:version': SIGMF_VERSION,
        'core:recorder': 'espsdr-web',
        'core:description': `espsdr-web burst recording: ${this.count} bursts of 16380 samples with gaps between them (one SigMF capture entry per burst)`,
        'espsdr:bits': this.bits,
        ...extra,
      },
      captures: this.captures,
      annotations: [],
    };
  }

  /** → {name, bytes}: the .sigmf archive (tar of -meta + -data). `extra` adds fields to the global metadata. */
  toArchive(base = null, extra = {}) {
    if (!this.count) throw new Error('nothing recorded');
    base = base || 'espsdr-' + new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const data = new Uint8Array(this.bytes);
    let off = 0;
    for (const c of this.chunks) {
      data.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), off);
      off += c.byteLength;
    }
    const meta = enc.encode(JSON.stringify(this.meta(extra), null, 1));
    return { name: base + '.sigmf', bytes: tar([{ name: base + '.sigmf-meta', bytes: meta }, { name: base + '.sigmf-data', bytes: data }]) };
  }
}

// ---- reader ----

/**
 * Parse a recording. Input: [{name, bytes}] — either one .sigmf archive, or
 * a .sigmf-meta + .sigmf-data pair. Returns { meta, bursts: [{iq, rate,
 * centerHz, datetime, gainMode, captureUs}] } with iq as Float32Array in
 * ±1, exactly as the page would have unpacked the original capture.
 */
export function parseRecording(files) {
  let pair = files;
  if (files.length === 1 && !/\.sigmf-(meta|data)$/.test(files[0].name)) pair = untar(files[0].bytes);
  const metaFile = pair.find(f => f.name.endsWith('.sigmf-meta'));
  const dataFile = pair.find(f => f.name.endsWith('.sigmf-data'));
  if (!metaFile || !dataFile) throw new Error('need a .sigmf archive or a .sigmf-meta + .sigmf-data pair');
  const meta = JSON.parse(new TextDecoder().decode(metaFile.bytes));
  const dtype = meta.global['core:datatype'], rate = meta.global['core:sample_rate'];
  if (dtype !== 'ci8' && dtype !== 'ci16_le') throw new Error(`datatype ${dtype} is not supported (ci8 / ci16_le)`);
  const scale = dtype === 'ci8' ? 128 : 512;
  const raw = dtype === 'ci8'
    ? new Int8Array(dataFile.bytes.buffer, dataFile.bytes.byteOffset, dataFile.bytes.length)
    : new Int16Array(dataFile.bytes.buffer.slice(dataFile.bytes.byteOffset, dataFile.bytes.byteOffset + dataFile.bytes.length));
  const totalSamples = raw.length / 2;
  const caps = meta.captures || [];
  const bursts = caps.map((c, i) => {
    const s0 = c['core:sample_start'];
    const s1 = i + 1 < caps.length ? caps[i + 1]['core:sample_start'] : totalSamples;
    const iq = new Float32Array((s1 - s0) * 2);
    for (let j = 0; j < iq.length; j++) iq[j] = raw[s0 * 2 + j] / scale;
    return {
      iq, rate, centerHz: c['core:frequency'],
      datetime: c['core:datetime'] || null,
      gainMode: c['espsdr:gain_mode'] || null,
      gainUsed: c['espsdr:gain_used'] || null, boardUs: c['espsdr:board_time_us'] ?? null,
      captureUs: c['espsdr:capture_us'] ?? Math.round((s1 - s0) / rate * 1e6),
    };
  }).filter(b => b.iq.length > 0);
  return { meta, bursts };
}
