#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Has upstream ESP-SDR changed the files this project's protocol baseline was
// taken from? Compares each watched file on upstream's branch with the hash
// pinned in tools/upstream_watch.json. Nothing of upstream's is stored here:
// only the commit and one SHA-256 per file.
//
//   node tools/upstream_watch.mjs                 report; exit 0 = no change, 2 = changed, 1 = could not check
//   node tools/upstream_watch.mjs --report f.md   also write the report as Markdown (for an issue)
//   node tools/upstream_watch.mjs --update        re-pin to upstream's current commit, after you have read the changes
//
// A change is a prompt to read, not an instruction to follow: decide per change
// whether the page (and later this project's firmware) should follow it, ignore
// it, or differ on purpose, then re-pin. PROTOCOL.md describes the policy.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const PIN_FILE = new URL('./upstream_watch.json', import.meta.url);
const args = process.argv.slice(2);
const update = args.includes('--update');
const reportPath = args.includes('--report') ? args[args.indexOf('--report') + 1] : null;
const pin = JSON.parse(readFileSync(PIN_FILE, 'utf8'));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const raw = (commit, path) => `https://raw.githubusercontent.com/${pin.repo}/${commit}/${path}`;

async function fetchFile(commit, path) {
  const res = await fetch(raw(commit, path));
  if (res.status === 404) return null;                       // removed or renamed upstream
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
// The number in the INFO reply, read from upstream's command table.
const protocolOf = buf => { const m = buf && /BURST_ID\s*"\s*(\d+)\s+burst/.exec(buf.toString('utf8')); return m ? Number(m[1]) : null; };

try {
  const head = execFileSync('git', ['ls-remote', `https://github.com/${pin.repo}.git`, `refs/heads/${pin.branch}`], { encoding: 'utf8' }).split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`could not read ${pin.repo}@${pin.branch}`);

  const rows = [], next = {};
  let protocol = null;
  for (const [path, pinned] of Object.entries(pin.files)) {
    const buf = await fetchFile(head, path);
    const now = buf ? sha256(buf) : null;
    next[path] = now ?? pinned;
    if (path === pin.protocol_source) protocol = protocolOf(buf);
    rows.push({ path, state: now === pinned ? 'same' : now === null ? 'missing' : 'changed' });
  }
  const changed = rows.filter(r => r.state !== 'same');
  const protocolMoved = protocol != null && protocol !== pin.protocol;
  const compare = `https://github.com/${pin.repo}/compare/${pin.commit}...${head}`;

  const lines = [
    `Upstream \`${pin.repo}\` (${pin.branch}) is at \`${head.slice(0, 7)}\`; this project's baseline was taken at \`${pin.commit.slice(0, 7)}\` (${pin.pinned}).`,
    '',
    ...(head === pin.commit ? ['Upstream has not moved since the baseline.'] : changed.length || protocolMoved ? [
      ...(protocolMoved ? [`**The protocol version in the INFO reply changed: ${pin.protocol} → ${protocol}.** Stock firmware built from this commit may not work with the page.`, ''] : []),
      'Watched files that differ from the baseline:', '',
      ...changed.map(r => `- \`${r.path}\`: ${r.state === 'missing' ? 'no longer at this path (removed or renamed)' : 'changed'} ([history](https://github.com/${pin.repo}/commits/${head}/${r.path}))`),
      '', `All changes since the baseline: ${compare}`,
      '', 'What to do: read the changes, decide whether the page should follow them, then run `node tools/upstream_watch.mjs --update` and commit the new pin. `PROTOCOL.md` has the policy.',
    ] : [`Upstream has new commits, but none of the ${rows.length} watched files changed. (${compare})`]),
  ];
  const report = lines.join('\n') + '\n';
  process.stdout.write(report);
  if (reportPath) writeFileSync(reportPath, report);

  if (update) {
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(PIN_FILE, JSON.stringify({ ...pin, commit: head, pinned: today, protocol: protocol ?? pin.protocol, files: next }, null, 2) + '\n');
    console.log(`\nRe-pinned to ${head.slice(0, 7)} (${today}). If the protocol itself changed, update PROTOCOL.md and fixtures/protocol_baseline.json to match.`);
    process.exit(0);
  }
  process.exit(changed.length || protocolMoved ? 2 : 0);
} catch (e) {
  console.error(`upstream watch could not run: ${e.message}`);
  process.exit(1);
}
