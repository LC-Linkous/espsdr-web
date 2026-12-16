# Test tone (`tone`)

Firmware that makes an ESP32-C3, ESP32-C5 or ESP32-S3 send a steady,
unmodulated carrier at a chosen frequency and attenuation, so a receiver
can be measured against something simple and known. Written from scratch
for this project; licence GPL-3.0-only. Nothing from ESP-SDR.

Everything it does to the radio goes through Espressif's published RF test
functions (`esp_phy_cert_test.h`, used the way ESP-IDF's
`examples/phy/cert_test` uses them). Those take over the radio, so this
image runs no Wi-Fi or Bluetooth stack, and it is a separate image from the
signal source for that reason.

**A carrier occupies its frequency completely.** It never starts by itself,
it stops by itself after the hold time (60 s unless changed, 600 s at
most), and any reset stops it. Use high attenuation at short range, and
stay within your local rules.

## Serial commands

USB Serial/JTAG, one command per line, one reply line each.

| Command | Does |
|---|---|
| `INFO` | `XWTONE <protocol> <chip>` |
| `CAPS`, `VERSION?`, `STATUS?` | what it can do; the build; what is on the air and for how much longer (JSON) |
| `TONE MHZ <even MHz 2402..2480> [atten]` | a carrier at that frequency |
| `TONE BLE <channel 0..39> [atten]` | the same, by BLE RF channel: 2402 + 2 x channel MHz |
| `TONE WIFI <channel 1..14> [atten]` | a carrier at the Wi-Fi channel's centre |
| `PKT WIFI <channel> <rate> [atten] [bytes] [gap us]` | Wi-Fi test packets without pause. Rate: `1 2 5.5 11 6 9 12 18 24 36 48 54 MCS0`..`MCS7`. Defaults 100 bytes, 1000 us |
| `PKT BLE <channel 0..39>` | BLE test packets (PRBS9, 37 bytes, 1 Mbit/s) at about 0 dBm |
| `OFF` | stop the output |
| `HOLD <1..600>` | seconds before an output stops by itself; restarts the count if one is on |
| `RESET` | stop the output and restart |
| `SYNC <text>` | echoed, as the other images do |

`atten` is in quarter dB below the chip's full power, 0 to 160 (0 to 40 dB).

## What is known and not known about the output

- Espressif's example prints the Wi-Fi carrier's power as "20 - attenuation",
  so full power is nominally about 20 dBm. This project has not measured it,
  and it will differ by chip and board. What a calibration can rely on is
  the *steps*: 4 units are 1 dB.
- The two `TONE` forms use different functions (`esp_phy_wifi_tx_tone`,
  `esp_phy_bt_tx_tone`); `TONE MHZ` uses the BLE one. Whether both give the
  same power at the same attenuation is something to measure.
- The test packets' contents are Espressif's, not ours: use them to look at
  a modulation, not to check a decoder's bytes.
- 5 GHz: the published functions document Wi-Fi channels 1 to 14 only, so
  this version is 2.4 GHz only, on the ESP32-C5 too.

## Known limits of this first version

- **Never run on hardware yet** at the time of writing. Its source is run
  on a PC against a stand-in (`firmware/test/tone_host.c`), which checks
  the commands and the automatic stop, not the radio.
- ESP-IDF's example also sets `CONFIG_ESP_PHY_INIT_DATA_IN_PARTITION`; this
  image does not, because it flashes no PHY data partition. If the first
  build or run complains about PHY init data, that is the setting to add.
- The RF test library is a binary from Espressif linked only into this
  image (`CONFIG_ESP_PHY_ENABLE_CERT_TEST`).
