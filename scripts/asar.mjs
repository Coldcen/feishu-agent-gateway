#!/usr/bin/env node
/**
 * Read inside the DSH application bundle.
 *
 * **Why this is checked in.** Everything this plugin knows about its host — the `sessionController`
 * methods it calls, the `goals` service's compare-and-swap `ref`, the shape of a `goal/change` payload,
 * the five-level container limit a card must stay inside — was read out of this bundle rather than
 * guessed. `docs/host-apis.md` records what was found; this tool is how it is re-checked after a DSH
 * upgrade, which is the difference between documentation and a rumour.
 *
 * An `asar` is a JSON header followed by the concatenated file bodies, so reading one needs no
 * dependency: the header at offset 12 is its byte length, and each entry's `offset` is relative to the
 * end of the header. This does not extract by default — the bundle is ~100 MB and unpacking it to answer
 * one question is how a research step turns into a mess.
 *
 * Usage:
 *   node scripts/asar.mjs list [substring]        # every path, or those containing a substring
 *   node scripts/asar.mjs cat <path>              # one file's contents to stdout
 *   node scripts/asar.mjs grep <re> [<re>...]     # paths whose text matches **all** the patterns
 *   node scripts/asar.mjs extract <prefix> <dir>  # unpack a subtree
 *
 * The bundle path defaults to the installed application and can be overridden with `--asar <path>` or
 * `DSH_ASAR`, which is what a second checkout or an unpacked build needs.
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const DEFAULT_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';

const argv = process.argv.slice(2);
let asarPath = process.env.DSH_ASAR ?? DEFAULT_ASAR;
const flagAt = argv.indexOf('--asar');
if (flagAt !== -1) {
  asarPath = argv[flagAt + 1];
  argv.splice(flagAt, 2);
}

const [mode, ...rest] = argv;
if (!mode) {
  console.error('usage: node scripts/asar.mjs <list|cat|grep|extract> [...] [--asar <path>]');
  process.exit(2);
}

let buf;
try {
  buf = readFileSync(asarPath);
} catch (error) {
  console.error(`cannot read ${asarPath}: ${error?.message ?? error}`);
  console.error('pass --asar <path> or set DSH_ASAR if the application lives somewhere else.');
  process.exit(2);
}

// The header is a pickled directory tree; offset 12 holds its length.
const headerSize = buf.readUInt32LE(12);
const header = JSON.parse(buf.toString('utf8', 16, 16 + headerSize));
const base = 16 + headerSize;

function walk(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, path, out);
    else out.push({ path, size: Number(entry.size), offset: base + Number(entry.offset) });
  }
  return out;
}
const files = walk(header, '', []);

/** Text of one entry, decoded as UTF-8. */
const textOf = (file) => buf.subarray(file.offset, file.offset + file.size).toString('utf8');

if (mode === 'list') {
  const filter = rest[0];
  for (const file of files) if (!filter || file.path.includes(filter)) console.log(`${file.size}\t${file.path}`);
} else if (mode === 'cat') {
  const target = files.find((file) => file.path === rest[0]);
  if (!target) {
    console.error(`not in the bundle: ${rest[0]}`);
    process.exit(1);
  }
  process.stdout.write(textOf(target));
} else if (mode === 'grep') {
  if (rest.length === 0) {
    console.error('grep needs at least one pattern');
    process.exit(2);
  }
  const patterns = rest.map((source) => new RegExp(source));
  for (const file of files) {
    // A single minified bundle is not worth decoding to answer a question about source.
    if (file.size > 30_000_000) continue;
    if (patterns.every((re) => re.test(textOf(file)))) console.log(`${file.size}\t${file.path}`);
  }
} else if (mode === 'extract') {
  const [prefix, dest] = rest;
  if (!prefix || !dest) {
    console.error('extract needs a path prefix and a destination directory');
    process.exit(2);
  }
  let n = 0;
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const out = `${dest}/${file.path}`;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, buf.subarray(file.offset, file.offset + file.size));
    n += 1;
  }
  console.error(`extracted ${n} files to ${dest}`);
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}

console.error(`total files: ${files.length}`);
