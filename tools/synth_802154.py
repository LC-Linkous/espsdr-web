#!/usr/bin/env python3
"""Generate a synthetic IEEE 802.15.4 (2.4 GHz O-QPSK) fixture: a SigMF archive
of S3 bursts, each holding one MAC frame, plus an .expected.json of the frames
a correct decoder must find.

    python3 tools/synth_802154.py --out fixtures/ieee802154_12db --snr 12 --bursts 80 --seed 5

This is an independent implementation of the O-QPSK/DSSS PHY (its own PN table,
FCS, half-sine modulator), so decoding it in CI exercises both this and the JS
decoder. A real C6/H2 recording is still the final check on the conventions.
"""
import argparse
import io
import json
import tarfile
import time
from pathlib import Path

import numpy as np

FS = 16_000_000
BURST = 16_380
CHIPRATE = 2_000_000
SPS = FS // CHIPRATE                 # 8 samples/chip
Z154 = {ch: 2405 + 5 * (ch - 11) for ch in range(11, 27)}

# 32-chip PN table: symbol 0, rotations by 4 for 1-7, Q-chip inversion for 8-15.
_S0 = [int(c) for c in "11011001110000110101001000101110"]
def _rotr(a, n):
    n %= len(a); return a[len(a) - n:] + a[:len(a) - n]
CHIP = [_rotr(_S0, 4 * k) for k in range(8)]
CHIP += [[(c ^ 1 if i % 2 else c) for i, c in enumerate(CHIP[k])] for k in range(8)]


def fcs154(data):
    crc = 0
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ 0x8408 if crc & 1 else crc >> 1
    return crc & 0xFFFF


def bytes_to_chips(bs):
    out = []
    for b in bs:
        for nib in (b & 0xF, (b >> 4) & 0xF):   # LSB nibble first
            out += CHIP[nib]
    return out


def frame_chips(psdu):
    crc = fcs154(psdu)
    body = list(psdu) + [crc & 0xFF, (crc >> 8) & 0xFF]
    shr_phr = [0, 0, 0, 0, 0xA7, len(body)]
    return bytes_to_chips(shr_phr + body)


def modulate(chips):
    """Half-sine O-QPSK (MSK): even chips on I, odd on Q offset by one chip."""
    n = len(chips)
    L = n * SPS + 2 * SPS
    I = np.zeros(L)
    Q = np.zeros(L)
    t = np.arange(2 * SPS)
    pulse = np.sin(np.pi * t / (2 * SPS))
    for k, ch in enumerate(chips):
        a = 1.0 if ch else -1.0
        arr = I if k % 2 == 0 else Q
        arr[k * SPS: k * SPS + 2 * SPS] += a * pulse
    return I + 1j * Q


def make_frame(rng):
    """A small MAC data frame with known fields."""
    dst_pan = rng.integers(0, 0x10000)
    dst = rng.integers(0, 0x10000)
    src = rng.integers(0, 0x10000)
    seq = int(rng.integers(0, 256))
    fcf = 0x8861                      # data, PAN compression, short dst+src
    payload = list(rng.integers(0, 256, int(rng.integers(3, 12))))
    psdu = [fcf & 0xFF, (fcf >> 8) & 0xFF, seq,
            dst_pan & 0xFF, dst_pan >> 8, dst & 0xFF, dst >> 8,
            src & 0xFF, src >> 8] + payload
    exp = {
        "type": "Data",
        "destPan": "0x%04x" % dst_pan, "dest": "0x%04x" % dst,
        "src": "0x%04x" % src, "seq": seq,
        "raw": bytes(psdu).hex(),
    }
    return psdu, exp


def make_burst(rng, snr_db):
    ch = int(rng.choice(list(Z154)))
    center = Z154[ch] + 2                                   # tune +2 MHz off the channel
    psdu, exp = make_frame(rng)
    wave = modulate(frame_chips(psdu))
    off = (Z154[ch] - center) * 1e6                         # -2 MHz
    L = len(wave)
    start = int(rng.integers(8, BURST - L - 8))
    x = np.zeros(BURST, complex)
    amp = 0.3
    # in-channel SNR: noise power in the 2 MHz channel bandwidth
    snr = 10 ** (snr_db / 10)
    sigma = amp * np.sqrt(FS / (2e6 * snr))
    x += (rng.normal(size=BURST) + 1j * rng.normal(size=BURST)) * sigma / np.sqrt(2)
    cfo = rng.uniform(-40e3, 40e3)
    n = np.arange(L)
    x[start:start + L] += amp * wave * np.exp(2j * np.pi * (off + cfo) / FS * n)
    i8 = np.empty(BURST * 2, dtype=np.int8)
    i8[0::2] = np.clip(np.round(x.real * 128), -128, 127)
    i8[1::2] = np.clip(np.round(x.imag * 128), -128, 127)
    exp.update(channel=ch, center_mhz=center)
    return i8, center, exp


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fixtures/ieee802154_12db")
    ap.add_argument("--snr", type=float, default=12.0)
    ap.add_argument("--bursts", type=int, default=80)
    ap.add_argument("--seed", type=int, default=5)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)

    data, captures, expected = [], [], []
    for b in range(args.bursts):
        i8, center, exp = make_burst(rng, args.snr)
        captures.append({
            "core:sample_start": b * BURST, "core:frequency": center * 1e6,
            "core:datetime": "2026-01-01T00:00:00Z", "espsdr:capture_us": round(BURST / FS * 1e6),
        })
        data.append(i8)
        exp["burst"] = b
        expected.append(exp)

    meta = {
        "global": {
            "core:datatype": "ci8", "core:sample_rate": FS, "core:version": "1.0.0",
            "core:recorder": "tools/synth_802154.py",
            "core:description": f"synthetic IEEE 802.15.4 O-QPSK, {args.bursts} bursts, "
                                f"{args.snr:g} dB in-channel SNR, seed {args.seed}",
            "espsdr:bits": 8,
        },
        "captures": captures, "annotations": [],
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    base = out.name
    with tarfile.open(out.with_suffix(".sigmf"), "w") as tf:
        def add(name, blob):
            info = tarfile.TarInfo(name); info.size = len(blob); info.mtime = int(time.time())
            tf.addfile(info, io.BytesIO(blob))
        add(base + ".sigmf-meta", json.dumps(meta, indent=1).encode())
        add(base + ".sigmf-data", np.concatenate(data).tobytes())
    out.with_suffix(".expected.json").write_text(json.dumps(
        {"snr_db": args.snr, "seed": args.seed, "packets": expected}, indent=1))
    print(f"{out.with_suffix('.sigmf')}: {args.bursts} bursts; expected frames: {len(expected)}")


if __name__ == "__main__":
    main()
