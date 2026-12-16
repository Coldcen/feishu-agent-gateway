#!/usr/bin/env node
/**
 * Structural audit: the ways this repository grows things nobody can see.
 *
 * **Why it is checked in.** Each of these was found by hand, one at a time, while refactoring — and one
 * of them (`statusText` defined twice in one class) had been shipping for a whole session with an
 * 88-line dead method behind it. JavaScript silently prefers the *later* definition of a duplicate class
 * member, so the dead copy is unreachable, invisible to every test, and invisible to `node --check`. A
 * human reading the file does not see it either: the two definitions sat 90 lines apart.
 *
 * The thirteen checks, in the order they are reported:
 *
 *  1. **Duplicate class members.** The later one wins; the earlier is dead.
 *  2. **Duplicate object keys.** The same preference, one construct over — and this one was in the tree
 *     too (`doDoctor`, written twice in one handler object), which is why it is checked rather than
 *     looked for by eye.
 *  3. **A failure recorded as an ordinary event.** `recordAlways('x-failed')` still reaches
 *     `/doctor`, but only through the name-based fallback kept for older trail files; the mark is what
 *     the report is supposed to read.
 *  4. **An event `/doctor` reads by name, recorded through the switch-gated `record`.** The interaction
 *     row is the place such an event is read without opening the file, so a name on its list has to
 *     survive the diagnostics switch being off — and `record` does not.
 *  5. **A command registered on one side only.** A `COMMANDS` row and a `dispatch` case are one thing;
 *     five commands shipped with one of the two missing while the other was present, and nobody noticed
 *     because the two ends agreed with each other about a table that lacked them.
 *  6. **A panel row for a command that does not exist.** `PANEL_PRESENTATION` is read through `COMMANDS`,
 *     so an orphan key is a row nothing can look up — and it is the fingerprint 5 leaves behind.
 *  7. **A method nothing in production can reach.** Mixin members are invisible to every other tool
 *     here; the five commands of 5 were found by a person reading the tree, and widening this scan to
 *     all of `lib/` found five more. Reachability is transitive — a method whose only callers are dead
 *     is dead — which is how the retired `/member` family (`handleMemberCommand`, `viewMembers`,
 *     `syncMembers` twice over) finally showed up. A deliberate keep says so with `@unused` and a
 *     reason, and what only it calls is then judged by consequence.
 *  8. **Exports nothing imports.** The symbol is dead outright.
 *  9. **Redundant exports.** Used inside their own file only: the keyword is what is dead. Reported
 *     without failing, because the fix is a judgement about a module's boundary.
 * 10. **Modules nothing imports.** A file left behind by a move.
 * 11. **Imports nothing uses.** The shadow a move leaves behind: the code goes to a new module and the
 *     import stays. Nothing fails, nothing warns, and the next reader believes the file still needs it.
 * 12. **State nothing reads.** A `let` that is only ever assigned. This one earned its place: moving a
 *     closure's state into a factory left the original declaration behind in the composition root, so
 *     `reconcile` reset a flag that no longer guarded anything — and after an app or domain change the
 *     `/` panel was never republished, because the real flag still said "already published". No test
 *     drove that path; a reader noticing the name twice did.
 * 13. **Import cycles.** Not fatal in JavaScript, but in this codebase a cycle means two layers have
 *     started depending on each other, which is how a "module" turns back into one big file.
 *
 * Usage: node scripts/audit.mjs [--json]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['vendor', 'node_modules', '.git', 'docs', 'dist']);

function collect(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) collect(path, out);
    } else if (/\.(ts|js|mjs)$/.test(entry) && !entry.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

const files = collect(ROOT).sort();
const sources = new Map(files.map((f) => [relative(ROOT, f), readFileSync(f, 'utf8')]));

/** 1. Duplicate members inside one class body. */
function duplicateMembers() {
  const found = [];
  for (const [file, src] of sources) {
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^(export )?class\s/.test(lines[i])) continue;
      const members = new Map();
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\}/.test(lines[j])) break;
        const m = /^  (?:async\s+)?(?:static\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(lines[j]);
        if (!m) continue;
        const name = m[1];
        if (members.has(name)) {
          found.push({ file, name, first: members.get(name), again: j + 1 });
        } else {
          members.set(name, j + 1);
        }
      }
    }
  }
  return found;
}

/**
 * 1b. Duplicate keys inside one object literal.
 *
 * **The same silent preference, one construct over**, and this check exists because the bug it looks for
 * was already in the tree: `doDoctor` was written twice in one handler object, twenty lines apart, and
 * nothing — not the tests, not `node --check`, not the class check above — could see it. The later
 * definition wins, so editing the first one would have done nothing at all.
 *
 * Only the literal shape this codebase actually uses is read: `const NAME = {` at column 0, members at two
 * spaces, up to the closing `};`. A nested literal is deeper than two spaces, and lines inside a template
 * literal are skipped by tracking backticks — a hint or a card body spanning lines must not be read as a
 * member list.
 */
function duplicateObjectKeys() {
  const found = [];
  for (const [file, src] of sources) {
    const lines = src.split('\n');
    let inTemplate = false;
    for (let i = 0; i < lines.length; i += 1) {
      const ticks = (lines[i].match(/`/g) ?? []).length;
      const insideTemplate = inTemplate;
      if (ticks % 2 === 1) inTemplate = !inTemplate;
      if (insideTemplate || ticks % 2 === 1) continue;
      if (!/^(export )?const [A-Za-z_$][\w$]* = \{$/.test(lines[i])) continue;
      const members = new Map();
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\};?\s*$/.test(lines[j])) break;
        const m = /^  (?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*[(:]/.exec(lines[j]);
        if (!m) continue;
        const name = m[1];
        if (members.has(name)) {
          found.push({ file, name, first: members.get(name), again: j + 1 });
        } else {
          members.set(name, j + 1);
        }
      }
    }
  }
  return found;
}

/**
 * 1c. A failure recorded as if it were an ordinary event.
 *
 * `recordFailure` writes a `failure: true` mark, and `/doctor` reads that mark to build its 最近异常 row.
 * An event whose *name* says it failed but which goes through `recordAlways` (or `record`, which is
 * switch-gated and would disappear with the diagnostics off) still reaches the report — through the
 * name-based fallback that exists for trails written by older versions. Relying on that is how the mark
 * rots: the fallback is a compatibility path, not a naming convention to keep using, and the failure
 * events recorded that way were found by hand rather than by anything that runs.
 *
 * The rule is mechanical on purpose: an event name containing `fail` (or ending in `threw`) must be
 * recorded as a failure. `recordFailure` itself does not match — the pattern wants the parenthesis
 * straight after `record`/`recordAlways`.
 */
function misrecordedFailures() {
  const found = [];
  for (const [file, src] of sources) {
    for (const m of src.matchAll(/\.(recordAlways|record)\s*\??\.?\(\s*'([^']+)'/g)) {
      if (/fail|threw/i.test(m[2])) found.push({ file, event: m[2], via: m[1] });
    }
  }
  return found;
}

/**
 * 1d. An event `/doctor` reads **by name**, recorded through the switch-gated `record`.
 *
 * The failure row is read by the `failure: true` mark, so any event may be a failure. The interaction row
 * is read by *identity* — `INTERACTION_EVENTS` in `lib/doctor.js` is the list — and the row's contract,
 * stated in the README and in its own tests, is that those events are kept **whether or not the
 * diagnostics switch is on**, because that row is where an interaction is read without opening the file.
 * `record` is gated on that switch; `recordAlways` and `recordFailure` are not. A name on the list written
 * through `record` therefore disappears exactly in the deployment someone is diagnosing: `card.rollover`
 * was on the list, gated, and unreadable, and the fix was found by hand.
 *
 * The list is read out of the reader's own source, so putting a name on it is what puts it under this
 * check — the two ends cannot drift apart without the audit saying so.
 */
function switchGatedInteractions() {
  const list = /const INTERACTION_EVENTS = new Set(?:<[^>]+>)?\(\[([\s\S]*?)\]\)/.exec(sources.get('src/shared/doctor.ts') ?? '');
  const found = [];
  for (const [, name] of (list?.[1] ?? '').matchAll(/'([^']+)'/g)) {
    const pattern = new RegExp(
      `\\.(record|recordAlways|recordFailure)\\s*\\??\\.?\\(\\s*'${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`,
      'g',
    );
    const gated = [];
    let kept = 0;
    for (const [file, src] of sources) {
      // Only the writers of the real trail: a suite's own double is not what `/doctor` reads.
      if (file.startsWith('scripts/')) continue;
      for (const m of src.matchAll(pattern)) {
        if (m[1] === 'record') gated.push(file);
        else kept += 1;
      }
    }
    if (gated.length > 0) found.push({ event: name, where: [...new Set(gated)].join(', '), via: 'record' });
    else if (kept === 0) found.push({ event: name, where: 'nothing writes it', via: '—' });
  }
  return found;
}

/**
 * 1e. A command registered on one side only.
 *
 * A typed command is three registrations that have to agree: a row in `COMMANDS` (which `/help` and the
 * `/` panel read), a `case` in `CommandRegistry.dispatch`, and a handler that answers it. Past omissions
 * showed that a handler and card can remain unreachable when both the parser row and dispatch case are
 * missing: `handleText` returns `null`, so the literal text is answered by the model instead.
 *
 * Two directions, because either one alone is half a defect: a table row with no case is a command that
 * parses and then does nothing, and a case with no row is a branch only a card can reach.
 *
 * The names are read out of the parser and the registry rather than listed here, so the check follows
 * whatever those two files actually say. String-literal `case` labels occur only in `dispatch`: the
 * action switch matches on the `ACTION_*` constants.
 */
function singleSidedCommands() {
  const parser = sources.get('src/channels/feishu/commands/parser.ts') ?? '';
  const registry = sources.get('src/channels/feishu/commands/registry.ts') ?? '';
  const rows = [...parser.matchAll(/\{\s*\n\s*name: '([a-z-]+)',([\s\S]*?)\n  \},/g)];
  const names = rows.map((m) => m[1]);
  // A `passthrough` row is answered before `dispatch` (the text goes to the engine as typed), so it has
  // no case by design; a case for one would be the defect.
  const passthrough = new Set(rows.filter((m) => /\n\s*passthrough: true,/.test(m[2])).map((m) => m[1]));
  const cases = [...registry.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]);
  const found = [];
  for (const name of names) {
    if (passthrough.has(name)) {
      if (cases.includes(name)) found.push({ name, where: 'passthrough row with a dispatch case' });
      continue;
    }
    if (!cases.includes(name)) found.push({ name, where: 'COMMANDS row, no dispatch case' });
  }
  for (const name of cases) {
    if (!names.includes(name)) found.push({ name, where: 'dispatch case, no COMMANDS row' });
  }
  return found;
}

/**
 * 1f. A `/` panel row for a command that does not exist.
 *
 * `PANEL_PRESENTATION` is read **only** through `slashPanelSpecs`, which walks `COMMANDS` — so a key with
 * no command beside it is a row nothing can ever look up. That orphan is also the fingerprint of 1e:
 * every command whose table row went missing left its panel icon behind (`group`, `bind`, `rebind`,
 * `unbind`, `migrate`), which is how the five were found after the fact. `member` was the last one, and
 * it was a different thing: the command is deliberately unrouted (see 1g), so its panel row was simply
 * dead and is gone.
 */
function orphanPanelRows() {
  const parser = sources.get('src/channels/feishu/commands/parser.ts') ?? '';
  const names = [...parser.matchAll(/\{\s*\n\s*name: '([a-z-]+)',/g)].map((m) => m[1]);
  const block = /const PANEL_PRESENTATION(?::\s*[^=]+)? = \{([\s\S]*?)\n\};/.exec(parser)?.[1] ?? '';
  return [...block.matchAll(/^\s{2}'?([a-z-]+)'?:\s*\{/gm)]
    .map((m) => m[1])
    .filter((name) => !names.includes(name))
    .map((name) => ({ name }));
}

/**
 * 1g. A method nothing in production can reach.
 *
 * These are mixins and helper objects: an object-literal member, not an export, so `node --check`,
 * `unusedExports` and every other tool here have nothing to say about it. Five command handlers had been
 * unreachable for the whole life of their feature (see 1e) and were found by a person reading the tree;
 * widening the scan to all of `lib/` turned up five more — a helper superseded by a better one, a
 * synchronous setter superseded by the promise that replaced it, and two client wrappers for endpoints
 * the channel never calls.
 *
 * **Reachability is transitive, and that is not a nicety.** The first version of this check asked "does
 * any line mention this name", which is a question a *dead* method answers just as well as a live one:
 * `/member` was retired from the command table, `handleMemberCommand` was marked `@unused`, and its three
 * helpers — `viewMembers`, `syncMembers` (the command) and `GroupManager.syncMembers` — were mentioned
 * only by each other, so every one of them read as "used". So a member is dead when nothing outside it
 * mentions it **or** when every mention sits inside a member that is itself dead, computed to a fixpoint.
 *
 * **"Mentioned" means on a line of production code**, not "called": `const track = this.replies.trackModel`
 * is a use, and a call through optional chaining (`this.x?.()`) is a call — an earlier version knew
 * neither, so it would have reported a live method as dead. Comment-only lines do not count, or a doc
 * comment mentioning a method would hide it, and neither does a *definition* line (two files can define
 * the same method name; the second definition is not a use of the first).
 *
 * **Three deliberate narrowings.** Only *production* sources count (`lib/`, `index.js`): a test that calls
 * a method by name does not make it reachable, and counting it would let a dead method hide behind its own
 * test — `setModel` had three test callers and no production one. A method kept on purpose says so with
 * `@unused` and a reason in its own doc comment: the decision is written where it is made, instead of in
 * an allowlist in this file that nobody would keep in step — and such a method is a *root* of deadness,
 * so what only it calls is reported too. And `constructor` is never judged: a constructor is reached with
 * `new X()`, so nothing can mention it and this check would call every one of them dead.
 */
function unusedMethods() {
  const production = [...sources].filter(([file]) => !file.startsWith('scripts/'));
  const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);
  /**
   * A member of an object literal or a class body: indented two spaces, optionally static/async, named,
   * and opening a block.
   *
   * The keyword check is what keeps this honest. `  if (typeof connection.awaitChannel === 'function')`
   * is a *statement* two spaces into a module-level function, and a scanner that read it as a member
   * both invented a member called `if` and skipped its line as a "definition" — which hid the very
   * mention that made `awaitChannel` reachable.
   */
  const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'do', 'else', 'case', 'throw', 'await', 'new', 'delete', 'void', 'yield', 'in', 'of']);
  const MEMBER = /^  (?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\((?:[^()]|\([^()]*\))*\)[^;{]*\{/;
  /** Every member written at the object/class body indentation, with the line span of its body. */
  const members = [];
  const fileLines = new Map();
  for (const [file, src] of production) {
    const lines = src.split('\n');
    fileLines.set(file, lines);
    const definitions = [];
    lines.forEach((line, index) => {
      const m = MEMBER.exec(line);
      if (m && m[1] !== 'constructor' && !KEYWORDS.has(m[1])) definitions.push({ name: m[1], line: index });
    });
    definitions.forEach((definition, k) => {
      // The doc comment attached to this member: the contiguous comment/blank lines directly above it.
      let top = definition.line;
      while (top > 0) {
        const previous = lines[top - 1].trim();
        if (previous === '' || previous.startsWith('//') || previous.startsWith('*') || previous.startsWith('/*')) {
          top -= 1;
        } else break;
      }
      // The body ends at the next member — or, for the last one, at the line that closes the object or
      // class. Without that bound a final member would own every line to the end of the file, and a
      // mention written *after* the object literal would be attributed to it instead of counting as a
      // use from module scope, which is exactly backwards.
      let end = k + 1 < definitions.length ? definitions[k + 1].line - 1 : lines.length - 1;
      for (let line = definition.line + 1; line <= end; line += 1) {
        if (/^\S/.test(lines[line])) {
          end = line - 1;
          break;
        }
      }
      members.push({
        file,
        name: definition.name,
        start: definition.line,
        end,
        kept: lines.slice(top, definition.line).join('\n').includes('@unused'),
      });
    });
  }
  const key = (member) => `${member.file}::${member.name}`;
  const definitions = new Set(members.map((member) => `${member.file}:${member.start}`));
  const byName = new Map();
  for (const member of members) {
    if (!byName.has(member.name)) byName.set(member.name, []);
    byName.get(member.name).push(member);
  }
  const mentions = new Map(members.map((member) => [key(member), { external: false, callers: new Set() }]));
  for (const [file, lines] of fileLines) {
    lines.forEach((line, index) => {
      if (isComment(line)) return;
      if (definitions.has(`${file}:${index}`)) return;
      const holder = members.find((member) => member.file === file && index >= member.start && index <= member.end);
      for (const [name, list] of byName) {
        if (!new RegExp(`\\b${name}\\b`).test(line)) continue;
        for (const target of list) {
          const record = mentions.get(key(target));
          if (!holder) record.external = true;
          else if (key(holder) !== key(target)) record.callers.add(key(holder));
        }
      }
    });
  }
  // A member marked `@unused` is dead by decision; everything only it reaches is dead by consequence.
  const dead = new Set(members.filter((member) => member.kept).map(key));
  for (let pass = 0; pass <= members.length; pass += 1) {
    let grew = false;
    for (const member of members) {
      if (dead.has(key(member))) continue;
      const record = mentions.get(key(member));
      if (record.external) continue;
      const callers = [...record.callers];
      if (callers.length === 0 || callers.every((caller) => dead.has(caller))) {
        dead.add(key(member));
        grew = true;
      }
    }
    if (!grew) break;
  }
  return members.filter((member) => dead.has(key(member)) && !member.kept)
    .map((member) => ({ file: member.file, name: member.name }));
}

/** 2. Exports with no importer anywhere. */
function unusedExports() {
  const dead = [];
  const redundant = [];
  for (const [file, src] of sources) {
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/g)) {
      const name = m[1];
      const importedElsewhere = [...sources].some(
        ([other, otherSrc]) => other !== file && new RegExp(`\\b${name}\\b`).test(otherSrc),
      );
      if (importedElsewhere) continue;
      const ownUses = (src.replace(m[0], '').match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length;
      (ownUses > 0 ? redundant : dead).push({ file, name });
    }
  }
  return { dead, redundant };
}

/** 3. Modules nothing imports. */
function orphanModules() {
  const imported = new Set();
  for (const src of sources.values()) {
    for (const m of src.matchAll(/(?:from|import\(|^import)\s*['"](\.[^'"]+)['"]/gm)) {
      const parts = m[1].split('/');
      const last = parts.pop().replace(/\.(ts|js|mjs)$/, '');
      imported.add(last);
      if (last === 'index' && parts.length > 0) {
        imported.add(parts.pop());
      }
    }
  }
  return [...sources.keys()].filter((file) => {
    if (
      file.startsWith('scripts/') ||
      file.startsWith('bin/') ||
      file.startsWith('src/types/') ||
      file === 'index.js' ||
      file === 'src/index.ts' ||
      // Spawned as the Claude adapter process (`ClaudeEngine.launchSpec`), never imported.
      file === 'src/engines/claude/side-entry.ts' ||
      // Loaded by Node's module.register() in the adapter subprocess.
      file === 'src/engines/claude/advisor-result-loader.ts'
    ) {
      return false;
    }
    const base = file.split('/').pop().replace(/\.(ts|js|mjs)$/, '');
    return !imported.has(base) && base !== 'index';
  });
}

/**
 * 4. Names a file imports but no longer mentions.
 *
 * Counted against the file with its import statements stripped, so an import cannot vouch for itself.
 */
function stripCommentsForAudit(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') {
          out += text[i] + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += text[i];
        i += 1;
      }
      if (i < text.length) {
        out += text[i];
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unusedImports() {
  const found = [];
  for (const [file, src] of sources) {
    const names = [];
    for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      for (const raw of m[1].split(',')) {
        const cleaned = raw.replace(/^\s*type\s+/, '').trim();
        const local = cleaned.split(/\s+as\s+/).pop().trim();
        if (local) names.push([local, m[2]]);
      }
    }
    for (const m of src.matchAll(/^import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/gm)) {
      names.push([m[1], m[2]]);
    }
    const body = stripCommentsForAudit(src).replace(/^import[\s\S]*?from\s*['"][^'"]+['"];?$/gm, '');
    for (const [name, from] of names) {
      const uses = (body.match(new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b', 'g')) ?? []).length;
      if (uses === 0) found.push({ file, name, from });
    }
  }
  return found;
}

/**
 * 5. A `let`/`var` that is declared and assigned but never read.
 *
 * A use counts as a *read* unless it is a plain assignment target. `x += 1`, `x++` and `x--` all read the
 * old value, so they are reads — treating them as writes made this report three false positives on a
 * clean tree, which is how a check earns its way out of the audit.
 */
function unreadState() {
  const found = [];
  const pureAssign = (name) => new RegExp('^' + name + '\\s*=(?!=)');
  for (const [file, src] of sources) {
    for (const m of src.matchAll(/\b(?:let|var)\s+([A-Za-z_$][\w$]*)\s*(?:=|;)/g)) {
      const name = m[1];
      const rest = src.replace(m[0], '');
      const uses = [...rest.matchAll(new RegExp('\\b' + name + '\\b', 'g'))];
      const reads = uses.filter((u) => !pureAssign(name).test(rest.slice(u.index)));
      if (uses.length > 0 && reads.length === 0) found.push({ file, name, assignments: uses.length });
    }
  }
  return found;
}

/** 6. Import cycles. */
function cycles() {
  const edges = new Map();
  for (const [file, src] of sources) {
    const outs = new Set();
    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const rawSpec = m[1].replace(/\.(js|mjs|ts)$/, '');
      const target = resolve(dirname(join(ROOT, file)), rawSpec);
      for (const candidate of [
        target,
        target + '.ts',
        target + '.js',
        target + '.mjs',
        join(target, 'index.ts'),
        join(target, 'index.js'),
      ]) {
        if (sources.has(relative(ROOT, candidate))) {
          outs.add(relative(ROOT, candidate));
          break;
        }
      }
    }
    edges.set(file, [...outs]);
  }
  const state = new Map();
  const found = new Set();
  const visit = (node, stack) => {
    if (state.get(node) === 'done') return;
    if (state.get(node) === 'open') {
      found.add([...stack.slice(stack.indexOf(node)), node].join(' → '));
      return;
    }
    state.set(node, 'open');
    for (const next of edges.get(node) ?? []) visit(next, [...stack, node]);
    state.set(node, 'done');
  };
  for (const node of edges.keys()) visit(node, []);
  return [...found];
}

const report = {
  duplicateMembers: duplicateMembers(),
  duplicateObjectKeys: duplicateObjectKeys(),
  misrecordedFailures: misrecordedFailures(),
  switchGatedInteractions: switchGatedInteractions(),
  singleSidedCommands: singleSidedCommands(),
  orphanPanelRows: orphanPanelRows(),
  unusedMethods: unusedMethods(),
  ...unusedExports(),
  orphanModules: orphanModules(),
  unusedImports: unusedImports(),
  unreadState: unreadState(),
  cycles: cycles(),
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const line = (label, items, format) => {
    console.log(`\n${label} — ${items.length}`);
    for (const item of items) console.log('  ' + format(item));
  };
  line('duplicate class members (the later definition wins; the earlier is dead)', report.duplicateMembers,
    (d) => `${d.name}  ${d.file}  (lines ${d.first} and ${d.again})`);
  line('duplicate object keys (the later definition wins; the earlier is dead)', report.duplicateObjectKeys,
    (d) => `${d.name}  ${d.file}  (lines ${d.first} and ${d.again})`);
  line('failures recorded as ordinary events (use recordFailure, which stamps the mark)', report.misrecordedFailures,
    (d) => `${d.event}  ${d.file}  (via ${d.via})`);
  line('events /doctor reads by name, recorded through the switch-gated record (they vanish with diagnostics off)',
    report.switchGatedInteractions, (d) => `${d.event}  ${d.where}  (via ${d.via})`);
  line('commands registered on one side only (a COMMANDS row and its dispatch case are one thing)',
    report.singleSidedCommands, (d) => `${d.name}  (${d.where})`);
  line('panel rows for a command that does not exist (PANEL_PRESENTATION is read through COMMANDS)',
    report.orphanPanelRows, (d) => `${d.name}`);
  line('methods nothing in production uses (mark a deliberate keep with @unused and a reason)',
    report.unusedMethods, (d) => `${d.name}  ${d.file}`);
  line('dead exports (referenced nowhere, not even in their own file)', report.dead,
    (d) => `${d.name}  ${d.file}`);
  line('redundant exports (used in their own file only — the keyword is what is dead)', report.redundant,
    (d) => `${d.name}  ${d.file}`);
  line('modules nothing imports', report.orphanModules, (f) => f);
  line('imports nothing uses', report.unusedImports, (d) => `${d.name}  ${d.file}  (from ${d.from})`);
  line('state that is assigned but never read', report.unreadState,
    (d) => `${d.name}  ${d.file}  (assigned ${d.assignments}x)`);
  line('import cycles', report.cycles, (c) => c);
  console.log('');
}

const fatal = report.duplicateMembers.length + report.duplicateObjectKeys.length
  + report.misrecordedFailures.length + report.switchGatedInteractions.length
  + report.singleSidedCommands.length + report.orphanPanelRows.length + report.unusedMethods.length
  + report.dead.length
  + report.orphanModules.length + report.unusedImports.length + report.unreadState.length
  + report.cycles.length;
process.exit(fatal > 0 ? 1 : 0);
