# Firmware provenance

Where each firmware image comes from, what was changed, and when. Add to
this file in the same commit as any change it describes. Nothing here is
reconstructed after the fact.

## sdr-stock: stock ESP-SDR

| | |
|---|---|
| Upstream | [ESPARGOS/esp-sdr](https://github.com/ESPARGOS/esp-sdr) |
| Commit | `3ab3b65bb62f2d9427ee33c2c3b627427e729294` (16 November 2026, "Fix capture clock stalls on C5 and C61") |
| Licence | GPL-3.0-or-later |
| Changes | **None.** CI checks the commit out and builds it with upstream's own `tools/build_firmware.py`, with the ESP-IDF commit upstream pins for each target in its `firmware-targets.json`. |
| Copy in this repository | None. No upstream source file is stored here; the build fetches it. |
| Targets built | ESP32-C3, ESP32-C5, ESP32-S3 (three of the eleven profiles upstream defines) |
| Why it exists | To prove the build and flash pipeline on firmware whose behaviour is already known: every board that takes this image should still match `fixtures/protocol_baseline.json`. |

The build stamps the upstream revision into the image; the board reports it
in answer to `VERSION?`. `tools/firmware_check.mjs` refuses to publish a
build whose stamped revision is not the pinned commit or is marked dirty.

## sigsrc: signal source

| | |
|---|---|
| Source | `firmware/sigsrc/` in this repository |
| Licence | GPL-3.0-only, Copyright (C) 2026 LC Linkous |
| Derived from | Nothing. Written for this project against ESP-IDF's public headers at the commit upstream pins (`25fe69f`): `esp_wifi.h`, `esp_ieee802154.h`, NimBLE's `ble_gap`, `usb_serial_jtag.h`, `esp_partition.h`. No ESP-SDR code, and none of its private PHY calls. |
| Consulted while writing | ESP-IDF's own examples for the order of initialisation (`examples/wifi/espnow`, `examples/bluetooth/nimble/bleprph`), read, not copied. |
| Build tools borrowed | Upstream ESP-SDR's `tools/export_web_firmware.py` and `tools/collect_firmware.py` are run in CI to package the build into the same manifest format as the stock image. They are tools run on the output; nothing of theirs is in the image. |
| Linked into the image | ESP-IDF (Apache-2.0) and its Wi-Fi, Bluetooth and 802.15.4 libraries, as in any ESP-IDF application. |

## Ideas and inspiration (no code taken)

| What | From | Used for |
|---|---|---|
| Flashing from the page with a vendored esptool-js | the author's own [fox-bench](https://github.com/LC-Linkous/fox-bench) `flasher/` (Apache-2.0) | `web/flasher/` here is adapted from it |
| A browser firmware installer driven by a manifest of parts and offsets | ESPARGOS's installer at espargos.net and upstream's `tools/export_web_firmware.py` manifest format | The Firmware page reads the manifest upstream's tools write, unchanged |

## Log

| Date | Image | What |
|---|---|---|
| 2026-12-08 | sigsrc | First version written: BLE, 802.15.4, experimental Wi-Fi, settings partition, serial commands. Not yet built or run. |
| 2026-12-07 | sdr-stock | Directory, build workflow and Firmware page added. Pinned to `3ab3b65`, built unmodified. |
| 2026-12-08 | sdr-stock | First build by the workflow (04:20 UTC), published as release `firmware-sdr-stock-3ab3b65`. Flashed to an ESP32-C5 from the Firmware page; the board reports the pinned revision with the new build timestamp and behaves as ESPARGOS's build did (`hardware-log/xiao-esp32-c5-selftest-20261208-043008.json`). |
| 2026-12-08 | sdr-stock | Flashed to the ESP32-C3 and ESP32-S3 from the Firmware page with the same result (`hardware-log/esp32-c3-selftest-20261208-044700.json`, `hardware-log/xiao-esp32-s3-selftest-20261208-045115.json`). The build and flash pipeline is proven on all three chips. |
