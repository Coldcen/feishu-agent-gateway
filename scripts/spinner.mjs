#!/usr/bin/env node
/**
 * Inline `src/shared/assets/spinner.gif` into `src/shared/assets/spinner.ts`.
 *
 * The GIF file in the repo is the picture. The TypeScript file is what the gateway uploads:
 * a built package does not carry loose assets, so the bytes travel inside the module.
 * Replace the GIF, then run this.
 *
 * Run: node scripts/spinner.mjs
 */

import { readFileSync, writeFileSync } from 'node:fs';

const gifPath = new URL('../src/shared/assets/spinner.gif', import.meta.url);
const outPath = new URL('../src/shared/assets/spinner.ts', import.meta.url);
const bytes = readFileSync(gifPath);
const base64 = bytes.toString('base64');
const chunks = base64.match(/.{1,100}/g).map((chunk) => `  '${chunk}',`).join('\n');

const file = `/**
 * The channel's loading spinner, as an animated GIF.
 *
 * Feishu animates an \`img\` whose \`img_key\` is an animated GIF, and a \`standard_icon\` does not
 * turn. The picture itself is \`spinner.gif\` next to this file. The bytes are inlined because a
 * built package does not copy loose assets: the gateway uploads this buffer once per app.
 *
 * Replace the GIF, then regenerate with \`node scripts/spinner.mjs\`.
 *
 * @module src/shared/assets/spinner
 */

/** The checked-in loading GIF, ${bytes.length} bytes. */
export const PROGRESS_SPINNER_GIF_BASE64: any[] = [
${chunks}
];

/** The decoded GIF, for uploading to Feishu. */
export function progressSpinnerGif() {
  return Buffer.from(PROGRESS_SPINNER_GIF_BASE64.join(''), 'base64');
}
`;

writeFileSync(outPath, file);
console.log(`wrote src/shared/assets/spinner.ts (${bytes.length} bytes, ${base64.length} base64 chars)`);
