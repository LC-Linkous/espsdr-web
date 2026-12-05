# Licences in this repository

The top-level licence is **GPL-2.0-only** (see [`LICENSE`](LICENSE)).
Copyright © 2026 LC Linkous.

| What | Where | Licence | Why |
|---|---|---|---|
| ESP-SDR serial client | `web/js/device/espsdr.js` | **GPL-3.0-or-later** | Adapted from espsdr-demo's `radio.js`, which contains portions from [ESPARGOS/esp-web-sdr](https://github.com/ESPARGOS/esp-sdr) (GPL-3.0). This file keeps that licence whatever the rest of the repo uses. It is a **core component** — every session drives the board through it. |
| Everything else | the rest | **GPL-2.0-only**, © 2026 LC Linkous | Original work (much of it first written for [espsdr-demo](https://github.com/interactive-hardware-interfacing/espsdr-demo) by the same author, copied here by the copyright holder). |

The receiver firmware is ESPARGOS's [ESP-SDR](https://github.com/ESPARGOS/esp-sdr)
(GPL-3.0) and is not part of this repository.

## A deliberate incompatibility

A core file (`espsdr.js`) is **GPL-3.0-or-later** while the rest of the project
is **GPL-2.0-only**, and those two are mutually incompatible: GPLv2-only code
cannot be combined-and-redistributed with code that requires GPLv3. So the
project **as a whole cannot be redistributed as a combined work** under a single
GPL version as it stands.

This is intentional at v1.0. The author's aim is a project people can read, run,
fork and learn from, but that is **not** repackaged and redistributed until it
is stable, the over-the-air hardware pass is documented, and the licensing is
reconciled. The straightforward reconciliation later is to relicense the
author's own parts to **GPL-2.0-or-later** (or GPL-3.0), which lets the combined
work settle at GPLv3; that is explicitly left as a future step, not done here.

Nothing in this file restricts the rights the GPL grants you over the
individual files — it only explains why the *combination* is not meant for
redistribution yet.
