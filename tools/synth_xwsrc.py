#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Put the signal source's own packets on a synthetic air.

Takes the bytes the firmware's C code wrote to fixtures/xwsrc_vectors.json,
modulates them with the same modulators the decoder fixtures use, and writes
one raw capture each (interleaved signed 8-bit I/Q, 16380 samples, 16 MS/s,
tuned 2 MHz above the channel). tests/xwsource_air_test.mjs then runs the
real decoders on them and checks the source is recognised.

    python3 tools/synth_xwsrc.py --out /tmp/xwsrc
"""
import argparse, json, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, str(Path(__file__).parent))
import synth_ble as B
import synth_802154 as Z


def capture(wave, fs, snr_db, bw, rng, n=16380, amp=0.3):
    sigma = amp * np.sqrt(fs / (bw * 10 ** (snr_db / 10)))
    x = (rng.normal(size=n) + 1j * rng.normal(size=n)) * sigma / np.sqrt(2)
    start = 900
    x[start:start + len(wave)] += amp * wave * np.exp(2j * np.pi * (-2e6) / fs * np.arange(len(wave)))   # the channel sits 2 MHz below the tuning
    i8 = np.empty(n * 2, dtype=np.int8)
    i8[0::2] = np.clip(np.round(x.real * 128), -128, 127)
    i8[1::2] = np.clip(np.round(x.imag * 128), -128, 127)
    return i8


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--vectors", default="fixtures/xwsrc_vectors.json")
    ap.add_argument("--out", required=True)
    ap.add_argument("--snr", type=float, default=15.0)
    a = ap.parse_args()
    v = json.loads(Path(a.vectors).read_text()); rng = np.random.default_rng(11); out = Path(a.out); out.mkdir(parents=True, exist_ok=True)

    # BLE: ADV_NONCONN_IND from a random static address, carrying the firmware's advertising data, on channel 37
    adv = bytes.fromhex(v["ble_adv_data"]); addr = bytes([0x11, 0x22, 0x33, 0x44, 0x55, 0xC6])
    pdu = bytes([0x42, len(addr) + len(adv)]) + addr + adv
    crc = B.crc24(pdu)
    air = B.bits_lsb_first(bytes([0xAA])) + B.bits_lsb_first(B.AA.to_bytes(4, "little"))
    air += list(B.whiten_bits(np.array(B.bits_lsb_first(pdu) + [(crc >> (23 - k)) & 1 for k in range(24)], dtype=np.uint8), 37))
    capture(B.modulate(air, rng), B.FS, a.snr, 1e6, rng).tofile(out / "ble.ci8")

    # 802.15.4: the firmware's transmit buffer is [length, PSDU without its checksum]; the radio appends the checksum
    tx = bytes.fromhex(v["z154_tx_buffer"]); assert tx[0] == len(tx) - 1 + 2
    capture(Z.modulate(Z.frame_chips(list(tx[1:]))), Z.FS, a.snr, 2e6, rng).tofile(out / "z154.ci8")

    (out / "about.json").write_text(json.dumps({"rate": B.FS, "ble": {"center_mhz": 2404, "channel": 37}, "z154": {"center_mhz": Z.Z154[15] + 2, "channel": 15}, "record": v["record"]}))
    print("wrote", out)


if __name__ == "__main__":
    main()
