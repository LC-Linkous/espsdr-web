#!/usr/bin/env python3
"""Generate a synthetic IEEE 802.11a/g OFDM fixture whose frames carry a known
PHY rate and length in their L-SIG (SIGNAL) field, plus an .expected.json a
correct decoder must reproduce (rate, length, airtime).

    python3 tools/synth_80211g.py --out fixtures/wifiofdm_12db --snr 12 --bursts 60 --seed 5

The preamble and L-SIG are modulated properly; the payload is random QPSK
OFDM symbols for exactly the airtime the header announces (cut off by the end
of the burst), because the decoder checks a header against how long the frame
is really on the air. Independent of the JS decoder: its own STF/LTF, Barker-
free OFDM modulator (numpy IFFT), convolutional encoder and interleaver — so
decoding it in CI cross-checks both. Captured at 20 MS/s, channel centred (the
802.11 DC subcarrier is null, so a centre-tuned capture loses nothing).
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
NFFT, CP = 64, 16
WIFI = {1: 2412, 6: 2437, 11: 2462}
RATES = [6, 9, 12, 18, 24, 36, 48, 54]
N_DBPS = {6: 24, 9: 36, 12: 48, 18: 72, 24: 96, 36: 144, 48: 192, 54: 216}
RATE_BITS = {6: "1101", 9: "1111", 12: "0101", 18: "0111",
             24: "1001", 36: "1011", 48: "0001", 54: "0011"}

LTF = [1,1,-1,-1,1,1,-1,1,-1,1,1,1,1,1,1,-1,-1,1,1,-1,1,-1,1,1,1,1,0,
       1,-1,-1,1,1,-1,1,-1,1,-1,-1,-1,-1,-1,1,1,-1,-1,1,-1,1,-1,1,1,1,1]
PILOTS = [-21, -7, 7, 21]
PILOT_VAL = {-21: 1, -7: 1, 7: 1, 21: -1}
DATA_SC = [m for m in range(-26, 27) if m != 0 and m not in PILOTS]
PERM = [3 * (k % 16) + k // 16 for k in range(48)]          # interleaver, N_CBPS=48


def sc2bin(m):
    return (m + NFFT) % NFFT


def signal_bits(rate, length):
    s = [0] * 24
    rb = [int(c) for c in RATE_BITS[rate]]
    s[0:4] = rb
    for i in range(12):
        s[5 + i] = (length >> i) & 1
    p = 0
    for i in range(17):
        p ^= s[i]
    s[17] = p
    return s


def conv_encode(bits):
    # Generators 133 and 171 (octal) are written with the newest bit as the MSB.
    # This register keeps the newest bit as the LSB, so the masks are reversed.
    G0, G1 = 0o155, 0o117
    st, out = 0, []
    for b in bits:
        st = ((st << 1) | b) & 0x7F
        out.append(bin(st & G0).count("1") & 1)
        out.append(bin(st & G1).count("1") & 1)
    return out


def airtime_us(rate, length):
    nsym = -(-(16 + 8 * length + 6) // N_DBPS[rate])
    return 20 + nsym * 4


def ofdm_symbol(freq, cp=CP):
    t = np.fft.ifft(freq)
    return np.concatenate([t[NFFT - cp:], t])


def stf_time():
    a = np.sqrt(13 / 6)
    vals = {-24: 1+1j, -20: -1-1j, -16: 1+1j, -12: -1-1j, -8: -1-1j, -4: 1+1j,
            4: -1-1j, 8: -1-1j, 12: 1+1j, 16: 1+1j, 20: 1+1j, 24: 1+1j}
    f = np.zeros(NFFT, complex)
    for m, v in vals.items():
        f[sc2bin(m)] = a * v
    t = np.fft.ifft(f)
    return np.tile(t[:16], 10)                               # 160 samples


def ltf_time():
    f = np.zeros(NFFT, complex)
    for m in range(-26, 27):
        f[sc2bin(m)] = LTF[m + 26]
    t = np.fft.ifft(f)
    return np.concatenate([t[NFFT - 32:], t, t])             # GI2 + 2×64


def frame(rate, length):
    il = [0] * 48
    coded = conv_encode(signal_bits(rate, length))
    for k in range(48):
        il[PERM[k]] = coded[k]
    f = np.zeros(NFFT, complex)
    for i, m in enumerate(DATA_SC):
        f[sc2bin(m)] = 2 * il[i] - 1
    for m in PILOTS:
        f[sc2bin(m)] = PILOT_VAL[m]
    return np.concatenate([stf_time(), ltf_time(), ofdm_symbol(f)])  # 400 samples


MOD_LEVELS = {6: None, 9: None, 12: [-1, 1], 18: [-1, 1], 24: [-3, -1, 1, 3], 36: [-3, -1, 1, 3],
              48: [-7, -5, -3, -1, 1, 3, 5, 7], 54: [-7, -5, -3, -1, 1, 3, 5, 7]}


def pilot_polarity():
    """p0..p126: scrambler x^7 + x^4 + 1 from all ones; 0 -> +1, 1 -> -1 (17.3.5.10)."""
    s, out = 0x7F, []
    for _ in range(127):
        b = ((s >> 6) ^ (s >> 3)) & 1
        s = ((s << 1) | b) & 0x7F
        out.append(-1 if b else 1)
    return out


def payload(rng, rate, length):
    """Data symbols for the frame's data airtime: random points of the rate's own
    modulation (BPSK, QPSK, 16-QAM or 64-QAM, unit average power) on the 48 data
    subcarriers, and the four pilots with their polarity. The bits are random,
    not a coded MAC frame: nothing here decodes the payload, it looks at it."""
    nsym = (airtime_us(rate, length) - 20) // 4
    lv, pol, out = MOD_LEVELS[rate], pilot_polarity(), []
    for n in range(nsym):
        f = np.zeros(NFFT, complex)
        for m in DATA_SC:
            if lv is None:
                f[sc2bin(m)] = rng.choice([-1, 1])
            else:
                f[sc2bin(m)] = (rng.choice(lv) + 1j * rng.choice(lv)) / np.sqrt(2 * np.mean(np.square(lv)))
        for m in PILOTS:
            f[sc2bin(m)] = PILOT_VAL[m] * pol[(n + 1) % 127]
        out.append(ofdm_symbol(f))
    return np.concatenate(out) if out else np.zeros(0, complex)


def make_burst(rng, snr_db):
    rate = int(rng.choice(RATES))
    length = int(rng.integers(1, 2000))
    ch = int(rng.choice(list(WIFI)))
    center = WIFI[ch]                                        # centre-tuned (DC null)
    wave = frame(rate, length)
    start = int(rng.integers(600, BURST - 1200))            # the header always fits; long payloads run off the end
    wave = np.concatenate([wave, payload(rng, rate, length)])[:BURST - start]
    sp = np.mean(np.abs(wave) ** 2)
    amp = 0.3
    scale = amp / np.sqrt(sp)
    snr = 10 ** (snr_db / 10)
    sigma = amp * np.sqrt(FS / (18e6 * snr))                 # in-band (~18 MHz) SNR
    x = (rng.normal(size=BURST) + 1j * rng.normal(size=BURST)) * sigma / np.sqrt(2)
    cfo = rng.uniform(-60e3, 60e3)
    n = np.arange(len(wave))
    x[start:start + len(wave)] += scale * wave * np.exp(2j * np.pi * cfo / FS * n)
    i8 = np.empty(BURST * 2, dtype=np.int8)
    i8[0::2] = np.clip(np.round(x.real * 128), -128, 127)
    i8[1::2] = np.clip(np.round(x.imag * 128), -128, 127)
    return i8, center, {"rate": rate, "length": length, "airtime_us": airtime_us(rate, length), "channel": ch}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fixtures/wifiofdm_12db")
    ap.add_argument("--snr", type=float, default=12.0)
    ap.add_argument("--bursts", type=int, default=60)
    ap.add_argument("--seed", type=int, default=5)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)

    data, captures, expected = [], [], []
    for b in range(args.bursts):
        i8, center, exp = make_burst(rng, args.snr)
        captures.append({"core:sample_start": b * BURST, "core:frequency": center * 1e6,
                         "core:datetime": "2026-01-01T00:00:00Z", "espsdr:capture_us": round(BURST / FS * 1e6)})
        data.append(i8)
        exp["burst"] = b
        expected.append(exp)

    meta = {
        "global": {
            "core:datatype": "ci8", "core:sample_rate": FS, "core:version": "1.0.0",
            "core:recorder": "tools/synth_80211g.py",
            "core:description": f"synthetic IEEE 802.11a/g OFDM L-SIG, {args.bursts} bursts, "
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
    print(f"{out.with_suffix('.sigmf')}: {args.bursts} bursts; rates {sorted({e['rate'] for e in expected})}")


if __name__ == "__main__":
    main()
