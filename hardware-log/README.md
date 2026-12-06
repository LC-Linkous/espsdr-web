# Hardware log

What was checked on a real board, when, and with which firmware. One file per
run of `tools/hw_baseline.py`, saved here by the script:

```
python tools/hw_baseline.py COM7 --label "XIAO ESP32-S3, stock ESP-SDR"
```

Each JSON file holds the label, the port and host, the protocol baseline it
was run against, every step with the board's actual reply, three read-only
queries, and the timing of a run of captures. `passed` is true when every
baseline step matched. The files are evidence, so commit them unedited; put
commentary in the table below.

| date | board | firmware | result | file | notes |
|---|---|---|---|---|---|
| 2026-12-05 | ESP32-C3 (native USB, `303A:1001`) | stock ESP-SDR, revision `3ab3b65`, built 2026-11-16T22:18:08Z, profile `esp32c3` | matches baseline 6 @ `3ab3b65`: 11 of 11 steps | `esp32-c3-stock-esp-sdr-20261205-231513.json` | Windows 10, USB at 2 Mbaud. 20 of 20 timing captures good at 20.0 per second (0.047 to 0.062 s each). Gain range 0 to 79; GPIO 0 to 10 exposed; `TRANSPORT USB 0`. First run of the script on real hardware. |
| 2026-12-05 | Seeed XIAO ESP32-S3 (native USB, `303A:1001`) | stock ESP-SDR, revision `3ab3b65`, built 2026-11-16T22:19:04Z, profile `esp32s3` | matches baseline 6 @ `3ab3b65`: 11 of 11 steps | `xiao-esp32-s3-stock-esp-sdr-20261205-234508.json` | Windows 10, USB at 2 Mbaud, DTR released. 20 of 20 timing captures good at 21.0 per second (0.046 to 0.063 s each). Gain range 0 to 82; analog filter 13 to 69 MHz; 29 GPIO exposed; adds the `RING` capability. The board had been running CircuitPython: after flashing it stayed silent on `303A:1001` (probe: no reply in any control-line state, and the page could not connect) until it had been reset twice. |
| 2026-12-05 | Seeed XIAO ESP32-C5 (native USB) | stock ESP-SDR, revision `3ab3b65`, built 2026-11-16T22:19:05Z, profile `esp32c5` | matches baseline 6 @ `3ab3b65`: 11 of 11 steps | `xiao-esp32-c5-stock-esp-sdr-20261205-235631.json` | Windows 10, USB at 2 Mbaud, DTR released. 20 of 20 timing captures good at 20.6 per second. Six rates, 80 down to 4 MS/s; gain range 0 to 80; analog filter 11 to 48 MHz; GPIO 0 to 10 and 23 to 28. Capability words differ from the other two: `LPF LPF12 ALPF` in place of `LPFANA`, and no `RX40` / `RX16`. The capture's own time field reads 235 to 392, against about 210 on the C3 and S3. |
| 2026-12-06 | Seeed XIAO ESP32-C5 (native USB) | stock ESP-SDR, revision `3ab3b65`, profile `esp32c5` | page self-test (format 1): 14.7 to 19.2 captures/s, 15.1/s through the page loop; 25 of 25 5 GHz channels captured; Interrupt and Reset work, port stays | `xiao-esp32-c5-selftest-20261206-171621.json` | Decode step listened on channel 132 (a spur, no Wi-Fi) and found 0 frames; the channel choice was fixed afterwards. Run in Edge 158 on Windows. |
| 2026-12-06 | Seeed XIAO ESP32-C5 (native USB) | stock ESP-SDR `3ab3b65`, profile `esp32c5` | page self-test (format 2): 14.6 to 19.1 captures/s, 18.2/s through the page loop; 25 of 25 5 GHz channels captured; Interrupt cut a capture short and resynced in 12 ms; Reset back in 1.7 s, port stays | `xiao-esp32-c5-selftest-20261206-210250.json` | The frame counts in this file (7 in the sweep, 19 on channel 36) came from the decoder before its convolutional-code fix and are not real. The recording made by this run is what exposed the bug: decoded again with the fix, its 50 captures hold 36 frames whose announced airtime matches their measured length. |
| 2026-12-06 | ESP32-C3 (native USB) | stock ESP-SDR `3ab3b65`, profile `esp32c3` | page self-test (format 2): 14.9 to 18.4 captures/s, 18.4/s through the page loop; all 25 5 GHz channels return captures without error; Interrupt and Reset work, port stays | `esp32-c3-selftest-20261206-211638.json` | At 5 GHz every channel shows the same narrow peak about 22 dB over the floor and nothing else: no reception, as expected. The sweep ran at 16 MS/s, which the OFDM decoder cannot use, so its frame counts say nothing (fixed in format 3). |
| 2026-12-06 | Seeed XIAO ESP32-S3 (native USB) | stock ESP-SDR `3ab3b65`, profile `esp32s3` | page self-test (format 2): 14.9 to 19.0 captures/s, 19.4/s through the page loop; all 25 5 GHz channels return captures without error; Interrupt and Reset work, port stays | `xiao-esp32-s3-selftest-20261206-212134.json` | 5 GHz floor is flat at -63.5 dB on every channel. Two of the 50 recorded captures on channel 104 end in a 10 dB step lasting to the end of the capture; cause unknown. Sweep at 16 MS/s, as for the C3. |
