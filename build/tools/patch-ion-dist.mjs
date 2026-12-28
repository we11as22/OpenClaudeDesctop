#!/usr/bin/env node
// patch-ion-dist.mjs — idempotent patch for the extracted ion-dist (Claude web app) bundle.
// Fixes the Artifacts gallery empty state: with local 3p typed artifacts and an empty list the
// page rendered six dim placeholder tiles (padShortGrid) that looked like a stuck loading skeleton.
// After this patch placeholders are only drawn when at least one artifact is listed, so an empty
// gallery shows its normal empty-state message instead.
//
// Usage: node build/tools/patch-ion-dist.mjs [path/to/ion-dist-src]
import fs from 'node:fs';
import path from 'node:path';

const srcRoot = process.argv[2] || process.env.ION_DIST_SRC || path.resolve(process.cwd(), 'build', 'ion-dist-src');
const find = 'he=G&&me.underRow&&y===void 0&&v==="grid"&&!S&&!K?Math.max(0,6-E.length):0';
const replaced = 'he=G&&me.underRow&&y===void 0&&v==="grid"&&!S&&!K&&E.length>0?Math.max(0,6-E.length):0';
if (!fs.existsSync(srcRoot)) {
  console.error('patch-ion-dist: ion-dist source tree not found: ' + srcRoot);
  process.exit(1);
}
const v1 = path.join(srcRoot, 'assets', 'v1');
const matches = [];
for (const name of fs.readdirSync(v1)) {
  if (!name.endsWith('.js')) continue;
  const file = path.join(v1, name);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  if (text.includes(replaced)) {
    console.log('patch-ion-dist: already applied  ' + name);
    process.exit(0);
  }
  const n = text.split(find).length - 1;
  if (n > 0) matches.push({ file, n });
}
if (matches.length !== 1) {
  console.error('patch-ion-dist: FAILED (expected exactly one chunk with the anchor, found ' + matches.length + ')');
  process.exit(1);
}
const { file, n } = matches[0];
if (n !== 1) {
  console.error('patch-ion-dist: FAILED (anchor occurs ' + n + ' times in ' + path.basename(file) + ')');
  process.exit(1);
}
fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(find, replaced));
console.log('patch-ion-dist: applied to ' + path.basename(file));
