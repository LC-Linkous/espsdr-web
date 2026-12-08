#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Put the built firmware where the site serves it: web/firmware/.
//
//   node tools/firmware_fetch.mjs [--repo owner/name]
//
// Copies firmware/index.json there, then for each image downloads its release
// asset (firmware-<id>.tar.gz from the release named in index.json) and
// unpacks it into web/firmware/<path>/. An image whose release does not exist
// yet is skipped with a note; the Firmware page then says "not built yet".
// The Pages deploy runs this; run it by hand to test the page locally.
// web/firmware/ is generated and not committed.
import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--repo');
const repo = i > 0 ? process.argv[i + 1] : process.env.GITHUB_REPOSITORY || 'LC-Linkous/espsdr-web';
const index = JSON.parse(readFileSync(join(ROOT, 'firmware/index.json'), 'utf8'));
const out = join(ROOT, 'web/firmware');
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
copyFileSync(join(ROOT, 'firmware/index.json'), join(out, 'index.json'));

let got = 0;
for (const image of index.images) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(image.path) || !/^[A-Za-z0-9._-]+$/.test(image.release_tag)) { console.error(`${image.id}: bad path or tag in index.json`); process.exit(1); }
  const url = `https://github.com/${repo}/releases/download/${image.release_tag}/firmware-${image.id}.tar.gz`;
  try {
    const r = await fetch(url, { redirect: 'follow' });
    if (r.status === 404) { console.log(`${image.id}: no release ${image.release_tag} yet, skipped`); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const tgz = join(tmpdir(), `firmware-${image.id}-${process.pid}.tar.gz`);
    writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
    mkdirSync(join(out, image.path), { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', join(out, image.path), '--strip-components=1', '--no-same-owner']);
    rmSync(tgz, { force: true });
    console.log(`${image.id}: unpacked ${image.release_tag} into web/firmware/${image.path}/`); got++;
  } catch (e) { console.log(`${image.id}: could not fetch ${url} (${e.message}); skipped`); }
}
console.log(`${got} of ${index.images.length} images in place`);
