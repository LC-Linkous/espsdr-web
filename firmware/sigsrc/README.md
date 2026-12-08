# Signal source (`sigsrc`)

Firmware that turns an ESP32-C3, ESP32-C5 or ESP32-S3 into a transmitter of
short, known test packets, so a receiver has something certain to look for.
Written from scratch for this project on ESP-IDF's public APIs; licence
GPL-3.0-only. It contains nothing from ESP-SDR and it cannot receive.

**It transmits.** Short packets at a low rate, each marked as a test, never
on a 5 GHz channel that requires radar detection. You are responsible for
using it within your local rules; set the Wi-Fi country code to yours.

## What it sends

| Signal | Where | Default | Notes |
|---|---|---|---|
| BLE advertisement, non-connectable | channels 37, 38, 39 | on, every 100 ms | every chip |
| 802.15.4 data frame, 15 bytes | channels 15, 20, 25, 26 | on, every 50 ms | ESP32-C5 only (the C3 and S3 have no such radio) |
| Raw Wi-Fi data frame, 40 bytes on the air | channels 1, 6, 11 at 1 Mbit/s | **off** | experimental; 6 / 24 / 54 Mbit/s and 5 GHz channels 36-48, 149-165 selectable |

Every packet carries a record: a marker, the source's ID, a sequence number
that counts up per signal type, the transmit power and the channel. The
exact bytes are in `main/xw_proto.h`.

## Settings

Stored in the `xwcfg` flash partition (32 bytes, CRC-protected). The Firmware
page writes it when flashing, from the boxes on the card; `SAVE` rewrites
it. With nothing stored the defaults above apply and the board transmits
from power-up.

## Serial commands

USB Serial/JTAG, one command per line, one reply line each.

| Command | Does |
|---|---|
| `INFO` | `XWSRC <protocol> <chip> <id>` |
| `CAPS`, `VERSION?`, `STATUS?` | what the chip can do; the build; everything it is doing, with sent / failed counters per radio (JSON) |
| `START`, `STOP` | begin or stop transmitting |
| `BLE ON\|OFF [ms]`, `Z154 ON\|OFF [ms]`, `WIFI ON\|OFF [ms]` | a signal type and its interval |
| `Z154CH 15,20`, `WIFICH 1,6,11`, `WIFI5CH 36,149` | channels |
| `WIFIRATE 1\|6\|24\|54\|CYCLE` | Wi-Fi rate (BPSK, BPSK, 16-QAM, 64-QAM), or step through them |
| `POWER <dBm>` | transmit power for 802.15.4 and Wi-Fi, -24 to 20. BLE uses the radio's default in this version |
| `CYCLE ON\|OFF [tenths of a second]` | one signal type at a time, in turn, or all at once |
| `AUTOSTART ON\|OFF` | transmit from power-up, or wait for `START` |
| `ID <n>`, `COUNTRY <cc>` | source ID; Wi-Fi country code |
| `SAVE`, `DEFAULTS`, `RESET` | keep the settings; restore the defaults; restart |
| `SYNC <text>` | echoed, so an ESP-SDR client's resync succeeds and it then learns from `INFO` that this is a source |

## Known limits of this first version

- **Never run on hardware yet** at the time of writing. It compiles against
  stand-in headers and its formats are tested on a PC; the first real build
  is in CI and the first transmission is on the bench.
- **All radios at once is unproven.** If `STATUS?` shows failures with
  everything on, use `CYCLE ON`.
- **The Wi-Fi rate is fixed between restarts of the Wi-Fi driver**, so
  changing rate or band takes a moment, and `WIFIRATE CYCLE` changes rate
  once per dwell.
- **BLE power is not controlled**; its packets carry power "not set".
- A BLE sequence number advances once per interval; the radio may send the
  same number on more than one of the three channels.

## Building

CI builds it (`.github/workflows/firmware.yml`, jobs `sigsrc` and
`publish-sigsrc`) with the same ESP-IDF commits as the stock image. By hand,
with that ESP-IDF activated:

    idf.py -B build-esp32c5 -DIDF_TARGET=esp32c5 -DSDKCONFIG=build-esp32c5/sdkconfig build

The formats are tested without any hardware:

    cc -std=c11 -Wall -Wextra -Werror -I main test/host_test.c main/xw_proto.c -o /tmp/xw_host_test && /tmp/xw_host_test
