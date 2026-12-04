#!/usr/bin/env python3
"""Generate a synthetic IEEE 802.11b DSSS (1 Mbps DBPSK, Barker-11) fixture: a
SigMF archive of bursts, each holding one 802.11 frame — a beacon with a known
SSID, an ESP-NOW vendor action frame with a known payload, or a plain data
frame — plus an .expected.json a correct decoder must reproduce.

    python3 tools/synth_80211b.py --out fixtures/wifi_15db --snr 15 --bursts 60 --seed 3

This is an independent implementation of the DSSS PHY: its own Barker spreader,
self-synchronising scrambler, PLCP CRC-16 and 802.11 FCS, and a chip-rate
modulator (the JS decoder correlates a symbol-length template, so the two do
not share code). Decoding it in CI therefore cross-checks both. Captured at
20 MS/s so the 16380-sample burst spans ~819 us — long enough for a whole
short frame at 1 Mbps. A real ESP32 recording is still the final check.
"""
import argparse
import io
import json
import tarfile
import time
from pathlib import Path

import numpy as np

FS = 20_000_000
BURST = 16_380
CHIPRATE = 11_000_000
BARKER = np.array([1, -1, 1, 1, -1, 1, 1, 1, -1, -1, -1], dtype=float)
SFD = [0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1]      # 0x05CF, descrambled
WIFI = {1: 2412, 6: 2437, 11: 2462}


def scramble(bits):
    """Self-synchronising scrambler, G = x^7 + x^4 + 1."""
    out, r = [], [0] * 7
    for b in bits:
        s = b ^ r[3] ^ r[6]
        out.append(s)
        r = [s] + r[:6]
    return out


def crc16(bits):
    """PLCP CRC-16 (CCITT), init 0xFFFF, complemented, MSB-first."""
    crc = 0xFFFF
    for b in bits:
        inb = b ^ ((crc >> 15) & 1)
        crc = (crc << 1) & 0xFFFF
        if inb:
            crc ^= 0x1021
    return (~crc) & 0xFFFF


def fcs32(data):
    """802.11 FCS: reflected CRC-32, poly 0xEDB88320, complemented."""
    c = 0xFFFFFFFF
    for by in data:
        c ^= by
        for _ in range(8):
            c = (c >> 1) ^ (0xEDB88320 if c & 1 else 0)
    return (~c) & 0xFFFFFFFF


def bytes_bits_lsb(bs):
    out = []
    for b in bs:
        out += [(b >> i) & 1 for i in range(8)]
    return out


def build_scrambled(mpdu):
    """MPDU bytes -> scrambled DSSS bit stream (SYNC + SFD + PLCP + PSDU)."""
    fcs = fcs32(mpdu)
    with_fcs = list(mpdu) + [fcs & 0xFF, (fcs >> 8) & 0xFF, (fcs >> 16) & 0xFF, (fcs >> 24) & 0xFF]
    len_us = len(with_fcs) * 8                       # 1 Mbps: 8 us per byte
    hdr = bytes_bits_lsb([0x0A, 0x00]) + [(len_us >> i) & 1 for i in range(16)]
    crc_bits = [(crc16(hdr) >> (15 - i)) & 1 for i in range(16)]
    raw = [1] * 128 + SFD + hdr + crc_bits + bytes_bits_lsb(with_fcs)
    return scramble(raw)


def modulate(scrambled):
    """DBPSK (leading +1 reference), Barker-spread, sampled at the chip rate."""
    phase = 0
    syms = [1]
    for b in scrambled:
        phase ^= b
        syms.append(-1 if phase else 1)
    nchips = len(syms) * 11
    chips = np.empty(nchips)
    for s, sym in enumerate(syms):
        chips[s * 11:(s + 1) * 11] = sym * BARKER
    # rectangular hold at the true 11 Mchip/s rate, resampled to FS
    nsamp = int(np.ceil(nchips * FS / CHIPRATE))
    idx = np.floor(np.arange(nsamp) * CHIPRATE / FS).astype(int)
    idx = np.clip(idx, 0, nchips - 1)
    return chips[idx]                                # real BPSK baseband


def beacon(rng):
    ssid = rng.choice(["espsdr-web", "lab-ap", "ESP-AP", "scope7", "node-11"])
    da = [0xFF] * 6
    sa = [0x24, 0x6F, 0x28] + list(rng.integers(0, 256, 3))
    seq = [0x00, int(rng.integers(0, 256))]
    body = [0] * 8 + [0x64, 0x00] + [0x21, 0x04]     # timestamp, interval, capability
    tags = [0x00, len(ssid)] + [ord(c) for c in ssid]
    mpdu = [0x80, 0x00, 0x00, 0x00] + da + sa + sa + seq + body + tags
    return mpdu, {"frame": "Beacon", "ssid": ssid}


def espnow(rng):
    n = int(rng.integers(4, 24))
    payload = list(rng.integers(0, 256, n))
    da = [0xFF] * 6
    sa = [0x24, 0x6F, 0x28] + list(rng.integers(0, 256, 3))
    seq = [0x00, int(rng.integers(0, 256))]
    elem = [0xDD, 5 + n, 0x18, 0xFE, 0x34, 0x04, 0x01] + payload
    mpdu = [0xD0, 0x00, 0x00, 0x00] + da + sa + sa + seq + \
           [0x7F, 0x18, 0xFE, 0x34] + list(rng.integers(0, 256, 4)) + elem
    return mpdu, {"frame": "ESP-NOW", "payload": bytes(payload).hex()}


def data_frame(rng):
    n = int(rng.integers(4, 20))
    sa = [0x24, 0x6F, 0x28] + list(rng.integers(0, 256, 3))
    da = list(rng.integers(0, 256, 6))
    seq = [0x00, int(rng.integers(0, 256))]
    mpdu = [0x08, 0x00, 0x00, 0x00] + da + sa + sa + seq + list(rng.integers(0, 256, n))
    return mpdu, {"frame": "Data"}


def make_burst(rng, snr_db):
    kind = rng.choice([beacon, espnow, data_frame], p=[0.4, 0.4, 0.2])
    mpdu, exp = kind(rng)
    ch = int(rng.choice(list(WIFI)))
    center = WIFI[ch] - 1                            # channel ~ centred (+1 MHz off DC)
    off = (WIFI[ch] - center) * 1e6
    wave = modulate(build_scrambled(mpdu))
    L = len(wave)
    x = np.zeros(BURST, complex)
    amp = 0.3
    snr = 10 ** (snr_db / 10)
    sigma = amp * np.sqrt(FS / (16e6 * snr))         # in-band (~16 MHz) SNR
    x += (rng.normal(size=BURST) + 1j * rng.normal(size=BURST)) * sigma / np.sqrt(2)
    start = int(rng.integers(8, max(9, BURST - L - 8)))
    cfo = rng.uniform(-30e3, 30e3)
    n = np.arange(L)
    x[start:start + L] += amp * wave * np.exp(2j * np.pi * (off + cfo) / FS * n)
    i8 = np.empty(BURST * 2, dtype=np.int8)
    i8[0::2] = np.clip(np.round(x.real * 128), -128, 127)
    i8[1::2] = np.clip(np.round(x.imag * 128), -128, 127)
    exp.update(channel=ch, center_mhz=center, raw=bytes(mpdu).hex())
    return i8, center, exp


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fixtures/wifi_15db")
    ap.add_argument("--snr", type=float, default=15.0)
    ap.add_argument("--bursts", type=int, default=60)
    ap.add_argument("--seed", type=int, default=3)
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
            "core:recorder": "tools/synth_80211b.py",
            "core:description": f"synthetic IEEE 802.11b DSSS 1 Mbps, {args.bursts} bursts, "
                                f"{args.snr:g} dB in-band SNR, seed {args.seed}",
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
