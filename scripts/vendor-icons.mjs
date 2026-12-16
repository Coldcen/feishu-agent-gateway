#!/usr/bin/env node
/**
 * Regenerate `lib/assets/vendor-icons.js` from the upstream icon PNGs.
 *
 * The assets are the light-theme colour icons from `@lobehub/icons-static-png` (MIT), scaled to 64x64
 * and inlined — the same ones the runtime ships, so a model list looks the same in both. They are
 * committed rather than read at run time because a built artefact does not carry loose assets.
 *
 * Point it at a directory of PNGs named `<vendor>.png`, or at the runtime's own `vendor-icons.ts` to
 * re-derive from there. Copies nothing by itself; the generated file is the artefact.
 *
 * Run: node scripts/vendor-icons.mjs <png-dir | vendor-icons.ts>
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

const source = process.argv[2];
if (!source) {
  console.error('usage: node scripts/vendor-icons.mjs <png-dir | vendor-icons.ts>');
  process.exit(1);
}

/** Vendor to base64 PNG. */
const icons = {};

if (extname(source) === '.ts') {
  // The runtime's own inlined table — the arrays of base64 string literals it ships.
  const lines = readFileSync(source, 'utf8').split('\n');
  let vendor;
  for (const line of lines) {
    const open = /^  ([a-z]+): \[\s*$/.exec(line);
    if (open) {
      vendor = open[1];
      icons[vendor] = '';
      continue;
    }
    if (vendor && /^\s*\],?\s*$/.test(line)) {
      vendor = undefined;
      continue;
    }
    const chunk = vendor && /'([A-Za-z0-9+/=]+)'/.exec(line);
    if (chunk) icons[vendor] += chunk[1];
  }
  for (const [name, value] of Object.entries(icons)) if (!value) delete icons[name];
} else {
  for (const entry of readdirSync(source)) {
    if (extname(entry).toLowerCase() !== '.png') continue;
    icons[basename(entry, extname(entry))] = readFileSync(join(source, entry)).toString('base64');
  }
}

const names = Object.keys(icons).sort();
if (names.length === 0) {
  console.error('no icons found in', source);
  process.exit(1);
}

const entries = names
  .map((name) => {
    const chunks = icons[name].match(/.{1,128}/g).map((chunk) => `    '${chunk}',`).join('\n');
    return `  ${name}: [\n${chunks}\n  ],`;
  })
  .join('\n');

const file = `/**
 * One icon per model vendor, as an inlined PNG.
 *
 * ## Where these come from
 *
 * The same assets the runtime uses, ported as-is so a model list looks the same in both: the light-theme
 * colour icons from [\\\`@lobehub/icons-static-png\\\`](https://github.com/lobehub/lobe-icons) (MIT), scaled
 * to 64x64 and inlined as base64.
 *
 * Inlined rather than read from disk for the reason the runtime gives: a built artefact does not carry
 * loose assets, so a file path works in the source tree and fails everywhere else.
 *
 * \\\`other\\\` deliberately has no entry — an unknown vendor gets no icon, and its name is still on the row.
 * A missing vendor is not an error: the row renders without a badge.
 *
 * Regenerate with \\\`node scripts/vendor-icons.mjs <png-dir | vendor-icons.ts>\\\`.
 *
 * @module lib/assets/vendor-icons
 */

/** Vendor key to an inlined 64x64 PNG, base64. Shown at 20px, so it stays sharp on a retina display. */
export const VENDOR_ICON_PNG_BASE64 = {
${entries}
};

/** The decoded PNG for one vendor, or undefined when the vendor has no icon. */
export function vendorIconPng(vendor) {
  const chunks = VENDOR_ICON_PNG_BASE64[vendor];
  return chunks ? Buffer.from(chunks.join(''), 'base64') : undefined;
}

/** Every vendor that has an icon. */
export function vendorIconNames() {
  return Object.keys(VENDOR_ICON_PNG_BASE64);
}
`;

writeFileSync(new URL('../dist/shared/assets/vendor-icons.js', import.meta.url), file);
console.log(`wrote lib/assets/vendor-icons.js (${names.length} vendors: ${names.join(' ')})`);
