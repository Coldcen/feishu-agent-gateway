/**
 * `feishu-gateway logs triage`: which warnings the running build still has, and which stopped.
 *
 * `gateway.log` is one file across every hot update. Reading it, a `card update failed` from before
 * the fix looks exactly like one from after it, so a review of "recent logs" re-reports problems that
 * were fixed days ago. This groups problem lines by signature and places each occurrence on the build
 * that wrote it:
 *
 *  - **Lines written since the build tag exists** carry it: `… [channel-feishu] [0.13.0+09157b7] WARN …`
 *    (`setLogBuild` in `shared/log.ts`).
 *  - **Older lines** are placed on the build named by the most recent update marker before them
 *    (`已回写飞书热更新完成卡片 {"buildId":…}`). A gateway that restarted without one keeps the previous
 *    build; that is a guess, and the report marks it.
 *
 * "Not seen in the current build" is evidence, not proof: a warning that happened once a week can be
 * quiet for a day by chance. The report says how long the current build has been running so the
 * reader can weigh it.
 *
 * @module src/gateway/log-triage
 */

import { open } from 'node:fs/promises';

const LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[channel-feishu\] (?:\[([^\]\s]+)\] )?(?:(ERROR|WARN) )?(.*)$/;

/** Words that make an untagged (older) line a problem. Matched on the message only, never the payload. */
const PROBLEM_WORDS =
  /\b(?:fail(?:ed|s|ure)?|error|refused|rejected|timeout|timed out|exceeded|unable|could not|cannot|silent-dead|ECONNRESET|ECONNABORTED)\b|失败|超时|拒绝|无法|未通过/i;

/** Lines that look like problems but are routine. */
const ROUTINE = [/^lark: sdk: \[ws\] (?:reconnect|ws client (?:ready|closed manually))/, /^lark: sdk: (?:client|event-dispatch) (?:is )?ready/];

/** Update markers that name the build the gateway switched to. */
const BUILD_MARKERS = [/已回写飞书热更新完成卡片 .*"buildId":"([^"]+)"/];

export interface TriageOccurrence {
  at: string;
  build: string;
  inferred: boolean;
}

export interface TriageGroup {
  signature: string;
  level: 'error' | 'warn' | 'unknown';
  count: number;
  first: string;
  last: string;
  /** Builds the signature appeared in, oldest first. */
  builds: string[];
  /** Occurrences written by the current build. */
  inCurrent: number;
  sample: string;
}

export interface TriageReport {
  currentBuild: string;
  /** When the current build wrote its first line inside the window (or the window start). */
  currentSince?: string;
  since: string;
  still: TriageGroup[];
  quiet: TriageGroup[];
}

/** The part of a message before its JSON payload. */
function messageHead(rest: string): { head: string; meta: string } {
  const at = rest.indexOf(' {');
  return at < 0 ? { head: rest, meta: '' } : { head: rest.slice(0, at), meta: rest.slice(at + 1) };
}

/**
 * One stable key per kind of problem: the message with ids and numbers folded, plus the provider's
 * error code when the payload has one — `card update failed` for a 300301 and for a 504 are different
 * problems with different fixes.
 */
export function signatureOf(rest: string): string {
  // The Feishu SDK logs its axios error as a JSON array: keep its message and code, not the dump.
  const sdk = /^lark: sdk: \[?\{"message":"((?:\\.|[^"\\])*)"/.exec(rest);
  if (sdk) {
    const code = /"code":(\d{3,})/.exec(rest)?.[1];
    return `lark: sdk: ${sdk[1].replace(/\d+/g, 'N').slice(0, 120)}${code ? ` · ${code}` : ''}`;
  }
  const { head, meta } = messageHead(rest);
  let key = head
    .replace(/\[id:[0-9a-f]+\]/g, '<id>')
    .replace(/\b(?:om|oc|ou|cli)_[A-Za-z0-9_-]+/g, '<id>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\d+/g, 'N')
    .slice(0, 160)
    .trim();
  const code = /code (\d{3,})/.exec(meta)?.[1] ?? /"(?:code|apiCode)":(\d{3,})/.exec(meta)?.[1] ?? /HTTP (\d{3})/.exec(meta)?.[1];
  if (code) key += ` · ${code}`;
  return key;
}

function isProblem(level: string | undefined, rest: string): boolean {
  if (level) return true;
  const { head } = messageHead(rest);
  if (ROUTINE.some((re) => re.test(head))) return false;
  return PROBLEM_WORDS.test(head);
}

/**
 * Group the problem lines of a log text by signature and by build.
 *
 * @param text The log, oldest line first.
 * @param options.currentBuild The build running now (`getLocalVersionInfo().buildId`).
 * @param options.since Only lines at or after this instant are counted; markers before it still set the build.
 */
export function triageLog(text: string, options: { currentBuild?: string; since?: Date }): TriageReport {
  const sinceIso = (options.since ?? new Date(0)).toISOString();
  // No build given (a source checkout has no release metadata): the newest build the log names is
  // the one running, since every hot update writes its marker.
  const currentBuild = options.currentBuild || lastBuildIn(text) || 'unknown';
  const groups = new Map<string, TriageGroup & { occurrences: TriageOccurrence[] }>();
  let build = '';
  let currentSince: string | undefined;

  for (const line of text.split(/\r?\n/)) {
    const match = LINE.exec(line);
    if (!match) continue;
    const [, at, tag, level, rest] = match;
    for (const marker of BUILD_MARKERS) {
      const named = marker.exec(rest)?.[1];
      if (named) build = named;
    }
    const lineBuild = tag || build || 'unknown';
    if (tag) build = tag;
    if (at < sinceIso) continue;
    if (lineBuild === currentBuild && !currentSince) currentSince = at;
    if (!isProblem(level, rest)) continue;

    const signature = signatureOf(rest);
    let group = groups.get(signature);
    if (!group) {
      group = {
        signature,
        level: level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'unknown',
        count: 0,
        first: at,
        last: at,
        builds: [],
        inCurrent: 0,
        sample: rest.slice(0, 400),
        occurrences: [],
      };
      groups.set(signature, group);
    }
    group.count += 1;
    group.last = at;
    group.sample = rest.slice(0, 400);
    if (level === 'ERROR') group.level = 'error';
    else if (level === 'WARN' && group.level === 'unknown') group.level = 'warn';
    if (!group.builds.includes(lineBuild)) group.builds.push(lineBuild);
    if (lineBuild === currentBuild) group.inCurrent += 1;
    group.occurrences.push({ at, build: lineBuild, inferred: !tag });
  }

  const all = [...groups.values()].map(({ occurrences: _occurrences, ...group }) => group);
  const byCount = (a: TriageGroup, b: TriageGroup) => b.count - a.count || b.last.localeCompare(a.last);
  return {
    currentBuild,
    currentSince,
    since: sinceIso,
    still: all.filter((g) => g.inCurrent > 0).sort(byCount),
    quiet: all.filter((g) => g.inCurrent === 0).sort((a, b) => b.last.localeCompare(a.last)),
  };
}

/** The last build a tag or an update marker names. */
function lastBuildIn(text: string): string | undefined {
  let build: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = LINE.exec(line);
    if (!match) continue;
    if (match[2]) build = match[2];
    for (const marker of BUILD_MARKERS) build = marker.exec(match[4])?.[1] ?? build;
  }
  return build;
}

/** `7d`, `36h`, `90m` → milliseconds; anything else → undefined. */
export function parseWindow(value?: string): number | undefined {
  const match = /^(\d+)\s*([dhm])$/i.exec(String(value ?? '').trim());
  if (!match) return undefined;
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[match[2].toLowerCase() as 'd' | 'h' | 'm'];
  return Number(match[1]) * unit;
}

const local = (iso?: string) => (iso ? iso.replace('T', ' ').slice(0, 16) : '-');

/** The report as a reader (or an agent) reads it. */
export function formatTriage(report: TriageReport, now = new Date()): string {
  const out: string[] = [];
  const ranHours = report.currentSince ? ((now.getTime() - Date.parse(report.currentSince)) / 3_600_000).toFixed(1) : undefined;
  out.push(`当前版本 ${report.currentBuild}${ranHours ? `，窗口内自 ${local(report.currentSince)} (UTC) 起运行约 ${ranHours}h` : '，窗口内没有这个版本写的日志'}`);
  out.push(`统计窗口：${local(report.since)} (UTC) 至今`);
  out.push('');
  out.push(`■ 当前版本仍在出现（${report.still.length} 类）`);
  if (report.still.length === 0) out.push('  （无）');
  for (const g of report.still) {
    out.push(`  - ${g.level === 'unknown' ? '' : `[${g.level}] `}${g.signature}`);
    out.push(`      当前版本 ${g.inCurrent} 次 / 窗口内共 ${g.count} 次，最近 ${local(g.last)}`);
    out.push(`      例：${g.sample.slice(0, 240)}`);
  }
  out.push('');
  out.push(`■ 当前版本未再出现（${report.quiet.length} 类，可能已修复；偶发问题需结合运行时长判断）`);
  if (report.quiet.length === 0) out.push('  （无）');
  for (const g of report.quiet) {
    out.push(`  - ${g.level === 'unknown' ? '' : `[${g.level}] `}${g.signature}`);
    out.push(`      共 ${g.count} 次，最后 ${local(g.last)}，出现于 ${g.builds.join(', ')}`);
  }
  out.push('');
  out.push('说明：旧日志行没有版本号，按其前最近一次热更新记录推断版本；版本号写进日志之前重启过的，推断可能偏旧。');
  return out.join('\n');
}

/** Read at most the last `maxBytes` of the log, starting on a line boundary. */
export async function readLogTail(file: string, maxBytes = 16 * 1024 * 1024): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await handle.close();
  }
}
