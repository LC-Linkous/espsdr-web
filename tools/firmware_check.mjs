#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Check a collected firmware set before it is published, and write its build.json.
//
//   node tools/firmware_check.mjs --image sdr-stock --dir out/sdr-stock [--run-url URL] [--idf esp32c3=<sha> ...]
//
// Refuses (exit 1) unless: the manifest passes the same checks the Firmware
// page applies, there is a build for exactly the profiles firmware/index.json
// lists, every part file is present with the size and SHA-256 the manifest
// gives, and the revision stamped into each build is the pinned commit: clean
// for an unchanged image, marked "-dirty" for one built with this repository's
// patches on top (upstream's own version stamp says so).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestProblems, stampFor } from '../web/js/ui/firmware.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, all = false) => { const out = []; process.argv.forEach((a, i) => { if (a === '--' + name) out.push(process.argv[i + 1]); }); return all ? out : out[0]; };

export function checkSet(image, dir) {
  const problems = [];
  const mf = join(dir, 'manifest.json');
  if (!existsSync(mf)) return { problems: ['manifest.json is missing'], manifest: null };
  const manifest = JSON.parse(readFileSync(mf, 'utf8'));
  problems.push(...manifestProblems(manifest, image));
  const have = Object.keys(manifest.variants || {}).sort(), want = [...image.profiles].sort();
  if (have.join() !== want.join()) problems.push(`built for [${have}] but firmware/index.json lists [${want}]`);
  for (const [id, v] of Object.entries(manifest.variants || {})) {
    if (image.source?.commit) {
      if (!v.git_revision) problems.push(`${id}: no revision stamped into the build`);
      else if (v.git_revision !== stampFor(image)) problems.push(`${id}: stamped revision ${v.git_revision} is not the expected ${stampFor(image)}`);
    }
    for (const part of v.parts || []) {
      const f = join(dir, id, part.name);
      if (!existsSync(f)) { problems.push(`${id}/${part.name} is missing`); continue; }
      const data = readFileSync(f);
      if (data.length !== part.size) problems.push(`${id}/${part.name}: ${data.length} bytes, manifest says ${part.size}`);
      if (createHash('sha256').update(data).digest('hex') !== part.sha256) problems.push(`${id}/${part.name}: SHA-256 differs from the manifest`);
    }
  }
  return { problems, manifest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const index = JSON.parse(readFileSync(join(ROOT, 'firmware/index.json'), 'utf8'));
  const image = index.images.find(i => i.id === arg('image')), dir = arg('dir');
  if (!image || !dir) { console.error('usage: firmware_check.mjs --image <id> --dir <collected set>'); process.exit(1); }
  const { problems, manifest } = checkSet(image, dir);
  if (problems.length) { console.error(`${image.id}: NOT publishable\n  - ` + problems.join('\n  - ')); process.exit(1); }
  const idf = Object.fromEntries(arg('idf', true).map(s => s.split('=')));
  const build = {
    image: image.id, name: image.name, licence: image.licence,
    source: image.source, idf,
    built: new Date().toISOString(), run_url: arg('run-url') || null, built_by: process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_REPOSITORY}@${process.env.GITHUB_SHA || ''}` : 'local',
    corresponding_source: 'The source commit above, built with the ESP-IDF commits above by .github/workflows/firmware.yml of the repository and commit in built_by.',
    files: Object.fromEntries(Object.entries(manifest.variants).flatMap(([id, v]) => v.parts.map(p => [`${id}/${p.name}`, p.sha256]))),
  };
  writeFileSync(join(dir, 'build.json'), JSON.stringify(build, null, 1) + '\n');
  console.log(`${image.id}: ${Object.keys(manifest.variants).length} builds, ${Object.keys(build.files).length} files, all checks passed; build.json written`);
}
