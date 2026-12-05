# How the page talks to the board

The board end is ESPARGOS's ESP-SDR burst firmware, documented upstream:
<https://github.com/ESPARGOS/esp-sdr/blob/main/docs/protocol.md>. This file
records only what this page relies on.

## Serial

Web Serial at 2 000 000 baud. Text commands end in `\n`; errors start with
`ERR`. After opening the port the page resyncs with `SYNC <nonce>` and
discards everything up to its echo.

## Negotiation (on connect)

| Send | Expect | Used for |
|---|---|---|
| `INFO` | `<FAMILY>SDR 6 burst <n>` | family (S3/C5/C3/…), burst length |
| `CAPS` | `CAPS <flags…>` | `GAIN`, `HWAGC`, `LIMITS`, `LPFANA`, … |
| `LIMITS?` | `LIMITS {json}` | gain range, `rates` (fills the Span menu), `bandwidth` [min,max,step,default] (fills the Analog-filter menu), `bits` |
| `GAIN?` | `GAIN …` | fallback gain range on builds without `LIMITS?` |
| `GPIO?` | `GPIO …` | spare GPIO list (unused in phase 1) |

Older builds without `LIMITS?` advertise slower rates as `RX40` / `RX16` in
`CAPS`.

## Per capture

`FREQ <MHz>` (100–6000; acceptance does not guarantee the front end receives
there) · `GAIN HARDWARE` / `GAIN MANUAL <index>` · `BANDWIDTH <MHz>` (0 =
widest) or `LPF AUTO` to restore the calibrated filter · then
`CAP16 <n> <rate_code>` (or `CAP20` for 10-bit) → `DATA <n> <crc32> <µs>`
followed by packed binary I/Q, CRC-checked, retried after a resync on damage.

Rate codes, from upstream: 0 = 80 MS/s, 1 = 40, 2 = 20, 3 = 10, 4 = 8,
5 = 4(!), 6 = 16 — the page uses the `rates` list from `LIMITS?` and maps each
to its code, so it never guesses which codes a chip has.

## The console send box

Typed commands queue behind the capture in flight (one conversation with the
board at a time) and print their reply lines. `CAP*`/`IQS`/`SPEC` are refused
there — binary replies belong to the capture loop. A typed `FREQ`, `GAIN`,
`BANDWIDTH` or `LPF` makes the page forget its own last setting so the
controls re-apply on the next capture.

## Recordings (SigMF)

A recording is a `.sigmf` archive: a tar of `<name>.sigmf-meta` (JSON) and
`<name>.sigmf-data`. `core:datatype` is `ci8` (8-bit captures) or `ci16_le`
(10-bit), scaled ×128 / ×512 so the integers are exactly the board's values —
record → replay is bit-identical. Bursts have gaps, which SigMF carries as one
`captures[]` entry per burst: `core:sample_start`, per-burst `core:frequency`
and `core:datetime`, plus `espsdr:gain_mode`, `espsdr:gain_index`,
`espsdr:filter_mhz` and `espsdr:capture_us`. The sample rate is global, so a
recording holds one rate; the recorder stops itself if it changes.

## Decoder worker

`js/decode/worker.js` (a module Web Worker) takes
`{type:'config', decoder}` and `{type:'frame', seq, t, centerHz, rateHz, iq}`
(the `Float32Array` is transferred, not copied) and answers
`{type:'result', seq, packets, detections, crcFails}`. The registry and the
decoders are plain modules under `js/decode/`, imported directly by the node
tests — the worker is only a thin wrapper. Fixture ground truth lives next to
each fixture as `<name>.expected.json`.
