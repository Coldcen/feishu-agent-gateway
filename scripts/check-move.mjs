#!/usr/bin/env node
/**
 * The leftovers a move leaves behind.
 *
 * **Why this is a separate tool and not a check in `audit.mjs`.** Three formulations were tried as
 * general checks and all three were unusable:
 *
 *  - "identifiers declared nowhere" — 2 085 hits, because `{ batchUpdate }` in an object literal and a
 *    variable named `batchUpdate` are the same token stream to a regex;
 *  - "declared in exactly one other file, not imported here" — 91 hits, all object property names;
 *  - "assigned but never read" — that one *worked* (0 false positives) and is in the audit, but it only
 *    covers a variable that stays behind unused. It cannot see the worse case: the variable moved, and
 *    the caller kept **reading** it.
 *
 * That worse case happened twice in one round of this refactor. `panelSynced` moved into a factory and
 * `reconcile` kept resetting the copy nobody read, so the `/` panel was never republished after a domain
 * change. `settingsDebounceTimer` moved and the dispose path kept reading it, so disposal threw and four
 * listeners were never released. Neither is visible to a test that does not drive that exact path — and
 * the disposal one *was* caught by a test, which is the point: this tool is for finding them before the
 * test suite has to.
 *
 * The question it answers is narrow and precise, so it needs no guessing: **for each name the target
 * module declares, is the source file still talking about it?** Every hit is then a judgement — either
 * the name is part of the module's returned API, or it is a leftover.
 *
 * Usage:
 *   node scripts/check-move.mjs index.js lib/wiring/lifecycle.js
 */

import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const [sourceArg, targetArg] = process.argv.slice(2);
if (!sourceArg || !targetArg) {
  console.error('usage: node scripts/check-move.mjs <source-file> <target-module>');
  process.exit(2);
}

const ROOT = process.cwd();
const source = readFileSync(resolve(ROOT, sourceArg), 'utf8');
const target = readFileSync(resolve(ROOT, targetArg), 'utf8');

/** Module-level names the target declares. */
function declaredIn(src) {
  const names = new Set();
  for (const m of src.matchAll(/^(?:export\s+)?(?:const|let|var|function|class|async function)\s+([A-Za-z_$][\w$]*)/gm)) {
    names.add(m[1]);
  }
  // declarations inside the exported factory bodies are the ones that actually move
  for (const m of src.matchAll(/^  (?:const|let)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  return names;
}

/**
 * Names the target hands back, which the source is *supposed* to keep using.
 *
 * `{ local: public }` puts **both** names in play: the caller writes the public one, and the private one
 * is the implementation. Missing that made `offSettings: disposeSettings` look like a leftover.
 */
function returnedNames(src) {
  const names = new Set();
  // Brace-matched, not `[^}]+`: a returned object may nest one (`{ handlers: { ... }, ... }`), and
  // stopping at the first `}` read the inner keys as the API and everything else as a leftover.
  for (const m of src.matchAll(/return\s*\{/g)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (let i = end; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    const inner = src.slice(m.index + m[0].length, end);
    for (const raw of inner.split(',')) {
      for (const part of raw.split(':')) {
        const n = part.trim();
        if (/^[A-Za-z_$][\w$]*$/.test(n)) names.add(n);
      }
    }
  }
  return names;
}

/**
 * Names taken as parameters — a caller may use the same word for its own unrelated reason.
 *
 * Control-flow parens are stripped first: `if (settingsDebounceTimer) {` is not a signature, and reading
 * it as one hid the very leftover this tool exists to find.
 */
function parameterNames(src) {
  const names = new Set();
  const code = src
    .replace(/\b(?:if|for|while|switch|catch)\s*\([^)]*\)/g, ' ')
    .replace(/\b(?:function|class)\s+[A-Za-z_$][\w$]*/g, ' ');
  for (const m of code.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
    for (const raw of m[1].split(',')) {
      const n = raw.trim().split(/[=:]/)[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(n)) names.add(n);
    }
  }
  return names;
}

/** What the source imports from the target: those names are the API by definition. */
function importedFrom(src, targetPath) {
  const names = new Set();
  const base = targetPath.split('/').pop().replace(/\.(js|mjs)$/, '');
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!m[2].includes(base)) continue;
    for (const raw of m[1].split(',')) {
      const n = raw.trim().split(/\s+as\s+/).pop().trim();
      if (n) names.add(n);
    }
  }
  return names;
}

/** Comments and string bodies are not mentions of anything; only code is. */
function stripNoise(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

const declared = declaredIn(target);
const returned = returnedNames(target);
const parameters = parameterNames(target);
const imported = importedFrom(source, targetArg);
/**
 * Names the source declares for itself.
 *
 * A name that both files declare is not a leftover: each has its own, and the two are unrelated. This is
 * what separates `action` — a local in a dozen functions — from `settingsDebounceTimer`, which existed
 * only in the moved block and was still being read by the source's dispose path.
 */
const declaredInSource = new Set([...declaredIn(source), ...parameterNames(source)]);
const leftovers = [];
const api = [];

for (const name of [...declared].sort()) {
  // a whole-word mention anywhere in the source file, ignoring the import line itself
  const body = stripNoise(source).replace(/^import[\s\S]*?from\s*['"][^'"]+['"];?$/gm, '');
  if (imported.has(name) || parameters.has(name) || declaredInSource.has(name)) continue;
  if (!new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b').test(body)) continue;
  (returned.has(name) ? api : leftovers).push(name);
}

console.log(`# ${relative(ROOT, targetArg)} → checked against ${relative(ROOT, sourceArg)}\n`);

if (api.length > 0) {
  console.log(`still used as the module's API (${api.length}) — expected:`);
  for (const name of api) console.log(`  ${name}`);
  console.log('');
}

if (leftovers.length === 0) {
  console.log('leftovers (0) — the source no longer mentions anything private to the target.');
  process.exit(0);
}

console.log(`**leftovers (${leftovers.length}) — the source still talks about state that moved:**`);
for (const name of leftovers) {
  const line = stripNoise(source).split('\n').findIndex((l) => new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b').test(l));
  console.log(`  ${name}   first mentioned at ${relative(ROOT, sourceArg)}:${line + 1}`);
}
console.log('\nEach one is either a name that should be returned instead, or a caller that should stop.');
process.exit(1);
