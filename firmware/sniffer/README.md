# Sniffer (`sniffer`)

Firmware that makes the chip's own Wi-Fi, BLE and 802.15.4 receivers report
what they hear, so the SDR decoders can be compared with a receiver that is
known to work. Written from scratch for this project on ESP-IDF's public
APIs; licence GPL-3.0-only. It contains nothing from ESP-SDR and it does
not capture samples.

It never transmits a frame of its own: Wi-Fi is in monitor mode, BLE
scanning is passive, 802.15.4 is receive-only with acknowledgements off.

## What it reports

One radio listens at a time, on one channel. Each frame received with a
good checksum is one line:

    F <kind> <t_us> <channel> <rssi dBm> <a> <b> <length on air> <hex>

| kind | Radio | `a`, `b` | hex |
|---|---|---|---|
| `W` | Wi-Fi, one channel (1-14; 36-177 on the ESP32-C5) | PHY rate code, receive state (0 = good) | the frame from its first byte |
| `B` | BLE advertising, channels 37-39 | advertising event type, address type | address (6 bytes), then advertising data. The radio does not say which channel, so `channel` is 0 |
| `Z` | 802.15.4, one channel 11-26, ESP32-C5 only | link quality, 0 | the frame without its 2-byte checksum |

`t_us` is this board's clock (microseconds since power-up) when the frame
was handed over. `hex` is cut to the `SNAP` length.

When the air is busier than the USB link (about 730 kB/s), frames are
counted as dropped, not delayed. `FILTER XW` reports only packets from an
espsdr-web signal source, which always fits.

## Serial commands

USB Serial/JTAG, one command per line, one reply line each. Frame lines
arrive between them.

| Command | Does |
|---|---|
| `INFO` | `XWSNF <protocol> <chip>` |
| `CAPS`, `VERSION?`, `TIME?` | what the chip can do; the build; the board clock |
| `STATUS?` | mode, channel, and frames seen / reported / dropped / filtered (JSON) |
| `BLE`, `WIFI <channel>`, `Z154 <channel>` | start listening (stops whatever was listening; counters restart) |
| `OFF` | stop listening |
| `SNAP <16..256>` | bytes of each frame to report (default 64) |
| `FILTER XW\|ALL` | only signal source packets, or everything |
| `RESET` | restart |
| `SYNC <text>` | echoed, so an ESP-SDR client's resync succeeds and it then learns from `INFO` that this is a sniffer |

## Privacy

Frame lines hold the addresses of whatever devices are nearby. The Firmware
page shows them and can save them as a frame log; keep that log out of
public places. The page's summary holds counts only.

## Known limits of this first version

- **Never run on hardware yet** at the time of writing. It compiles against
  stand-in headers; the first real build is in CI.
- Wi-Fi frames the chip's receiver cannot demodulate (wider than 20 MHz on
  some chips, newer formats) do not appear. A missing frame is not proof
  it was not sent.
- Wi-Fi channels 12-14 and some 5 GHz channels depend on the chip's
  country setting; a refused channel answers `ERR WIFI <channel> 0x...`.
- BLE: advertising only, no connections, no channel number.

## Building

CI builds it (`.github/workflows/firmware.yml`, jobs `sniffer` and
`publish-sniffer`). By hand, with the pinned ESP-IDF activated:

    idf.py -B build-esp32c5 -DIDF_TARGET=esp32c5 -DSDKCONFIG=build-esp32c5/sdkconfig build
