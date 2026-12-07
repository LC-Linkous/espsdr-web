#!/usr/bin/env python3
"""Generate a synthetic BLE-advertising fixture: a SigMF archive of burst
captures (the page's own recording format) plus an .expected.json listing the
packets a correct decoder must find.

Each burst is 16 380 samples at 16 MS/s — one S3 burst — centred 2 MHz above
one of the three advertising channels, holding one whole ADV packet at a
random position, with random carrier offset (±30 kHz), random timing phase,
and complex white noise set by --snr (SNR measured in the 1 MHz channel).

    python3 tools/synth_ble.py --out fixtures/ble_adv_15db --snr 15 --bursts 100 --seed 7

The GFSK/whitening/CRC implementations here are independent of the JS decoder
(same spec, different code), so the round trip in CI guards both.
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
SYM = 1_000_000                     # 1 Msym/s
SPS = FS // SYM                     # 16 samples per symbol
DEV = 250e3                        # GFSK deviation
ADV = {37: 2402, 38: 2426, 39: 2480}
AA = 0x8E89BED6
NAMES = ["espsdr", "LAB-S3", "bench-01", "Thermo", "tag-7", "RoomSensor"]
PDU_TYPES = {0: "ADV_IND", 2: "ADV_NONCONN_IND", 6: "ADV_SCAN_IND"}


def whiten_bits(bits, channel):
    # position 0 = 1, positions 1..6 = channel index, MSB first (Core Vol 6 Part B 3.2);
    # this register outputs bit 6, so the channel goes in bit-reversed
    rev = int(f"{channel:06b}"[::-1], 2)
    lfsr = 1 | (rev << 1)
    out = bits.copy()
    for k in range(len(bits)):
        if lfsr & 0x40:
            out[k] ^= 1
            lfsr = ((lfsr << 1) ^ 0x11) & 0x7F
        else:
            lfsr = (lfsr << 1) & 0x7F
    return out


def crc24(data, init=0x555555):
    crc = init
    for byte in data:
        for i in range(8):
            fb = ((byte >> i) & 1) ^ ((crc >> 23) & 1)
            crc = (crc << 1) & 0xFFFFFF
            if fb:
                crc ^= 0x00065B
    return crc


def bits_lsb_first(data):
    return [((b >> i) & 1) for b in data for i in range(8)]


def make_pdu(rng):
    """One ADV PDU → (pdu bytes, expected-fields dict)."""
    ptype = int(rng.choice(list(PDU_TYPES)))
    adv_a = rng.integers(0, 256, 6, dtype=np.uint8)
    adv_a[5] |= 0xC0                      # random static address
    ad = bytearray([2, 0x01, 0x06])       # Flags
    exp = {"type": PDU_TYPES[ptype],
           "addr": ":".join(f"{b:02X}" for b in adv_a[::-1])}
    if rng.random() < 0.8:
        name = str(rng.choice(NAMES))
        ad += bytes([len(name) + 1, 0x09]) + name.encode()
        exp["name"] = name
    if rng.random() < 0.5:
        ad += bytes([4, 0xFF, 0xE5, 0x02, int(rng.integers(0, 256))])  # Espressif
        exp["company"] = "Espressif"
    payload = bytes(adv_a) + bytes(ad)
    header = bytes([ptype | 0x40, len(payload)])   # TxAdd=1 (random address)
    return header + payload, exp


def modulate(air_bits, rng):
    """Transmission-order bits → complex GFSK baseband at FS, unit amplitude."""
    nrz = np.repeat(np.array(air_bits) * 2 - 1, SPS).astype(float)
    bt, span = 0.5, 3
    t = np.arange(-span * SPS // 2, span * SPS // 2 + 1) / SPS
    sigma = np.sqrt(np.log(2)) / (2 * np.pi * bt)
    g = np.exp(-t**2 / (2 * sigma**2))
    g /= g.sum()
    pad = np.concatenate([np.full(len(g), nrz[0]), nrz, np.full(len(g), nrz[-1])])
    shaped = np.convolve(pad, g, mode="same")[len(g):len(g) + len(nrz)]
    freq = 2 * np.pi * DEV / FS * shaped
    cfo = 2 * np.pi * rng.uniform(-30e3, 30e3) / FS
    phase = np.cumsum(freq + cfo) + rng.uniform(0, 2 * np.pi)
    return np.exp(1j * phase)


def make_burst(rng, snr_db):
    channel = int(rng.choice(list(ADV)))
    center = ADV[channel] + 2                              # tune 2 MHz above the channel
    pdu, exp = make_pdu(rng)
    crc = crc24(pdu)
    air = bits_lsb_first(bytes([0xAA])) + bits_lsb_first(AA.to_bytes(4, "little"))
    body = bits_lsb_first(pdu) + [(crc >> (23 - k)) & 1 for k in range(24)]
    air += list(whiten_bits(np.array(body, dtype=np.uint8), channel))
    wave = modulate(air, rng)

    a = 0.30                                               # signal amplitude (AGC-ish)
    snr = 10 ** (snr_db / 10)
    sigma = a * np.sqrt(FS / (1e6 * snr))                  # in-channel SNR definition
    x = (rng.normal(size=BURST) + 1j * rng.normal(size=BURST)) * sigma / np.sqrt(2)
    start = int(rng.integers(8, BURST - len(wave) - 8))
    mix = a * wave * np.exp(2j * np.pi * (-2e6) / FS * np.arange(len(wave)))   # shift down: the channel sits at -2 MHz
    x[start:start + len(wave)] += mix

    i8 = np.empty(BURST * 2, dtype=np.int8)
    i8[0::2] = np.clip(np.round(x.real * 128), -128, 127)
    i8[1::2] = np.clip(np.round(x.imag * 128), -128, 127)
    exp.update(channel=channel, center_mhz=center)
    return i8, center, exp


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fixtures/ble_adv_15db")
    ap.add_argument("--snr", type=float, default=15.0)
    ap.add_argument("--bursts", type=int, default=100)
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)

    data, captures, expected = [], [], []
    for b in range(args.bursts):
        i8, center, exp = make_burst(rng, args.snr)
        captures.append({
            "core:sample_start": b * BURST,
            "core:frequency": center * 1e6,
            "core:datetime": "2026-01-01T00:00:00Z",
            "espsdr:capture_us": round(BURST / FS * 1e6),
        })
        data.append(i8)
        exp["burst"] = b
        expected.append(exp)

    meta = {
        "global": {
            "core:datatype": "ci8", "core:sample_rate": FS, "core:version": "1.0.0",
            "core:recorder": "tools/synth_ble.py",
            "core:description": f"synthetic BLE advertising, {args.bursts} bursts, "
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
            info = tarfile.TarInfo(name)
            info.size = len(blob)
            info.mtime = int(time.time())
            tf.addfile(info, io.BytesIO(blob))
        add(base + ".sigmf-meta", json.dumps(meta, indent=1).encode())
        add(base + ".sigmf-data", np.concatenate(data).tobytes())
    out.with_suffix(".expected.json").write_text(json.dumps(
        {"snr_db": args.snr, "seed": args.seed, "packets": expected}, indent=1))
    print(f"{out.with_suffix('.sigmf')}: {args.bursts} bursts, "
          f"{sum(len(d) for d in data)} bytes; expected packets: {len(expected)}")


if __name__ == "__main__":
    main()
