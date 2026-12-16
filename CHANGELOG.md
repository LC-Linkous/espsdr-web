# Changelog

## [Unreleased] — task-first layout

### Test tone image, and firmware research (not yet run on hardware)

- **Test tone** (`firmware/tone/`): this project's own firmware
  (GPL-3.0-only) on Espressif's published RF test functions. A steady carrier
  at any even MHz from 2402 to 2480 with attenuation in quarter-dB steps, or
  continuous Wi-Fi test packets at a chosen rate (802.11b, BPSK to 64-QAM,
  802.11n) or BLE test packets. It never starts by itself and stops by itself
  after a hold time. A separate image because the RF test functions take over
  the radio. A *Test tone* panel on the Firmware page drives it.
- **`docs/firmware-research.md`**: what reading upstream's capture code and
  ESP-IDF showed about a test tone, triggered capture, on-chip decimation and
  gain calibration, with a recommendation for each.
- Its source runs on a PC with the other two (`firmware/test/tone_host.c`),
  and its status replies are read by the page's code in
  `tests/firmware_host_test.mjs`.

### Coverage audit and test plan

- **`docs/test-plan.md`**: what the automatic tests cover and do not, and the
  bench plan for the three new firmware images (six steps, what to save, what
  passes, what each result decides).
- **The firmware's real source now runs on a PC** (`firmware/test/`): a
  stand-in for the ESP-IDF calls with a clock the test moves, a scripted
  serial port and radios that write down what they were asked. The signal
  source's schedule, one-at-a-time mode, every command, saved settings and
  failure counting, and the sniffer on all three radios, are checked this way
  in CI; `tests/firmware_host_test.mjs` then reads what they print with the
  page's own code. The receiver patch is tested against upstream's real
  shared code inside the firmware workflow.
- **Two sniffer faults found by it and fixed before any board ran it**: a BLE
  advertisement longer than the frame start reported the wrong length, and
  an old error code stayed in `STATUS?` after a later success.
- **Signal source control**: *Dense test pattern* and *Default pattern*
  buttons. A burst receiver hears a few percent of the time, so the default
  pattern is nearly invisible to it; the dense one is not.
- **Self-test**: a *decoder check* length choice (normal, or 4× longer for
  runs with a signal source), recorded in the report.
- **CI** runs every test script; several newer ones were never in its list.

### Receiver build with capture details, and a sniffer (first versions, not yet run on hardware)

- **SDR receiver, espsdr-web build** (`firmware/sdr-xw/`): ESP-SDR at the pin
  with one small patch. Boards running it list `XW_META` in `CAPS`; the page
  then asks for capture details and each capture reports the gain index it
  was actually taken at (first, lowest, highest, changes within the capture)
  and the board's clock. Other clients, and this page on a stock board, see
  the stock protocol. Only the patch is stored here.
- **Gain is now logged with level.** A "gain used" stat beside the peak
  level; `espsdr:gain_used` and `espsdr:board_time_us` on every capture of a
  recording; and in the self-test (report format 7) a gain summary on every
  rate, sweep channel and decoder channel row, next to its levels.
- **Sniffer** (`firmware/sniffer/`): this project's own firmware
  (GPL-3.0-only). The chip's own radio reports each frame it receives with a
  good checksum, with strength in dBm: Wi-Fi on one channel, BLE advertising,
  or 802.15.4 on one channel (ESP32-C5). It never transmits. A filter keeps
  only signal source packets for busy channels.
- **Sniffer panel** on the Firmware page: choose what to listen to, a live
  table, and per signal source how many numbered packets arrived and how
  strong. The summary download holds counts only; the frame log holds nearby
  devices' addresses and says so.
- **Build**: four more jobs in the firmware workflow (two per image),
  publishing `firmware-sdr-xw-3ab3b65` and `firmware-sniffer`.
- Untested until built and flashed: both firmware images, whether the gain
  bits read the same on all three chips, and every radio mode of the sniffer.

### Signal source firmware (first version, not yet run on hardware)

- **`firmware/sigsrc/`**: this project's own firmware (GPL-3.0-only, nothing
  from ESP-SDR) for the ESP32-C3, C5 and S3. It transmits short test packets
  on a schedule, each carrying a marker, source ID, sequence number, power and
  channel: BLE advertisements on every chip, 802.15.4 frames on the C5, and
  raw Wi-Fi frames (experimental, off by default; 1 / 6 / 24 / 54 Mbit/s).
  Never on 5 GHz channels that need radar detection.
- **Settings** live in their own flash partition. The Firmware page writes
  them when flashing, from boxes on the card: transmit from power-up or wait
  for `START`, which signal types, all at once or one at a time, ID, power,
  Wi-Fi country. Serial commands change them live; `SAVE` keeps them.
- **Signal source control** on the Firmware page: connect to a running source,
  see what each radio has sent and failed, change it, save it.
- **Build**: two new jobs in the firmware workflow, separate from the stock
  image's, publishing release `firmware-sigsrc`.
- **Receiver side**: the self-test's decoder check recognises the source's
  packets and reports, per source, how many distinct ones it caught out of the
  stretch of sequence numbers they span (report format 6). Connecting the tool
  to a source board now says what it is instead of failing to sync.
- **Formats are checked both ways**: the firmware's C code is compiled and
  tested on a PC and writes `fixtures/xwsrc_vectors.json`; the page's
  JavaScript must produce and parse the same bytes (`tests/xwsource_test.mjs`).
- Untested until built and flashed: the firmware itself, all radios at once,
  and raw Wi-Fi transmit.

### BLE and 802.15.4 on the ESP32-C5: wrong capture rate

- The rate chooser picked 4 MS/s for BLE and 802.15.4 on the C5 (the lowest
  multiple of 4 MS/s). The radio is tuned 2 MHz off a channel's centre to keep
  the DC spike out, and at 4 MS/s that puts the channel outside the span, so
  **the BLE and 802.15.4 presets decoded nothing on a C5**. The chooser now
  requires the span to hold the off-tuned channel: 8 MS/s on the C5. Other
  chips are unaffected (16 MS/s was already wide enough). Found by the
  self-test's decoder check: 0 access addresses in 198 captures on the C5
  against 89 and 123 on the C3 and S3.
- **C5 range**: upper edge 5805 MHz (was 5800), from frames decoded on
  channel 161.
- Hardware log: three format-5 self-test results (7 December). BLE is
  confirmed on live air on the C3 and S3; the corrected OFDM decoder on the C5.

### Firmware: directory, build pipeline, Firmware page

- **`firmware/`**: `index.json` (the images: what each is, licence, source,
  chips, release), `PROVENANCE.md`, `LICENSE`, `README.md`. It holds no source
  or binaries yet.
- **Build firmware workflow** (`.github/workflows/firmware.yml`, run by hand
  or when the index changes): checks out ESPARGOS/esp-sdr at the pinned commit
  `3ab3b65`, **unchanged**, builds ESP32-C3, ESP32-C5 and ESP32-S3 with
  upstream's own build script and pinned ESP-IDF, checks the result
  (`tools/firmware_check.mjs`: parts, hashes, the stamped revision is the pin
  and not dirty), publishes it as a release, and starts a site deploy.
- **Pages deploy** copies each release into `web/firmware/` first
  (`tools/firmware_fetch.mjs`), so binaries are served from the site's own
  origin and never committed. A missing release is skipped.
- **Firmware page** (`web/firmware.html`, linked from the header): one card per
  image with what it is, chips, licence, source links and build date. Flash
  detects the chip on the chosen port, refuses if there is no build for it
  before anything is erased, checks each part against its SHA-256, writes and
  verifies it, and resets the board. Cards for the three planned images.
- **`web/flasher/`** (Apache-2.0): adapted from the author's fox-bench flasher
  to write multi-part ESP-IDF builds, with esptool-js 0.7.0 vendored.
- **Upstream watch** is monthly and keeps one issue, rewriting it.
- **`docs/measured-limits.md`**: what the three boards were measured to do
  (USB throughput, capture rates, listening share, control timings, range).
- New tests: `tests/firmware_test.mjs`.

### Wi-Fi OFDM per subcarrier, frame format, and an export that keeps everything

- **I/Q scatter → "Selection, per subcarrier (Wi-Fi OFDM)"**: the selected
  frame's 48 data subcarriers for each data symbol in the capture, after
  equalising, with circles where the rate's own constellation sits (BPSK,
  QPSK, 16-QAM or 64-QAM). The plain scatter of an OFDM frame is a disc; this
  is where the modulation shows. Nothing is decoded from the payload.
- **Frame format** in the readout and the export: legacy 802.11a/g, 802.11n,
  802.11ac, 802.11ax or 802.11be, read from the two symbols after the legacy
  header (a repeated header, or BPSK turned 90 degrees). On a real 5 GHz
  recording the frames it calls 802.11ax all announce a length that is not a
  multiple of 3, which is that format's own rule and was not used to pick them.
- **Export packet data** (I/Q scatter): one JSON for the selected packet with
  every stage as measured and nothing normalised: the samples as captured, the
  channel after filtering, which samples the scatter kept and the factor it
  scaled them by, and for OFDM the frequency offset, the channel estimate, and
  per symbol the raw FFT bins, the pilot phase and the equalised subcarriers.
  A test rebuilds each stage from the one before it.
- The fixture `fixtures/wifiofdm_12db` now carries real BPSK / QPSK / 16-QAM /
  64-QAM payloads with pilots (regenerated).
- New: `tests/ofdm_constellation_test.mjs`.

### BLE decoder: wrong whitening seed

- **No real BLE packet had ever passed its CRC.** The whitening register was
  seeded with `0x40 | channel`; the specification puts a 1 in position 0 and
  the channel index, most significant bit first, in positions 1 to 6, which
  for this register is the channel bit-reversed. The fixture generator
  (`tools/synth_ble.py`) had the same seed, so the tests passed. The first
  decoder check on an ESP32-S3 showed it: 100 access addresses found, 0 good
  CRCs. With the seed fixed, the same recording holds 30 packets with a good
  CRC-24 from 22 addresses, and the whitening sequence for channel 37 matches
  the published one (`8D D2 57 A1 3D A7 66 B0`), now a test.
- `fixtures/ble_adv_15db` regenerated. `web/classic/` gets the corrected seed
  and nothing else.
- **802.11b is confirmed on real air** by the same run: ACK, RTS and CTS
  frames with a good FCS. Beacons are recognised but are longer than one
  capture (1.02 ms at 16 MS/s), so they can never be checked.
- Self-test format 5: the decoder check reports packets cut off by the end of
  the capture separately from checksum failures, and the capture length.

### Self-test: decoder check

- New step, and a **Decoder check only** button that runs just this step in
  about 35 s with no reset: BLE advertising on 37 / 38 / 39, Wi-Fi 802.11b on
  1 / 6 / 11 and 802.15.4 on channels 11 to 26, each at the rate and tuning
  offset the page's own Decode presets use. Per decoder and per channel it
  logs captures, things found, packets with a good checksum and packets that
  failed it, plus a count of distinct addresses (never the addresses).
- Captures that held something are kept (up to 50 per decoder, plus a few
  quiet ones) as one recording per decoder.
- All recordings of a run now download as **one `.tar`** holding a `.sigmf`
  archive each. Report format 4: `steps.decoders`, `scope`, `recordings`.
- The test plays the committed BLE and 802.15.4 fixtures through a fake radio,
  so the check itself is checked against known packets.

### Wi-Fi OFDM decoder: it had never decoded a real frame

- **The convolutional code was wrong.** The generators 133/171 (octal) were
  used unreversed in a shift register that keeps the newest bit as the least
  significant one. The generator of the test fixture
  (`tools/synth_80211g.py`) had the same mistake, so the tests agreed with
  each other. Every header decoded from real hardware before this change
  (including the 5 GHz "frames" reported on 6 December) was nonsense that
  happened to pass one parity bit. Found from a recording made by the
  self-test on an ESP32-C5; confirmed against the worked SIGNAL-field example
  in the 802.11 standard, which the corrected encoder reproduces bit for bit.
- **Headers are now checked against the air.** A header is accepted only if
  the airtime it announces matches how long the signal was measured to last
  (within 8 µs, or at least as long when the capture ends first), and the
  reserved bit is zero. The old "BPSK confidence" gate is gone: it rejected
  good frames and passed bad ones.
- **Every frame in a capture is decoded**, not only the first: a capture
  often holds a data frame and its ACK.
- Level and SNR are measured over the whole frame, which ends the negative
  SNR values.
- On the C5 recording (channel 36, 50 captures): 36 frames, all with
  matching airtime, where the old decoder reported 4 wrong ones.
- The fixture `fixtures/wifiofdm_12db` is regenerated with the right code and
  with payloads of the announced length. `web/classic/` gets the two
  corrected constants and nothing else.
- Self-test format 3: the sweep uses a capture rate the decoder can use on
  every chip (40 MS/s on the C3 and S3, where it had run at 16 MS/s and so
  could not have found a frame).
- Hardware log: the three format-2 self-test results of 6 December.

### Self-test: pick the active channel, not the tallest peak

- The 5 GHz sweep now decodes OFDM headers on every capture as it passes
  (8 captures per channel, was 4) and ranks channels by frame headers, then
  by how much of the span is above the floor. The first C5 run chose channel
  132 for a narrow spur 24 dB over the floor and decoded noise for 20 s.
  Report format 2: `frames` per sweep channel, `sweep.frames5`.
- Capture-rate text corrected from "about 6/s" to the measured 15 to 19/s.

### Devices tab: steady rows

- The Devices table is now updated in place instead of being rebuilt
  several times a second, and rows stay in the order devices were first
  heard (traced ones first) instead of re-sorting by last heard. Buttons no
  longer move or get replaced under the pointer mid-click, and the tab costs
  much less main-thread time.

### Markers and a taller spectrum

- **Up to eight markers** (was two), numbered M1 to M8, with a **marker
  table** under the spectrum: editable frequency, live level, held level,
  difference to a reference marker, channel, and Tune / To peak / Remove.
  *Add at peak* walks down the strongest signals; the table downloads as CSV
  and markers are remembered between visits.
- The **shaded range** and its power / SNR readout stay. With more than two
  markers the Range boxes choose which two bound it.
- Spectrum + waterfall **Size** gains a taller default (*normal*), with
  *compact* (the previous size) and a larger *tall*; the two now share the
  height equally.
- New: `web/js/ui/markers.js`, `tests/markers_test.mjs`.

### Hardware self-test

- **Diagnostics tab → Run self-test**: a fixed sequence on the connected
  board, written to one JSON file. Capture rate at every sample rate and
  both sample depths with a per-capture time split (controls, waiting for
  the board, reading the link, DSP); the same through the page's own loop;
  a sweep of three 2.4 GHz and all 5 GHz Wi-Fi channels (it runs on boards
  without 5 GHz too, to show the sweep completes without errors); OFDM
  header decoding on one 5 GHz channel with up to 50 raw captures kept as a
  SigMF recording; then Interrupt and Reset. It retunes the radio and
  reboots the board.
- `capture()` now returns `timing` (`setupMs`, `waitMs`, `readMs`, `dspMs`).
- New: `web/js/ui/selftest.js`, `tests/selftest_test.mjs`.

### Workspaces, traces and the packet dock

- **Spectrum + waterfall are always on**, in their own panel above
  everything else, with a Size control (compact / tall). They are no longer
  a window view.
- **Two workspaces** share the area below, switched with *Windows / Trace*:
  - *Windows* keeps the 1 / 2 / 4 layout. Views: Occupancy, Time domain,
    I/Q scatter, Signal level, When heard. The time domain and the scatter
    each have a *Live / Selection* switch; on Selection they show the packet
    selected in the dock (or the newest that passes its filter).
  - *Trace* shows up to four traces (A to D, each a colour and a dash
    pattern) as packet-only scatters with envelope and readings, beside the
    two comparison plots.
- **A trace is a device plus a mode**: follow its newest packet, or stay on
  one. Several traces can be on the same device, so several packets of one
  device sit side by side (*Keep this one too* on a trace, or *Keep this
  packet in a trace* on a packet row). A trace holds its burst itself, so a
  kept packet outlives the burst memory.
- **Packet dock** under both workspaces, collapsible, with two tabs:
  *Packets* (the table; clicking a row selects it) and *Devices* (one row
  per address: packets, last heard, usual gap, channels, level and level
  history, with a Trace button). Packets without an address are grouped by
  type and channel.
- **Waterfall ticks**: captures that held a packet from a traced device are
  marked at the waterfall's left edge in the trace's colour.
- New: `web/js/ui/{devices,traces,tracepanel}.js`,
  `web/js/plot/tracesview.js`, `tests/traces_devices_test.mjs`.

### Licence

- The author's files are relicensed from GPL-2.0-only to **GPL-3.0-only**.
  `web/js/device/espsdr.js` stays GPL-3.0-or-later, so the project is now one
  work under GPLv3 and the documented v1.0 incompatibility is gone. `LICENSE`
  is the GPLv3 text; `LICENSES.md` has the table and the history.

### Protocol baseline (containing drift from upstream ESP-SDR)

- The protocol the page relies on is frozen at **ESP-SDR burst protocol 6,
  upstream commit `3ab3b65`**: `PROTOCOL.md` states it,
  `fixtures/protocol_baseline.json` is the conversation, and
  `tests/protocol_baseline_test.mjs` replays it against the serial client.
- `tools/hw_baseline.py <port> --label "…"` replays the same conversation
  against a real board (needs pyserial) and saves the result, with link
  timing, under `hardware-log/`.
- Issue forms: bug report, hardware test report, upstream protocol change,
  idea. The weekly watch labels its issue `upstream`.
- `tools/upstream_watch.mjs` and a weekly workflow compare upstream's protocol
  files with pinned hashes and open an issue when they change. Nothing updates
  itself.
- The page reads the protocol number from `INFO` and the build from
  `VERSION?`, shows both on the Board tab, and warns when the board's protocol
  number is not the baseline's.
- `XW_` is reserved as the prefix for commands this project adds.

### Page

- **About page** (`web/about.html`, linked as About & limits): what the tool
  is, how to put ESP-SDR on a board with ESPARGOS's installer, the boards and
  which have passed the protocol baseline, the limits, the firmware and
  protocol baseline, links (including hackrf-web) and credits. The header no
  longer links hackrf-web directly; the empty state links to the setup steps.
- **5 GHz Wi-Fi (ESP32-C5).** *Scan 5 GHz* and *Decode 5 GHz Wi-Fi* presets,
  greyed out unless the connected board receives there. Channels 36 to 165
  are in the channel picker, the Wi-Fi overlay and a new *Wi-Fi 5 GHz*
  occupancy band; the OFDM airtime decoder checks every 20 MHz channel in the
  span at 5 GHz, and auto-hop steps the 5 GHz channels when the radio is tuned
  there. A 40 or 80 MHz frame, which repeats its legacy header on each channel
  it covers, is reported once with its width when the span shows more than
  one of its channels (`mergeWide`); a note under the counters explains what
  is and is not read.
- **Measured reception ranges** per chip family (`web/js/device/ranges.js`,
  from upstream's own measurements): tuning outside the connected board's
  range shows a note, because the firmware accepts any frequency.
- Presets now belong to a band: a 2.4 GHz preset brings the radio back from
  5 GHz, and the reverse; within its band a preset leaves the tuning alone.
- **I/Q scatter, packet only.** A *Show* control on the scatter switches from
  the whole capture to one packet's own samples: its channel isolated the way
  its decoder does it, and only the part where that channel was on the air.
  It follows the newest packet that passes the Packets filter (or the held
  packet), so filtering the table to one address shows that device's
  constellation (`web/js/ui/constellation.js`).
- **Hold one packet's burst.** *Hold next packet* in the Packets toolbar
  freezes the spectrum, time domain and I/Q views (and the table) on the burst
  the next packet is decoded from; every expanded row also has *Show this
  burst in the views*. The waterfall and occupancy keep running. *Save burst
  I/Q* writes that one burst as a `.sigmf` archive with the packet in its
  metadata; it replays through Open recording… and loads in numpy. The page
  keeps the last 120 bursts that decoded (`web/js/ui/bursts.js`). Packets now
  carry `burst`, the capture number they came from, which also appears in the
  JSON export.
- **Waterfall:** a size control (normal / tall / only) and a row thickness
  (1 / 2 / 4 px per capture), with a line saying how many captures and how
  many seconds are on screen. Both are remembered with the other settings.
- After a disconnect the windows stay usable: the invitation overlay now only
  appears before the first source has run, so packets can still be inspected
  and exported.
- Board tab: the GPIO buttons are laid out in columns (the S3 exposes 29
  pins), and boot-mode pins on the C3 and S3 are marked.

The page is reorganised around what the visitor wants to do; no decoder, DSP
or protocol code changed.

- **Desktop-first:** the page fills a wide window, with a one-line header.
- **Windows 1 / 2 / 4:** the plot area shows one, two or four views at once
  (Spectrum + waterfall, Occupancy, Time domain, I/Q scatter, Packets), the same idea
  as nanovna-web. Each window picks its view; choosing one that is already
  open swaps the two. Layout and views are remembered (`web/js/ui/panes.js`).
- **Tune**, **Display** and **Decode** are one control strip above the
  windows, with ±5 MHz steps and a channel picker; the readouts sit under
  the windows.
- **Packets is a view:** turning a decoder on opens the packet table in a
  window beside the plots (a second window if only one was open).
- **Light theme:** a toggle in the header next to About & limits; dark stays
  the default and the choice is remembered. The plots follow the theme; the
  console keeps its dark terminal look.
- One **Source** bar: Connect board, Try simulator and Open recording… sit
  together, with Record / Stop / Download beside the status.
- **Presets** (Scan 2.4 GHz, Decode BLE / Zigbee-Thread / Wi-Fi-ESP-NOW) set
  the decoder, band overlay and occupancy band in one click.
- When a decoder's auto tune + hop or optimize rate is driving a live board,
  the strip says so, locks frequency / span, and offers "Take manual
  control".
- **Packets**: a text filter, and click (or Enter) on a row to see every
  decoded field and the raw bytes. Resume redraws what arrived while paused.
- **Console** is open by default and five lines taller. A Log selector shows
  everything, commands + replies, or commands only; Download saves what is
  shown as a `.txt` with a header (version, source, firmware, settings); Copy,
  Clear and Hide sit beside it. ↑ / ↓ recall earlier commands, and the view
  stops following new lines while you are scrolled up.
- **Pause captures** keeps the connection and quiets the link so typed
  commands are the only traffic. **Interrupt** abandons a stuck exchange,
  drops unread bytes and resyncs, leaving captures paused. **Reset board**
  reboots the chip through the serial control lines (RTS), then syncs and
  negotiates again (`EspSdr.interrupt()` / `reset()`; not yet tried on
  hardware).
- The console also has a timestamps toggle, a drag handle to resize it
  (height remembered), quick-command buttons for the read-only queries the
  connected firmware supports, and a link health line (timeouts, damaged
  captures, resyncs, interrupts, resets, last error).
- Advanced, Recording options, Board, Settings and Diagnostics share one
  tabbed panel.
- **Board tab:** what the board reported when it was negotiated (firmware
  reply, capabilities, sample rates and depth, gain range, analog filter),
  plus Float / Low / High controls for the GPIO pins the firmware exposes.
- **Settings tab:** the page's controls are remembered between visits (can be
  turned off), with Reset to defaults and Export / Import as a JSON file.
  Imported files are checked: unknown keys and wrong types are ignored.
- An empty state replaces the blank plots before a source is running.
- The previous layout is kept, unchanged, at `web/classic/` (served as
  `classic/`), linked from the footer.

## [1.0.0] — 2026-12-04

First tagged release. A browser SDR for ESP32 boards running ESP-SDR burst
firmware: live spectrum / waterfall / time-domain / raw-I-Q over Web Serial,
selectable FFT window and I/Q image rejection, dBm calibration, SigMF record &
replay, a diagnostics panel, and four packet decoders — BLE advertising,
802.15.4 (→ Zigbee / Thread), Wi-Fi 802.11b (→ ESP-NOW), and Wi-Fi 802.11a/g
airtime-by-rate — each validated in CI (15 gates) against an independent
synthetic signal generator. Receive-only.

Licence settled: **GPL-2.0-only** (`web/js/device/espsdr.js` stays
GPL-3.0-or-later; see `LICENSES.md`). Open for the next release: real
over-the-air hardware capture to turn the synthetic fixtures into recorded
ones, and reconciling the GPLv2/GPLv3 split if redistribution is wanted.

The sections below record the work by phase, newest first.

### phase 6: Wi-Fi OFDM (airtime by rate)

- **802.11a/g OFDM L-SIG decoder** (`web/js/decode/ieee80211g.js`): recovers
  the PHY rate (6–54 Mbit/s) and length from the SIGNAL field, and the airtime
  each frame occupies. L-STF autocorrelation detect + coarse CFO → L-LTF fine
  timing/CFO/channel estimate → 64-FFT → equalize + pilot phase → 48 BPSK soft
  bits → deinterleave → Viterbi (K=7, 133/171, rate 1/2) → parse + parity.
  Reads the header only (not the OFDM payload). Per-packet SNR/RSSI.
- A frame is emitted only when the STF plateau (>0.5), BPSK confidence (>0.85)
  and L-SIG parity all agree — noise-only bursts yield nothing (0/300 measured).
- Decoder selectable in the UI; the counter line shows **airtime by rate**.
  Auto-hop reuses the 1/6/11 plan but tunes OFDM dead-centre (its DC subcarrier
  is null). The rate optimiser learns a "lowest multiple of 20 MHz" rule for
  OFDM (clean 20 MS/s baseband): 40 MS/s on the S3, 20 MS/s on the C5. OFDM has
  no MAC bytes, so export falls back from pcap to JSON for it.
- `tools/synth_80211g.py`: independent numpy OFDM L-SIG generator (own STF/LTF,
  interleaver, conv encoder, IFFT modulator) across all 8 rates; only the
  preamble + L-SIG are modulated (payload left as noise). CI regenerates and
  decodes it. New gate `wifiofdm_test`; `rate_opt_test` extended.
- README: OFDM decoder section, roadmap phase 6 done, hardware-recording note.

### phase 5: Wi-Fi 802.11b / ESP-NOW

- **802.11b DSSS decoder** (`web/js/decode/ieee80211.js`): 1 Mbps DBPSK with
  the 11-chip Barker sequence. Channelises each Wi-Fi channel (1/6/11) to
  baseband at the capture rate (one symbol = 11 chips = 1 µs = `rate/1e6`
  samples, so the symbol clock is integer at any rate), recovers chip timing by
  Barker correlation, differential-DBPSK demods, self-sync descrambles
  (x^7+x^4+1), locks the SFD, CRC-16 checks the PLCP header, reads the PSDU and
  checks the 802.11 FCS, then dissects the MAC. Adapts samples-per-symbol to
  the burst rate; per-packet SNR/RSSI; frames that overrun the burst window are
  marked truncated with header/addresses kept.
- **SSID** extraction from beacons/probe-responses; **ESP-NOW** dissector
  (`espnow.js`) parses the Espressif vendor action frame (OUI 0x18fe34) and
  pulls the payload byte-for-byte.
- Decoder selectable in the UI; **Auto tune + hop** adds the Wi-Fi 1/6/11 plan.
  The rate optimiser learns a "lowest rate ≥ 16 MHz" rule for Wi-Fi (it
  channelises without decimation, so it needs span, not an exact ratio) —
  16 MS/s on the S3, 20 MS/s on the C5. pcap export gains
  `LINKTYPE_IEEE802_11` (105): the MAC frame with its FCS re-appended.
- `tools/synth_80211b.py`: independent numpy DSSS generator (own Barker,
  scrambler, CRC-16/FCS-32, chip-rate modulator) emitting beacons with known
  SSIDs, ESP-NOW frames with known payloads, and data frames, at 20 MS/s so a
  short frame fits the burst window. CI regenerates it (two seeds) and decodes
  it. New gate `wifi_test`; `export_test` and `rate_opt_test` extended.
- README: Wi-Fi section, roadmap phase 5 done, hardware-recording notes for
  capturing beacons and ESP-NOW (channels, rate/window caveats, 1 Mbps only).

### phase 4: 802.15.4 / Zigbee / Thread

- **802.15.4 O-QPSK/DSSS decoder** (`web/js/decode/ieee802154.js`): preamble +
  SFD sync, 32-chip PN despread, PHR/PSDU read, FCS (CRC-16) check, and MAC
  dissection (frame type, PAN, short/extended addresses, seq). Scans every
  2.4 GHz channel (11–26) that falls inside the span; per-packet SNR/RSSI like
  the BLE path. ≥99 % on the committed 15 dB fixture in CI (80/80), zero
  false packets.
- **Zigbee** (`zigbee.js`) and **Thread/6LoWPAN** (`thread.js`) dissectors run
  on good-FCS data frames and surface protocol, addresses and header in the
  packet table's info column. Encrypted payloads resolve to headers only.
- Decoder selectable in the UI; **Auto tune + hop** now follows the active
  decoder's channel plan (BLE 37/38/39 or 802.15.4 11–26). pcap export gains
  `LINKTYPE_IEEE802_15_4_WITHFCS` (195) — the MPDU with FCS re-appended in
  on-air order, so Wireshark dissects Zigbee/Thread.
- `tools/synth_802154.py`: independent numpy O-QPSK generator (own PN table and
  modulator) → SigMF fixture; CI regenerates it and decodes it, cross-checking
  the two implementations. New gates: `ieee802154_test`, `dissector_test`,
  `export_test`.
- README: hardware-recording walkthrough for capturing live 802.15.4 with a
  C6 transmitter; phase 4 marked done.

### instrument & engine pass (after the audit)

- Decoder runs as a composable engine: a DecodeContext memoizes channelize()
  per sub-band (phase 4–6 PHYs share it), decodeFrame merges decoders and flags
  `interesting` on any detection. The FFT/spectrum and recording stay on the
  main thread on purpose — the worker drops bursts under load, which must never
  thin the faithful paths.
- Per-packet SNR/RSSI in the BLE output and packet table (measured SNR tracks
  the 15 dB fixture to within a dB). RSSI reads dBm when calibrated.
- Record-on-decode: keep all bursts (default) or only bursts the decoder finds
  interesting (detection, CRC pass or fail — so hard cases are kept).
- FFT window selection (Hann / Blackman-Harris / flat-top / rectangular) and
  optional blind I/Q-imbalance correction for image rejection (spectrum only;
  the scatter stays raw).
- dBm calibration: one-point reference offset; only absolute readouts shift,
  relative metrics are invariant.
- Min-hold trace; spectrum trace export (CSV) and plot export (PNG).
- Decoder counters warn when a high sample rate gives poor duty and Optimize
  rate is off. Header states receive-only and the no-audio/no-wideband limits.

### data-rate & display audit

- Capture, record and decode no longer wait on `requestAnimationFrame`, so they
  keep running when the tab is backgrounded (rAF suspends there, which used to
  halt capture and recording). Drawing is throttled to the display separately;
  under load, frames are draw-skipped, never data-dropped.
- Waterfall scrolls with a GPU self-blit (`drawImage`) instead of a full-canvas
  `getImageData`/`putImageData` readback every frame — the audit's biggest
  per-frame cost.
- New data-rate readouts: `bursts / s` (real cadence) and `% duty` (duty cycle
  = air time × cadence). Occupancy shows its window in seconds as well as
  captures. The simulator now paces itself to the real serial-transfer time
  (~164 ms/burst at 8-bit), so the readouts read like hardware instead of ~3.6×
  fast.
- Auto-hop dwell is time-based (3 s/channel) rather than a burst count, so it
  means the same on hardware and the simulator.
- New **Optimize rate** toggle (on by default): drops a live board to the
  lowest sample rate the active decoder can use, for a longer listen window per
  burst (better duty cycle). `tests/rate_opt_test.mjs` covers the choice.

### phases 2 and 3 (unreleased)

- SigMF recording (`.sigmf` archives, ci8/ci16, one capture entry per burst,
  bit-exact) and in-page replay of recordings through the same views.
- BLE advertising decoder in a Web Worker: channelizer + FM discriminator +
  matched filter, access-address search with per-candidate unbiased
  thresholds, dewhitening, CRC-24; dissects PDU type, AdvA, names,
  manufacturer IDs. ~4 ms per burst.
- Packet table (CRC-valid only; truncated marked; honest counters), JSON and
  pcap export (LINKTYPE_BLUETOOTH_LE_LL — verified against scapy's dissector),
  auto tune + hop across channels 37/38/39.
- Diagnostics card: Collect sample → Download JSON (board query replies with
  timing, three timed test captures, browser/session details) for bug reports;
  changes nothing on the board.
- Synthetic fixture generator `tools/synth_ble.py` (independent Python
  implementation); CI decodes the committed 15 dB fixture (gate: ≥99 %,
  currently 100/100) and a from-scratch regeneration.

### phase 1 scaffold

- Repo layout: `web/` is the GitHub Pages root; `tests/` run in CI on every push.
- Live spectrum, waterfall, time-domain and I/Q views over Web Serial, for any
  board running ESP-SDR burst firmware. Span, analog filter, FFT size, bit
  depth, gain/AGC, band overlay (Wi-Fi / BLE / 802.15.4), trace averaging,
  peak/max hold, persistence, two markers with Δ/power/SNR math, channel
  occupancy.
- "Try without hardware": a simulated ESP32-S3 (spectrum views only).
- Console with a send box that reads its replies; board I/O is serialised.
- Carried over from espsdr-demo v0.3 (same author); the beacon board, guided
  labs, data-logging zip and presenter mode stayed behind in the demo.
