# Test plan and coverage audit

Written 2026-12-08, after the signal source, the espsdr-web receiver build and
the sniffer were added and before any of the three had run on a board.

Two parts: what the automatic tests cover and do not (so you know what a
green CI run means), and the bench plan that covers the rest.

## Part 1: coverage audit

### What runs without hardware

| Layer | What is exercised | Where |
|---|---|---|
| Decoders | BLE, 802.15.4, 802.11b, 802.11a/g OFDM against synthetic signals with known contents, regenerated with other seeds in CI | `tests/ble_test`, `ieee802154_test`, `wifi_test`, `wifiofdm_test`, `ofdm_constellation_test`, `dissector_test`, `pipeline_test` |
| Serial client | The stock conversation in order, interrupts, the send box, capture details (`XW_META`) on and off | `protocol_baseline_test`, `radio_send_test`, `radio_interrupt_test`, `xwmeta_test`, `diag_test` |
| Self-test | The whole sequence against fake radios that play the decoder fixtures | `selftest_test` |
| Recording | SigMF write and read back, bit-identical | `sigmf_test`, `export_test` |
| Page logic | Traces and devices, markers, rate choice, settings, console, bursts, constellation | one test each |
| Firmware pipeline | Index, manifest checks, flasher against a fake ROM, the patched build's version stamp | `firmware_test` |
| Signal source formats | The firmware's C packet and settings code, and the page's JavaScript, against the same bytes | `firmware/sigsrc/test/host_test.c`, `xwsource_test` |
| Signal source on the air | The firmware's packet bytes, modulated, through the real decoders | `xwsource_air_test` |
| **Signal source program** | The real `main.c` run on a PC: schedule, one-at-a-time mode, every command, saved settings across a restart, failure counting | `firmware/test/sigsrc_host.c` |
| **Sniffer program** | The real `main.c` run on a PC: frames on all three radios, the source filter, frame-start cutting, a full queue, mode changes | `firmware/test/sniffer_host.c` |
| **Firmware and page together** | The lines both programs print, read by the page's own parser; every status field the page shows exists | `firmware_host_test` |
| **Receiver patch** | Upstream's shared capture and command code with the patch applied: header on and off, gain statistics, `INFO` returns to stock, samples unchanged | `firmware/test/sdrxw_host.c` (in the firmware workflow, where upstream is checked out) |

The rows in bold are new with this audit. They found and fixed two sniffer
faults before any board ran it: a BLE advertisement longer than the frame
start reported the wrong length, and an old error code stayed in `STATUS?`
after a later success.

### What nothing automatic covers

Ranked by how likely it is to cost bench time.

| # | Gap | Why it is not covered | Covered by |
|---|---|---|---|
| 1 | The three new images compile and link with real ESP-IDF | The PC tests use stand-in headers written from ESP-IDF's public headers | The firmware workflow itself; bench step A |
| 2 | The radios do what the calls ask: raw Wi-Fi transmit, all radios at once on one chip, 802.15.4 receive from interrupt, monitor mode on 5 GHz | A fake radio only writes down the call | Bench steps C, D, F |
| 3 | The gain index sits in bits 20..27 of each sample on all three chips | Stated in upstream's documentation; not verified here on any chip | Bench step B |
| 4 | 802.15.4 has never been decoded from a real transmitter | No transmitter until now | Bench step E |
| 5 | The page itself in a browser: `app.js` (about 870 lines), the plots, the trace panel, the Firmware page's panels | Checked by hand-run browser scripts during development; none are in the repository or CI | Using the page in steps A to F. A committed browser smoke test is the largest remaining automatic gap |
| 6 | Flashing with settings written at offset `0xE000` on a real chip | The flasher is tested against a fake ROM | Bench step C |
| 7 | `tools/firmware_fetch.mjs`, `tools/upstream_watch.mjs` | They talk to GitHub | The Pages deploy and the monthly issue |
| 8 | BPSK and QPSK Wi-Fi payloads | Decoding is not written yet | After this plan |

### Modules with no direct test

`app.js`, `firmware-page.js`, `ui/snifferpanel.js`, `ui/tracepanel.js`,
`ui/panes.js`, `ui/recorder.js`, `ui/theme.js`, `decode/worker.js`, and the
plot views `iq`, `occupancy`, `stats`, `timeview`, `tracesview`. All are
display or wiring; their logic lives in tested modules. Gap 5 is these.

## Part 2: bench plan

### Boards and names

Use the same four boards and these labels in the self-test's *Board label*
box, so files sort together.

| Label | Board |
|---|---|
| `esp32-c3` | ESP32-C3 |
| `xiao-esp32-s3` | Seeed XIAO ESP32-S3 |
| `xiao-esp32-c5-a` | Seeed XIAO ESP32-C5, the one used in every run so far |
| `xiao-esp32-c5-b` | the second XIAO ESP32-C5 |

### What to keep

- **Commit to `hardware-log/`**: self-test JSON, sniffer summary JSON. They
  hold counts only.
- **Send privately, do not commit**: self-test recordings (`.tar`), sniffer
  frame logs. They hold nearby devices' addresses.
- **Paste into the chat**: the `STATUS?` line from the source log where a
  step asks for it.

### Why the source needs a dense pattern for SDR checks

The SDR receiver listens for 1 to 2 ms about 19 times a second: 2 to 4 % of
the time, and a packet must fall wholly inside one window. Estimated catches
per second, from that arithmetic (to be replaced by measurements):

| Source pattern | Receiver | BLE, one advertising channel | 802.15.4, channel 15 |
|---|---|---|---|
| Default (BLE 100 ms; 802.15.4 50 ms over four channels) | C5, 8 MS/s | about 0.3 | about 0.1 |
| Dense (BLE 20 ms; 802.15.4 10 ms on channel 15 only) | C5, 8 MS/s | about 1.7 | about 2.6 |
| Dense | C3 or S3, 16 MS/s | about 0.7 | about 0.7 |

So: press **Dense test pattern** on the source, and set the self-test's
*decoder check* to **4× longer**, for every step that points an SDR receiver
at the source. The sniffer listens all the time and does not need either.

### Step A: builds (no board, 20 to 40 minutes of waiting)

1. Push. In Actions, *Check* must be green; it now runs every test script and
   the PC firmware tests.
2. *Build firmware* runs twelve builds. Each image publishes on its own.
3. When Pages has deployed, the Firmware page shows four cards, each *Ready*.

| Result | Meaning | Send |
|---|---|---|
| All green | Go on | nothing |
| A build job fails | A compile error in that image; the others still publish | the failing step's log, or the `…-diagnostics-…` artifact |
| *Test the patched capture and command code* fails | The patch no longer matches upstream at the pin | that step's log |
| A card says the build does not pass its checks | The text says which check | the text |

### Step B: receiver build with capture details (all three chips, about 6 minutes each)

For each of `esp32-c3`, `xiao-esp32-s3`, `xiao-esp32-c5-a`:

1. Flash *SDR receiver, espsdr-web build*. Connect in the tool.
2. The serial log shows "capture details on". The **gain used** stat shows a
   number.
3. Gain on Auto: note the number with nothing transmitting nearby, then with
   a phone held at the antenna. It should fall as the signal gets stronger.
4. Gain on Manual at three values across the slider's range (low, middle,
   high): the stat should read the same number as the slider each time.
5. Run the full self-test (decoder check on normal). Save the JSON.

| Check | Pass |
|---|---|
| `board.captureDetails` in the JSON | `true` |
| `board.build.revision` | ends `-dirty` (the patched tree) |
| Manual gain | `gainUsed.min` and `max` equal the slider value |
| Capture rate | within about 1 capture/s of the same board's earlier runs (19 to 20 at 8-bit) |
| Everything else | as that board's last stock run |

Decides: whether bits 20..27 hold the gain index on each chip (gap 3). If a
chip shows a constant or implausible number, the patch needs a per-chip rule
and that chip keeps the stock build meanwhile.

Send: three JSONs, and the four numbers from items 3 and 4 per board if they
look wrong.

### Step C: signal source alone (`xiao-esp32-c5-b`, about 10 minutes)

1. Flash *Signal source* with the card's default settings.
2. *Signal source control* → Connect. The status lines appear.
3. Watch for one minute. Copy the `STATUS?` line from the source log.
4. Press *One at a time*, watch 30 s, copy `STATUS?`. Press *All at once*.
5. Unplug and replug the board; connect again. It should be transmitting
   (uptime small, counters rising) without being told to.
6. Type `ID 2`, press *Save*, replug: `INFO` should end in `2`. Set it back
   to `1` and save.

| Check | Pass |
|---|---|
| BLE and 802.15.4 `sent` | rise steadily: about 10 and 20 per second |
| `failed`, all at once | stays 0, or a small fraction of `sent` |
| `failed`, one at a time | 0 |
| After replug | settings kept, transmitting |

Decides: whether BLE and 802.15.4 can share the C5's radio (your open
question). If `failed` climbs with both on and not when cycling, cycling
becomes the default.

Send: the `STATUS?` lines from items 3 and 4.

### Step D: sniffer against the source (`c5-a` as sniffer, `c5-b` as source, about 15 minutes)

Boards about a metre apart. Source on the default pattern.

1. Flash *Sniffer* to `xiao-esp32-c5-a`. *Sniffer* panel → Connect.
2. *Listen: BLE*, one minute. Download the summary.
3. *Listen: 802.15.4*, channel 15, one minute. Download the summary. Repeat
   on channel 20.
4. Tick *signal source only*, repeat item 2 for 30 s. Compare the counts.
5. *Listen: Wi-Fi*, channel 6, 30 s, with the filter off. Download the
   summary. (Your own network's frames; the source's Wi-Fi is still off.)

| Check | Pass |
|---|---|
| Source lines appear in the table (coloured) | on BLE and on 802.15.4 channels 15 and 20 |
| 802.15.4 share on one channel | near 25 % (the source visits four channels in turn) |
| BLE share | high; record the number |
| `dropped` | 0 with the filter on |
| Received strength | plausible for a metre: roughly -30 to -60 dBm |

Decides: that the source transmits what it should (independent of our own
decoders), and that the sniffer is a usable reference. This is the first
real 802.15.4 reception in the project.

Send: the summary JSONs. If nothing from the source appears, the frame log
of item 3 (privately).

### Step E: SDR receiver against the source (about 8 minutes per receiver)

Source `c5-b` on **Dense test pattern**. Receiver on the espsdr-web build.

1. `xiao-esp32-c5-a`: flash the receiver build back. Self-test with *decoder
   check* on **4× longer**, press *Decoder check only*. Save JSON and
   recordings.
2. Repeat with `esp32-c3` and `xiao-esp32-s3` as the receiver.

| Check | Pass |
|---|---|
| "signal source 1 heard" in the summary | for BLE on all three; for 802.15.4 at least on the C5 |
| 802.15.4 good checksums | more than 0: the decoder's first confirmation on real air |
| `sources[].share` | a few tenths of a percent to a few percent; compare with the estimates above |
| `gainUsed` on the source's channels | lower than on quiet channels (automatic gain reacting) |

Decides: gap 4, and gives the first measured number for how much of the air
a burst receiver catches, per chip and rate.

Send: three JSONs and three recording files.

### Step F: Wi-Fi from the source (experimental, about 15 minutes, do last)

Source `c5-b`, default pattern, then in the command box `WIFI ON`. Set
`COUNTRY` to your country code first.

1. `STATUS?` after 30 s: Wi-Fi `sent` rising, `failed` 0?
2. Sniffer on `c5-a`, *Listen: Wi-Fi* channel 6, *signal source only*: do
   source lines appear? Download the summary.
3. Source: `WIFIRATE 6`, repeat item 2. Then `WIFIRATE 24`.
4. If item 2 works: receiver build on `xiao-esp32-s3`, *Decoder check only*
   at 4×: does 802.11b report the source at 1 Mbit/s?
5. Source: `WIFI OFF`.

Decides: whether raw Wi-Fi transmit works at all on this ESP-IDF, and at
which rates. Nothing else depends on it; if `failed` equals the attempts,
stop there and send the `STATUS?` line (the `err` value says why).

### Step G: test tone (added with the tone image; any board as the tone, a receiver on the espsdr-web build, about 15 minutes)

Boards a metre apart. Receiver tuned to 2441 MHz at its lowest rate, manual
gain in the middle of its range.

1. Flash *Test tone* to `xiao-esp32-c5-b`. *Test tone* panel → Connect.
2. Carrier at 2440 MHz, attenuation 20 dB, hold 60 s, *Start carrier*. A
   single narrow line should appear 1 MHz below the centre of the spectrum.
   Put a marker on it and note frequency and level.
3. Attenuation 30 dB, start again: the line should drop by about 10 dB.
4. Let one run out: the line should disappear by itself when the countdown
   reaches zero. Close the page during another: it should still disappear.
5. *Start Wi‑Fi packets*, channel 6, 54 Mbit/s, receiver on Wi-Fi channel 6
   at 20 MS/s or more with the OFDM constellation view: a 64-QAM grid?
6. Repeat item 2 with the tone on the C3 and the S3 if there is time.

| Check | Pass |
|---|---|
| Carrier frequency | within about 0.1 MHz of 2440 (crystal error is a few tens of kHz) |
| 10 dB more attenuation | 8 to 12 dB lower on the receiver, while not clipping |
| Automatic stop | with and without the page |
| Wi-Fi packets | frames decode as 54 Mbit/s; constellation shows 64 points |

Decides: whether the published RF test functions work on this ESP-IDF and
these boards, which gain calibration and the 8 MS/s experiment both need
(`docs/firmware-research.md`).

Send: the marker readings from items 2 and 3, and the `STATUS?` text if the
board refuses anything.

### Order and time

A (waiting) → B (20 min) → C (10) → D (15) → E (25) → F (15) → G (15). About
an hour and three quarters at the bench. B is independent of C to F and can be done on
another day. If time is short, C and D alone answer the two newest
questions.

### After the batch

Each result goes into `hardware-log/README.md` with its file, and the
measured catch rates replace the estimates in this document and in
`docs/measured-limits.md`. Whatever fails becomes the next patch; whatever
passes unlocks the next step in the firmware plan (test tone and gain-table
calibration, which needs step B's result).
