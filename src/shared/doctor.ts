/**
 * The channel's own health report, shown in the `/env` card (环境与自检) and by `gateway --doctor`.
 *
 * Everything this plugin does is invisible from the machine it runs on: it answers in Feishu, through
 * a long connection, against an app whose scopes and settings live in someone else's console. When
 * something is wrong the symptom is always the same — a card that does not appear, or does not
 * update — and the cause could be credentials, a missing scope, a failed upload, a lost binding, or
 * a card the API rejected.
 *
 * `/doctor` collapses that into one message. It is written for the person who can see the symptom
 * (they are in the chat) and for whoever has to read the result afterwards, so every line is either a
 * fact about this installation or the API's own error text.
 *
 * Two rules:
 *
 *  - **Never print a secret.** The app secret is reported as present or missing; nothing echoes it.
 *  - **Never fail.** A probe that throws becomes a failed line, not a failed command — a health check
 *    that dies on the unhealthy case is useless precisely when it is needed.
 *
 * @module src/shared/doctor
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrailLines } from './diagnostics.js';
import { scopeGrantLink } from '../channels/feishu/client/open-api/errors.js';
import { thoughtTranslationStatus } from '../channels/feishu/bridge/reply/thought-translate.js';

/** How many recent failure entries the report echoes. */
const TRAIL_TAIL = 5;

/** The retry reasons the wiring counts, as the report names them. */
const RETRY_LABEL = { groupReady: '群未就绪', cardNotVisible: '卡片未生效' };

/** A single probe's outcome. */
const ok = (label, detail) => ({ label, status: 'ok', detail });
const bad = (label, detail) => ({ label, status: 'bad', detail });
const warn = (label, detail) => ({ label, status: 'warn', detail });

/**
 * Run every probe.
 *
 * @param {object} deps
 * @param {() => object} deps.credentials
 * @param {{token: Function, listSlashCommands: Function, forgetToken: Function}} deps.openApi
 * @param {() => object|undefined} deps.connection
 * @param {{key?: string}} deps.spinner
 * @param {object} deps.state
 * @param {{file?: string, record?: Function, recordAlways?: Function, recordFailure?: Function}} deps.trail
 * @param {{ready?: boolean, probe?: Function}} [deps.cardkit] The card entity client; its `probe` is the
 *   one call that proves the whole channel can post. Declared here because it is destructured below and
 *   was missing from this list, which made every caller that passes it a type error.
 * @param {object} [deps.sessionGroups] The group manager's own status, read locally.
 * @param {() => Record<string, number>} [deps.sendRetries] Retries this process has made, by reason.
 * @param {() => Record<string, any>} [deps.engines] Local ACP Agent engine status map.
 * @returns {Promise<{rows: object[], summary: string}>}
 */
export async function diagnose({ credentials, openApi, connection, spinner, state, trail, cardkit, sessionGroups, sendRetries, engines, translateThinking }: any) {
  const rows: any[] = [];
  const { appId, appSecret, domain } = credentials() ?? {};

  rows.push(
    appId && appSecret
      ? ok('凭证', `已配置 · ${domain ?? 'feishu'}`)
      : bad('凭证', '缺少 App ID 或 App Secret，渠道不会连接'),
  );

  // The token is the first thing that proves the credentials actually work, and it is the same call
  // every other feature depends on.
  let tokenOk = false;
  try {
    // Freshly minted: a cached token would still say 换取成功 for up to two hours after a wrong secret
    // was saved, which is exactly when someone runs this.
    openApi.forgetToken?.();
    await openApi.token();
    tokenOk = true;
    rows.push(ok('tenant token', '换取成功'));
  } catch (error) {
    rows.push(bad('tenant token', shortFailure(error?.message ?? error, 160)));
  }

  const snapshot = connection?.() ?? {};
  rows.push(
    snapshot.state === 'connected'
      ? ok('长连接', '已连接')
      : warn('长连接', `状态 ${snapshot.state ?? '未知'}${snapshot.error ? ` · ${shortFailure(snapshot.error, 100)}` : ''}`),
  );

  // The native `/` panel is the one feature that fails silently when a scope is missing.
  if (tokenOk) {
    try {
      const commands = await openApi.listSlashCommands();
      rows.push(
        commands.length > 0
          ? ok('/ 面板', `已注册 ${commands.length} 条指令`)
          : bad('/ 面板', '一条都没有 — 需要 application:app_slash_command:read/write 权限，且飞书客户端约 5 分钟缓存'),
      );
    } catch (error) {
      const missing = error?.isScopeMissing === true;
      // **The one row that exists for a missing scope had the link and did not show it.** Feishu's denial
      // names the scopes and ends with the console URL that grants them; the canned sentence below is
      // friendlier, but on its own it leaves the operator to find the app by hand. Both, then: the scope
      // it needs, and the page that grants it.
      const { link } = reasonAndLink(error?.message);
      rows.push(
        bad('/ 面板', missing
          ? `缺少 application:app_slash_command:read/write 权限${link ? ` · 申请：${link}` : ''}`
          : shortFailure(error?.message ?? error, 160)),
      );
    }
  } else {
    rows.push(warn('/ 面板', '凭证不可用，无法检查'));
  }

  // **The probe that matters most.** Every reply is a card entity, so a `card.create` that fails
  // takes the whole channel down — and it fails with HTTP 200 and a non-zero `code`, which is
  // invisible unless something goes looking for it. This does exactly that, with the smallest legal
  // card, and reports Feishu's own words.
  rows.push(await probeCardCreate(cardkit));

  // Thought translation fails open, so a missing `translation:text` scope only ever looks like
  // "the reasoning is still English". One real call answers it.
  if (translateThinking) rows.push(await probeTranslation(openApi, tokenOk, translateThinking()));

  /**
   * Session groups, read from local state only.
   *
   * Deliberately **no API call**: the two things worth probing — whether an ordinary member can see a
   * workspace tag, and whether a hand-made group can be renamed — both need a specific chat and a real
   * person, and a self-check that guesses at them would be worse than one that says it cannot tell. What
   * this row can do is make the *shape* legible: how many groups exist, and is the tag
   * tag feature on (the switch whose client-side effect is unverified).
   */
  if (sessionGroups) {
    const info = sessionGroups() ?? {};
    rows.push(
      ok(
        '会话群',
        `${info.groups ?? 0} 个群 · 统一标签 ${info.tagSwitch ? '开' : '关'}${
          info.tagSwitch ? '（客户端可见性需人工确认）' : ''
        }`,
      ),
    );
  }

  rows.push(
    spinner?.key
      ? ok('加载动画', '已上传并复用')
      : warn('加载动画', '未上传，状态栏回退为静态图标'),
  );

  rows.push(
    state.ephemeral
      ? bad('状态目录', `${state.dir}（临时目录 — 重启会丢失所有会话绑定）`)
      : ok('状态目录', `${state.dir} · ${state.count?.() ?? 0} 个会话绑定`),
  );

  if (engines) {
    const engineMap = engines() ?? {};
    for (const st of Object.values((engineMap) as Record<string, any>)) {
      if (!st || typeof st !== 'object') continue;
      const ver = st.version ? ` v${st.version}` : '';
      rows.push(
        st.online && st.authenticated !== false
          ? ok(`引擎 · ${st.label ?? st.id}`, `在线${ver} · ${st.detail ?? 'ACP 就绪'}`)
          : warn(
              `引擎 · ${st.label ?? st.id}`,
              `${st.online ? `已安装${ver}（待登录）` : '离线'} · ${st.detail ?? '未检测到可用进程'}`,
            ),
      );
    }
  }

  // Answering "is the running code the code you just edited?" without needing the machine it runs on.
  const generation = describeGeneration();
  rows.push(generation.ok ? ok('代码版本', generation.detail) : warn('代码版本', generation.detail));

  const failures = readRecentFailures(trail);
  rows.push(
    failures.length === 0
      ? ok('最近异常', '没有记录到失败')
      : bad('最近异常', failures.join('\n')),
  );

  // The other half of "nothing happened": an interaction that produced no failure — a click that was
  // refused, a frame dropped for a session this channel could not place, a conversation moved off a
  // retired session, a card adopted after a reload. All of them return cleanly, so this row is the
  // only place they can be seen without reading the trail file.
  const interactions = readRecentInteractions(trail);
  rows.push(
    interactions.length === 0
      ? ok('最近交互', '没有记录到卡片点击或路由变化')
      // Informational: an ordinary click is not something to confirm, and counting it as a warning
      // meant the summary never read 一切正常 again once anyone had used a card.
      : ok('最近交互', interactions.join('\n')),
  );

  // Sends Feishu refused while something they depended on was still propagating, and that went out on a
  // later attempt. **Zero is reported too**, because the useful reading is the opposite of a failure: on
  // a tenant where groups are slow to become ready, every new session takes this path, and nothing about
  // the chat says so — the answer simply arrives a second later than it could have.
  const retries = sendRetries?.() ?? {};
  const retryTotal = Object.values((retries) as Record<string, any>).reduce((sum, count) => sum + (Number(count) || 0), 0);
  rows.push(
    retryTotal === 0
      ? ok('发送重试', '本进程没有重试过发送')
      : warn(
          '发送重试',
          `共 ${retryTotal} 次，均已自动恢复：` +
            Object.entries((retries) as Record<string, any>)
              .map(([reason, count]: any) => `${RETRY_LABEL[reason] ?? reason} ${count}`)
              .join(' · '),
        ),
  );

  // Which part of the 环境与自检 card each row belongs to; see `sectionOf`.
  for (const row of rows) row.section = sectionOf(row.label);

  const problems = rows.filter((row) => row.status === 'bad').length;
  const warnings = rows.filter((row) => row.status === 'warn').length;
  const summary = problems
    ? `${problems} 项异常`
    : warnings
      ? `${warnings} 项待确认`
      : '一切正常';

  return { rows, summary };
}

/**
 * The card section a row is shown in: the Feishu side, this machine, the engines, the running build,
 * or the trail. The `/env` card lays the report out by these; the CLI report ignores them.
 */
function sectionOf(label) {
  if (label === '状态目录') return 'local';
  if (label === '代码版本') return 'gateway';
  if (label === '最近异常') return 'failures';
  if (label === '最近交互') return 'trail';
  if (String(label).startsWith('引擎 · ')) return 'engine';
  return 'channel';
}

/**
 * Whether thought translation can actually run here, plus how this process has fared with it.
 *
 * Off is a plain `ok`: nothing to check. On, the probe is the same call a turn makes, with a short
 * English sentence, because there is no API that lists an app's granted scopes.
 */
const FALLBACK_LABEL = {
  paused: '暂停中',
  mask: '占位符丢失',
  quality: '译文不合格',
  deadline: '超时',
  expired: '回合结束',
  timeout: '接口超时',
  rate: '限流',
  scope: '无权限',
  busy: '预算不足',
  retry: '服务端错误',
  invalid: '请求无效',
  other: '其他',
};

async function probeTranslation(openApi, tokenOk, enabled) {
  if (!enabled) return ok('思维链中文', '已关闭');
  const status = thoughtTranslationStatus();
  const tally =
    status.segments > 0
      ? ` · 本进程 ${status.segments} 段，译成 ${status.translated} 段${
          status.fallback > 0
            ? `，原文显示 ${status.fallback} 段（${Object.entries(status.reasons)
                .map(([reason, n]) => `${FALLBACK_LABEL[reason] ?? reason} ${n}`)
                .join('、')}）`
            : ''
        }`
      : '';
  if (!tokenOk || typeof openApi?.translateText !== 'function') return warn('思维链中文', `凭证不可用，无法检查${tally}`);
  try {
    await openApi.translateText({ sourceLanguage: 'en', targetLanguage: 'zh', text: 'Check the gateway logs.' });
    const paused = status.paused ? ` · 暂停中（${FALLBACK_LABEL[status.reason] ?? status.reason}），约 ${Math.ceil(status.resumeInMs / 1000)} 秒后恢复` : '';
    return paused ? warn('思维链中文', `接口可用${paused}${tally}`) : ok('思维链中文', `接口可用${tally}`);
  } catch (error) {
    const { link } = reasonAndLink(error?.message);
    return bad(
      '思维链中文',
      error?.isScopeMissing === true || /permission|scope|access denied|尚未开通|免费版/i.test(String(error?.message))
        ? `缺少 translation:text（文本翻译）权限，思考会显示原文${link ? ` · 申请：${link}` : ''}${tally}`
        : `${shortFailure(error?.message ?? error, 140)}${tally}`,
    );
  }
}

/**
 * Try to create a card entity, and report exactly what Feishu says.
 *
 * A real `card.create` rather than a permission lookup: there is no API that lists an app's granted
 * scopes, and the only question worth answering is whether the call this channel makes all day
 * actually works. The card is the smallest legal one and is not sent anywhere.
 */
async function probeCardCreate(cardkit) {
  if (!cardkit?.ready) return warn('卡片创建', '连接未就绪，无法探测');
  try {
    const cardId = await cardkit.probe();
    return ok('卡片创建', `可用 · ${String(cardId).slice(0, 12)}…`);
  } catch (error) {
    const message = String(error?.message ?? error);
    // The one failure worth naming outright: it is by far the most common, and the error text alone
    // does not say which scopes are missing.
    if (/cardkit|permission|scope|权限/i.test(message)) {
      return bad('卡片创建', `${message} — 需要在飞书开放平台给应用加上 cardkit:card:read / cardkit:card:write`);
    }
    return bad('卡片创建', shortFailure(message, 200));
  }
}

/**
 * The running code's identity.
 *
 * Two things are wanted at once: which release this is, and whether it is the newest source on disk.
 * The first is the package version; the second is the newest modification time across `lib/`, which is
 * enough to answer "did my edit actually get loaded?" — the question that matters when an HMR reload
 * is in doubt.
 */
let generationMemo;
function describeGeneration() {
  // Computed once per loaded module: an edit to `lib/` reloads the plugin, which loads this file again
  // — so the answer cannot go stale inside one instance, and a directory walk on every `/doctor`
  // (synchronous, inside the SDK's per-chat queue) bought nothing.
  if (generationMemo) return generationMemo;
  generationMemo = computeGeneration();
  return generationMemo;
}

function computeGeneration() {
  try {
    const version = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version ?? 'unknown';
    const libDir = new URL('../channels/feishu', import.meta.url);
    let newest = 0;
    const walk = (dir, depth = 0) => {
      if (depth > 3) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name), depth + 1);
        else if (entry.name.endsWith('.js') || entry.name.endsWith('.ts')) {
          newest = Math.max(newest, statSync(join(dir, entry.name)).mtimeMs);
        }
      }
    };
    walk(fileURLToPath(libDir));
    const when = newest ? new Date(newest).toISOString().replace('T', ' ').slice(0, 19) : 'unknown';
    return { ok: true, detail: `v${version} · 源码最后修改 ${when}Z` };
  } catch (error) {
    return { ok: false, detail: `无法读取：${String(error?.message ?? error).slice(0, 80)}` };
  }
}

/**
 * The events that explain an interaction which left no other trace.
 *
 * Every one of these returns cleanly: a click that was refused, a frame dropped for a session the
 * channel could not place, a conversation moved off a retired session, a card adopted after a reload.
 * Nothing throws, so without this list the only symptom is a reader waiting.
 */
const INTERACTION_EVENTS = new Set<any>([
  'card.action',
  'hitl.action',
  'outbound.dropped',
  'session.retired',
  'card.adopted',
  'card.rollover',
  'card.skipped',
  'cot.completed',
]);

/**
 * The trail, as this run wrote it.
 *
 * The file's format — one JSON object per line, an unparseable line dropped rather than fatal — belongs
 * to `lib/diagnostics.js`, which is why the parse is imported rather than repeated. What is this file's
 * own business is the scope: **only this run.**
 */
function readTrail(trail) {
  if (!trail) return [];
  try {
    const parsed =
      typeof trail.snapshot === 'function'
        ? trail.snapshot()
        : trail.file
          ? parseTrailLines(readFileSync(trail.file, 'utf8'))
          : [];
    // **Only this run.** Without the boot marker the trail is a flat list, and an error from six hours
    // and two restarts ago reads exactly like one happening now — which is how a single transient
    // failure kept looking like a live bug.
    //
    // Scoped by **position**, not by timestamp. Filtering on `t >= bootAt` reports the previous run's
    // failure as current whenever the two land in the same millisecond — which a restart on a fast
    // machine produces readily, and which made this row flaky rather than wrong-looking.
    let start = 0;
    for (let index = parsed.length - 1; index >= 0; index -= 1) {
      if (parsed[index].event === 'boot') {
        start = index;
        break;
      }
    }
    return parsed.slice(start);
  } catch {
    return [];
  }
}

/**
 * A Feishu failure split into the sentence that explains it and the console link that fixes it.
 *
 * **The link is the actionable half and it sits at the very end of the message**, so any slice applied to
 * the whole text deletes exactly the part worth having — which is what {@link scopeGrantLink} exists for,
 * and what `/tag`'s `failureLines` already does for the chat. Splitting here means a row can shorten the
 * reason as much as it likes and still show an unshortened link.
 */
function reasonAndLink(text) {
  const whole = String(text ?? '');
  const link = scopeGrantLink(whole);
  return { reason: (link ? whole.slice(0, whole.indexOf(link)) : whole).trim(), link };
}

/**
 * A failure shortened for one row, **without shortening the link that fixes it**.
 *
 * Text with no link in it comes out exactly as `String(text).slice(0, limit)` did, byte for byte; the
 * difference only appears where a slice used to leave a dead URL behind — half an app id and no `?q=` is
 * not a link anybody can click.
 */
function shortFailure(text, limit) {
  const { reason, link } = reasonAndLink(text);
  if (!link) return String(text ?? '').slice(0, limit);
  const head = reason.length > limit ? `${reason.slice(0, limit)}…` : reason;
  return `${head}${head ? ' ' : ''}${link}`;
}

/**
 * What one trail entry says about itself, in one line.
 *
 * **One rule, because both payload rows need it.** `/doctor` prints two rows built from the trail —
 * 最近异常 and 最近交互 — and each used to project the entry onto a field list of its own. A writer that
 * picked different names then reached the screen as a bare event name: seven of the twenty-three failure
 * shapes did, and `card.rollover` did in the interaction row. A failure that is written down and then
 * dropped on the way to the screen is the shape this channel keeps fixing, so the projection is a
 * preference with this as its fallback rather than the whole rule.
 *
 * **The explanation is not always under `error`.** Every writer records the reason with whatever key fits
 * it — `answer.file-failed` records `why` (README says so), `card.skipped` records `reason`,
 * `model.tail-missing` the wait it gave up after, `queue.action-failed` the business `code`.
 *
 * The order is what survives the slices below: the explanation, then the facts, then the handles that
 * locate the entry in the file (`…Id` / `…Key`, the two suffixes this tree already gives its identifiers).
 * Without that order a long `conversationKey` would push the reason off the end of the line — the same
 * truncation, one layer down.
 *
 * Only scalars, and never the bookkeeping: `t`, `event` and `failure` are already on the line or are the
 * mark that got it here, and `error`/`actions` are the prose branch.
 */
const EXPLANATION_KEYS = new Set<any>(['error', 'why', 'reason', 'detail']);
const BOOKKEEPING_KEYS = new Set<any>(['t', 'event', 'failure', 'error', 'actions']);

function entryDetail(entry) {
  const prose = entry.error ?? entry.actions?.join('+');
  if (prose !== undefined) return String(prose);
  const rank = (key) => (EXPLANATION_KEYS.has(key) ? 0 : /(Id|Key)$/.test(key) ? 2 : 1);
  return Object.entries((entry) as Record<string, any>)
    .filter(
      ([key, value]: any) =>
        !BOOKKEEPING_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number'),
    )
    .sort(([a]: any, [b]: any) => rank(a) - rank(b))
    .map(([key, value]: any) => `${key}=${value}`)
    .join(' ');
}

/** The most recent failures from the trail. */
function readRecentFailures(trail) {
  // **Every entry here is already from this boot.** `readTrail` slices from the last `boot` marker, so a
  // second check for one always passed and the "how old is it then" branch beside it was unreachable —
  // and `relativeAge`, which only that branch used, went with it.
  //
  // **The mark first, the name second.** `recordFailure` stamps `failure: true`, which is the only
  // truthful signal (`push.threw`, `card.unreachable` and `model.tail-missing` are failures whose names
  // say nothing about it — they used to be dropped from this row entirely). The name is still read
  // because the trail file is **appended across restarts**: a session that ran an older version wrote
  // `card.open-failed` with no mark, and those lines must not disappear from the report after an update.
  const since = readTrail(trail);
  const failures = since.filter(
    (entry) =>
      entry.failure === true ||
      (typeof entry.event === 'string' && entry.event.includes('fail')),
  );
  const shown = failures.slice(-TRAIL_TAIL);
  const lines = shown.map((entry) => {
    const detail = entryDetail(entry);
    // **The link is the one part of a scope failure that cannot be shortened.** The split is
    // {@link reasonAndLink}'s, which the probe rows above use too — one rule for "show the reason, keep
    // the page that fixes it" on every row of this card.
    const { reason, link } = reasonAndLink(detail);
    const head = reason.slice(0, 100);
    const line = `· ${String(entry.t ?? '').slice(11, 19)} ${entry.event}${head ? ` ${head}` : ''}`;
    return link ? `${line}\n  ↳ ${link}` : line;
  });
  // **The row is a window, and a window that does not say it is one reads as the whole list.** A
  // deployment with a stuck path can write dozens of failures between two glances; showing five of them
  // silently is how "there were only five" becomes the conclusion — and the rest are exactly the ones
  // that explain where it started. The count and the file are both given, because the file is the next
  // step a reader can actually take.
  const hidden = failures.length - shown.length;
  if (hidden > 0) {
    lines.push(`（更早还有 ${hidden} 条，见 ${trail?.file ?? 'diagnostics.jsonl'}）`);
  }
  return lines;
}

/** The most recent interactions that changed nothing visible on their own; see {@link INTERACTION_EVENTS}. */
function readRecentInteractions(trail) {
  return readTrail(trail)
    .filter((entry) => INTERACTION_EVENTS.has(entry.event))
    .slice(-TRAIL_TAIL)
    .map((entry) => {
      // One line per event, carrying whichever fields identify it: **what** was clicked and how it
      // settled, or which session could not be placed and why.
      const picked = [
        entry.action,
        entry.kind,
        entry.op,
        entry.outcome ?? entry.reason,
        entry.why,
        Number.isFinite(entry.chars) ? `${entry.chars}字` : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      const extra = entry.sessionId ? ` ${String(entry.sessionId).slice(-8)}` : '';
      // **Being on the list is not enough; the line has to say something.** `card.rollover` records the
      // turn it carried as `turnsAhead`/`carriedChars`, none of which the projection above knows, so it
      // printed as a bare event name — one entry of this row's own list that the row could not show. The
      // entry belongs to the writer, so what it recorded is the fallback: see {@link entryDetail}. A line
      // that is already legible — through the projection, or through the session tail that follows every
      // line — is left exactly as it was.
      const detail = picked || extra ? picked : entryDetail(entry);
      return `· ${String(entry.t ?? '').slice(11, 19)} ${entry.event} ${String(detail).slice(0, 80)}${extra}`;
    });
}

