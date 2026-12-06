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
