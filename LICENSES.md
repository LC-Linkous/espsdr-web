# Licences in this repository

The top-level licence is the **GNU General Public License, version 3**
(**GPL-3.0-only**; see [`LICENSE`](LICENSE)). Copyright © 2026 LC Linkous.

| What | Where | Licence | Why |
|---|---|---|---|
| ESP-SDR serial client | `web/js/device/espsdr.js` (and the frozen copy in `web/classic/`) | **GPL-3.0-or-later** | Adapted from espsdr-demo's `radio.js`, which contains portions from [ESPARGOS/esp-web-sdr](https://github.com/ESPARGOS/esp-sdr) (GPL-3.0-or-later). It keeps the licence it arrived with. |
| Browser flasher | `web/flasher/` (`flasher.js`, `md5.js`) | **Apache-2.0**, © 2026 Lauren Linkous | Adapted from the author's own fox-bench flasher, which is published under Apache-2.0; kept under it so the two can share fixes. See `web/flasher/NOTICE`. |
| esptool-js 0.7.0 (Espressif), which bundles pako 2.1.0 | `web/flasher/vendor/esptool-js/` | **Apache-2.0** (pako: MIT AND Zlib) | Vendored unchanged; the page loads no code from a CDN. |
| Firmware images | built by CI, published as releases, described in `firmware/` | per image: see `firmware/LICENSE` | The stock SDR image is ESP-SDR, **GPL-3.0-or-later**; none of its source is stored here. The patches in `firmware/sdr-xw/` modify ESP-SDR and are **GPL-3.0-or-later** too. The signal source (`firmware/sigsrc/`), the sniffer (`firmware/sniffer/`) and the test tone (`firmware/tone/`) are this project's own, **GPL-3.0-only**. No binaries are stored. |
| Everything else | the rest, including `web/classic/`, `tests/`, `tools/`, `fixtures/`, `hardware-log/` and the documents | **GPL-3.0-only**, © 2026 LC Linkous | Original work (much of it first written for [espsdr-demo](https://github.com/interactive-hardware-interfacing/espsdr-demo) by the same author, copied here by the copyright holder). |

Files that carry an `SPDX-License-Identifier` line say the same thing in
machine-readable form. A file without one is covered by the row it falls
under in the table.

Apache-2.0 code may be combined into a GPLv3 work, so the flasher does not
change the licence of the whole.

## How the two fit together

GPL-3.0-or-later code may be used under GPL version 3, so the combination of
`espsdr.js` with the rest of the project is a single work under **GPLv3**.
There is no longer a split between incompatible licence versions: the project
as a whole can be copied, modified and redistributed under the terms in
`LICENSE`.

"-only" for the author's own files means version 3 and not automatically any
later version the Free Software Foundation may publish. The copyright holder
can widen that to "or later" at any time; it cannot be narrowed again for
copies already released.

## History

Through v1.0.0 (commit `bebb456`, 5 December 2026) the author's files were
**GPL-2.0-only** while `espsdr.js` was GPL-3.0-or-later, an intentional and
documented incompatibility that kept the combined work from being
redistributed. The author's files were relicensed to GPL-3.0-only by the
copyright holder in the change that introduced this version of the file.
Copies obtained before that change remain under the terms they were
published with.

## What is not in this repository

The receiver firmware is ESPARGOS's [ESP-SDR](https://github.com/ESPARGOS/esp-sdr)
(GPL-3.0-or-later). The page talks to it over a serial port; none of its code
is here apart from the adapted portions of `espsdr.js` noted above.
[`PROTOCOL.md`](PROTOCOL.md) records which upstream commit the page's protocol
baseline was taken from. The web fonts are loaded from Google Fonts at run
time and are not redistributed.

## For contributors

Contributions are accepted under GPL-3.0-only unless a file's header says
otherwise. Code taken or adapted from another project must name its source
and licence in the file header and in the table above.
