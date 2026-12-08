# SDR receiver, espsdr-web build (`sdr-xw`)

ESPARGOS's ESP-SDR at the commit this project is pinned to, with the patches
in `patches/` applied. Licence GPL-3.0-or-later, as ESP-SDR's. No ESP-SDR
source is stored here: CI checks out upstream at the pin, applies the
patches and builds with upstream's own build script.

## What the patches add

`0001-xw-meta.patch` (6 files, about 60 lines):

- `XW_META` in the `CAPS` reply of the ESP32-C3, ESP32-S3 and C5-family
  receivers.
- `XW_META ON` / `OFF` / `?` and `XW_TIME?`.
- While on, the header line of every capture gains
  `XW1 <done_us> <gain_first> <gain_min> <gain_max> <gain_changes>`: the
  board's clock when the capture finished, and the receiver gain index
  (bits 20..27 of each captured word, which the 8- and 10-bit formats
  drop) of the first sample, the lowest, the highest, and how many times
  it changed. The samples are untouched.
- `INFO` turns it off, so any client that starts a session the usual way
  gets exactly the stock protocol.

It is all in code shared by every receiver (`burst_capture.h`,
`burst_commands.h`), plus one word in three `CAPS` strings and a section in
upstream's `docs/protocol.md`.

## What it does not do

- The gain index is an index into the chip's gain table, not dB. Turning
  it into dB needs the calibration planned as a later step.
- `done_us` is this board's own clock. Two boards' clocks are related only
  through the computer (`XW_TIME?`), good to a few milliseconds over USB.
- Never run on hardware at the time of writing; the shared code compiles
  on a PC against stand-in headers.

## Keeping it current

The patch is made against the pin. When the pin moves (`firmware/index.json`,
both `sdr-stock` and `sdr-xw`), `git apply --check` it against the new
commit and regenerate it if upstream touched the same lines; the build
fails loudly if it no longer applies.

Build stamp: upstream's version record sees the patched tree, so the board
reports revision `<pinned commit>-dirty`. The checks expect exactly that
for this image.
