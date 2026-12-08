# firmware/

The firmware side of espsdr-web: the images the project builds, where they
come from, and the source of the ones written here.

| File | What |
|---|---|
| `index.json` | The images: id, what each is, its licence, its source, which chips it is built for, and the release it is published as. The build workflow and the Firmware page both read it. |
| `PROVENANCE.md` | Per image: upstream, commit, licence, what was changed. Updated in the same commit as any change. |
| `LICENSE` | Which licence covers which image. |

## How an image gets from here to a board

1. **Build.** `.github/workflows/firmware.yml` (Actions tab → *Build firmware* → Run workflow; it also runs when `index.json` changes). For `sdr-stock` it checks out the pinned upstream commit and the ESP-IDF commit upstream pins per target, builds each profile with upstream's `tools/build_firmware.py`, and collects them with upstream's `tools/collect_firmware.py`. `tools/firmware_check.mjs` then checks the set.
2. **Publish.** The set (binaries, `manifest.json`, `build.json`) is attached to a GitHub release named in `index.json`, as one `.tar.gz`.
3. **Serve.** The Pages deploy downloads each release into `web/firmware/<path>/` before uploading the site, so the page fetches binaries from its own origin. If a release does not exist yet the site still deploys and the image's card says it has not been built.
4. **Flash.** `web/firmware.html`: pick the board's port, the chip is detected, the matching build is checked against the SHA-256 in the manifest, written and verified, and the board is reset.

Binaries are never committed.

## Source in this directory

`sigsrc/`: the signal source, this project's own firmware (GPL-3.0-only). See
`sigsrc/README.md`.

## Planned

`sdr` (derived from ESP-SDR, with gain and timestamp in the capture header)
and `sniffer` (native radios), each as its own image with its own card. See `PROVENANCE.md` and the changelog.
