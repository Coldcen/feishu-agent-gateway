#!/usr/bin/env node
/**
 * Regenerate `src/shared/assets/context-icons.ts` — the two header glyphs (folder, git-branch)
 * drawn from scratch, because these belong to the card's own visual system, not to any vendor.
 *
 * Pure Node (zlib + a hand-rolled PNG encoder): no image dependency, deterministic bytes, and the
 * regeneration is reviewable. Outline style to match the card's line-icon accents, `#8F959E` to sit
 * at the `sc_faint` grey the surrounding text uses. Rasterised at 56x56 — 4x the 14px the card displays —
 * because Retina desktops and phones draw that 14px box with 28–42 device pixels; a 14x14 source
 * was upscaled there and read as blurry.
 *
 * Run: node scripts/context-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 56; // pixels; displayed at 14px (`size: '14px 14px'`), so 4x device density
const SS = 4; // supersample factor
const STROKE = 2.4; // stroke half-width, in 64-scale units
const COLOR = [0x8f, 0x95, 0x9e]; // sc_faint (light theme); mid-grey reads on dark cards too

// ── minimal PNG encoder ───────────────────────────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** RGBA PNG, one filter byte (0) per row. */
function encodePng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── geometry: distance to stroke centrelines ──────────────────────────────────────

const distToSegment = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

const distToCircle = (px, py, cx, cy, r) => Math.abs(Math.hypot(px - cx, py - cy) - r);

/** A quadratic bezier flattened into segments. */
function bezier(ax, ay, cx, cy, bx, by, steps = 24) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    pts.push([u * u * ax + 2 * u * t * cx + t * t * bx, u * u * ay + 2 * u * t * cy + t * t * by]);
  }
  return pts;
}

/** Folder: tabbed body outline, rounded corners approximated by short 45° cuts. */
function folderStrokes() {
  const seg = [];
  // Tab: from the body's left wall up, across, and down to the wall height.
  seg.push([9, 22, 9, 17], [9, 17, 12, 13], [12, 13, 26, 13], [26, 13, 30, 17], [30, 17, 32, 20]);
  // Body top from the tab join to the right wall, then down and around.
  seg.push([32, 20, 55, 20], [55, 20, 58, 23], [58, 23, 58, 50], [58, 50, 55, 54], [55, 54, 12, 54]);
  seg.push([12, 54, 9, 50], [9, 50, 9, 22]);
  return { seg, circ: [] };
}

/** Git branch: a stem with two nodes, a third node top-right, and a curve rejoining the stem. */
function branchStrokes() {
  const seg = [[22, 20, 22, 44]]; // stem between the two left nodes
  const curve = bezier(46, 22, 46, 41, 22, 41); // quarter curve onto the stem, landing horizontally
  for (let i = 0; i < curve.length - 1; i++) seg.push([curve[i][0], curve[i][1], curve[i + 1][0], curve[i + 1][1]]);
  return {
    seg,
    circ: [
      [22, 14, 5.5],
      [22, 50, 5.5],
      [46, 14, 5.5],
    ],
  };
}

function render(shape) {
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const { seg, circ } = shape;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let hits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = (x + (sx + 0.5) / SS) * 64 / SIZE;
          const py = (y + (sy + 0.5) / SS) * 64 / SIZE;
          let on = false;
          for (const [ax, ay, bx, by] of seg) {
            if (distToSegment(px, py, ax, ay, bx, by) <= STROKE) { on = true; break; }
          }
          if (!on) {
            for (const [cx, cy, r] of circ) {
              if (distToCircle(px, py, cx, cy, r) <= STROKE) { on = true; break; }
            }
          }
          if (on) hits++;
        }
      }
      if (hits > 0) {
        const at = (y * SIZE + x) * 4;
        rgba[at] = COLOR[0];
        rgba[at + 1] = COLOR[1];
        rgba[at + 2] = COLOR[2];
        rgba[at + 3] = Math.round(255 * (hits / (SS * SS)));
      }
    }
  }
  return rgba;
}

// ── emit the asset module ─────────────────────────────────────────────────────────

const glyphs = { folder: folderStrokes(), 'git-branch': branchStrokes() };
const table = {};
for (const [name, shape] of Object.entries(glyphs)) {
  const png = encodePng(render(shape), SIZE, SIZE);
  const base64 = png.toString('base64');
  table[name] = base64.match(/.{1,76}/g) ?? [];
}

const body = `/**
 * The two header glyphs — the workspace folder and the git branch — as inlined 56x56 PNGs,
 * displayed at 14px: the 4x source keeps them sharp on Retina desktops and phones.
 *
 * Drawn, not imported: they belong to the card's own line-icon system, at the \`sc_faint\` grey the
 * environment line's text uses, so the icon and the words sit at one visual weight. Inlined for the
 * reason every asset here is inlined: a built artefact carries no loose files.
 *
 * Regenerate with \`node scripts/context-icons.mjs\`.
 *
 * @module src/shared/assets/context-icons
 */

/** Context icon key to an inlined 56x56 PNG, base64. Rendered at 14px (4x density). */
export const CONTEXT_ICON_PNG_BASE64: Record<string, string[]> = {
${Object.entries(table)
  .map(([name, chunks]) => `  '${name}': [\n${chunks.map((c) => `    '${c}',`).join('\n')}\n  ],`)
  .join('\n')}
};

/** The PNG bytes for one context icon, or undefined when the name has no glyph. */
export function contextIconPng(name: string): Buffer | undefined {
  const chunks = CONTEXT_ICON_PNG_BASE64[String(name ?? '')];
  return chunks ? Buffer.from(chunks.join(''), 'base64') : undefined;
}
`;

const target = join(ROOT, 'src/shared/assets/context-icons.ts');
writeFileSync(target, body);
console.log(`[context-icons] wrote ${target}`);
for (const [name, chunks] of Object.entries(table)) {
  console.log(`[context-icons] ${name}: ${chunks.length} chunks, ${Buffer.from(chunks.join(''), 'base64').length} bytes`);
}
