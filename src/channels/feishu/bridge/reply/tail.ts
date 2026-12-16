/**
 * The tail of a finished reply: **who wrote it, and what the session cost.**
 *
 * These figures were briefly moved into the process panel to make room for a verdict line. That was the
 * wrong trade: they are what a reader checks *after* finishing the answer, and the panel is collapsed by
 * default — moving them there is the same as removing them.
 *
 * Built once and used by **both** terminal paths. A tail only one of them rendered is the divergence
 * that once cost this card a control: the terminal patch never received `showFeedback`, so every
 * finished reply grew an action bar the configuration had switched off.
 *
 * @module src/channels/feishu/bridge/reply/tail
 */

import { escapeMarkdown, faint } from '../../cards/design/primitives.js';
import { ACTION_EXECUTE_PLAN, ACTION_SEND_FILE, withNonce } from '../../cards/design/actions.js';
import { modelTailElements } from '../../cards/stream/index.js';
import { replyStatsLine } from '../../cards/stream/stats.js';

/**
 * File extensions worth offering as a one-tap download chip at the bottom of a finished reply.
 *
 * Source files (`.js`, `.ts`, `.py`, etc.) and repository config/data files (`.json`, `.jsonl`,
 * `.yaml`, `.yml`) are deliberately excluded: a coding turn routinely touches `package.json` or config
 * files alongside code, and the reader wants the diff in the repository, not config download chips in
 * the chat. What belongs here are **deliverables** — reports, documents, spreadsheets, data exports,
 * archives and images that were not already inlined into the answer.
 */
const DELIVERABLE_EXT = /\.(?:md|markdown|html|htm|pdf|csv|tsv|xlsx|xls|docx|doc|pptx|ppt|txt|log|svg|png|jpe?g|gif|webp|zip|tar|gz|tgz|sql)$/i;

/** How many artifact chips a single reply card offers at most. */
const MAX_ARTIFACT_CHIPS = 3;

/**
 * Pick the deliverable files a turn wrote or modified.
 *
 * @param {{files?: Array<{path?: string, display?: string, deleted?: number, added?: number, binary?: boolean, removed?: boolean}>}} [changes]
 * @param {Iterable<string>} [alreadySent] Absolute or relative paths already sent as inline answer images.
 * @param {string} [cwd] Optional workspace root used to relativize absolute paths from tool observations.
 * @returns {string[]} Relative paths suitable for `/send`.
 */
export function deliverableFiles(changes, alreadySent, cwd) {
  const files = Array.isArray(changes?.files) ? changes.files : [];
  if (files.length === 0) return [];
  const sentBase = new Set<any>();
  if (alreadySent) {
    for (const item of alreadySent) {
      const text = String(item ?? '').trim();
      if (!text) continue;
      sentBase.add(text);
      const base = text.replace(/\\/g, '/').split('/').pop();
      if (base) sentBase.add(base);
    }
  }
  const normalizedCwd =
    typeof cwd === 'string' && cwd.trim()
      ? cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
      : '';
  const picked: any[] = [];
  const seen = new Set<any>();
  for (const file of files) {
    if (file?.removed) continue;
    if (Number(file?.deleted) > 0 && !Number(file?.added) && !file?.binary) continue;
    let raw = String(file?.path || file?.display || '').trim().replace(/\\/g, '/');
    if (!raw || raw.endsWith('…')) continue;
    if (normalizedCwd) {
      if (raw.startsWith(`${normalizedCwd}/`)) {
        raw = raw.slice(normalizedCwd.length + 1);
      } else if (
        process.platform === 'win32' &&
        raw.toLowerCase().startsWith(`${normalizedCwd.toLowerCase()}/`)
      ) {
        raw = raw.slice(normalizedCwd.length + 1);
      }
    }
    if (!raw || raw.startsWith('..') || raw.includes('/../') || raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) {
      continue;
    }
    if (!DELIVERABLE_EXT.test(raw)) continue;
    const base = raw.split('/').pop() ?? raw;
    if (sentBase.has(raw) || sentBase.has(base) || seen.has(raw)) continue;
    seen.add(raw);
    picked.push(raw);
    if (picked.length >= MAX_ARTIFACT_CHIPS) break;
  }
  return picked;
}

/**
 * A compact row of native buttons that send each deliverable file into the chat on tap,
 * plus an optional "开始执行计划" button when the turn produced a Plan mode `.plan.md` artifact.
 *
 * @param {string[]} paths
 * @param {{conversationKey?: string, sessionId?: string}} [scope]
 * @param {string} [clientType]
 * @param {{name?: string, fileName?: string, filePath?: string}} [planArtifact]
 */
function artifactChipElements(paths, scope, clientType, planArtifact) {
  if (!scope?.conversationKey) return [];
  const hasPlan = Boolean(planArtifact?.filePath || planArtifact?.name);
  const effectivePaths: any[] = [...(Array.isArray(paths) ? paths : [])];
  if (Array.isArray(planArtifact?.extraFiles)) {
    for (const extra of [...planArtifact.extraFiles].reverse()) {
      if (typeof extra === 'string' && extra && !effectivePaths.includes(extra)) {
        effectivePaths.unshift(extra);
      }
    }
  }
  if (planArtifact?.filePath && !effectivePaths.includes(planArtifact.filePath)) {
    effectivePaths.unshift(planArtifact.filePath);
  }
  if (!hasPlan && effectivePaths.length === 0) return [];
  const maxChips = clientType === 'mobile' ? 2 : MAX_ARTIFACT_CHIPS;
  const maxLabelChars = clientType === 'mobile' ? 14 : 24;
  const columns: any[] = [];
  if (hasPlan) {
    const btnLabel = String(planArtifact?.actionLabel || '开始执行计划').trim() || '开始执行计划';
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [
        {
          tag: 'button',
          element_id: 'execute_plan_btn',
          type: 'primary_filled',
          size: 'small',
          width: 'default',
          icon: { tag: 'standard_icon', token: 'play_filled' },
          text: { tag: 'plain_text', content: btnLabel },
          behaviors: [
            {
              type: 'callback',
              value: withNonce({
                action: ACTION_EXECUTE_PLAN,
                ck: scope.conversationKey,
                ...(scope.sessionId ? { sid: scope.sessionId } : {}),
                ...(typeof planArtifact?.actionPrompt === 'string' && planArtifact.actionPrompt.trim()
                  ? { sp: planArtifact.actionPrompt.trim().slice(0, 180) }
                  : {}),
              }),
            },
          ],
        },
      ],
    });
  }
  for (const [index, target] of effectivePaths.slice(0, maxChips).entries()) {
    const base = target.replace(/\\/g, '/').split('/').pop() || target;
    const label =
      [...base].length > maxLabelChars
        ? `${[...base].slice(0, maxLabelChars - 1).join('')}…`
        : base;
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [
        {
          tag: 'button',
          element_id: `send_file_${index}`,
          type: 'default',
          size: 'small',
          width: 'default',
          icon: { tag: 'standard_icon', token: 'folder_outlined', color: 'grey' },
          text: { tag: 'plain_text', content: `发送 ${label}` },
          behaviors: [
            {
              type: 'callback',
              value: withNonce({
                action: ACTION_SEND_FILE,
                ck: scope.conversationKey,
                p: target.slice(0, 240),
              }),
            },
          ],
        },
      ],
    });
  }
  return [
    {
      tag: 'column_set',
      element_id: 'reply_artifacts',
      flex_mode: 'none',
      horizontal_spacing: '6px',
      horizontal_align: 'left',
      margin: '4px 0px 0px 0px',
      columns,
    },
  ];
}

/**
 * The configured footer line, as the last element of a finished reply.
 *
 * Faint and `notation`-sized on purpose: it is a signature, not part of the answer, and a reader who
 * set one did not ask for it to compete with what the agent said.
 *
 * @param {string} text
 */
function footerElement(text) {
  return {
    tag: 'markdown',
    element_id: 'reply_footer',
    content: faint(escapeMarkdown(text)),
    text_size: 'notation',
  };
}

/**
 * The tail elements for a finished card.
 *
 * @param {{model?: object, stats?: object, footer?: string, files?: string[], planArtifact?: {name?: string, fileName?: string, filePath?: string}, scope?: {conversationKey?: string, sessionId?: string}, clientType?: string}} [input]
 * @returns {object[]} Empty when there is neither a model nor a footer to show.
 */
export function tailElements({ model, stats, footer, files, planArtifact, scope, clientType }: any = {}) {
  return [
    ...artifactChipElements(files ?? [], scope, clientType, planArtifact),
    ...modelTailElements({
      model: model?.model,
      provider: model?.provider,
      reasoningEffort: model?.reasoningEffort,
      vendorIconKey: model?.vendorIconKey,
      clientType,
      meta: replyStatsLine(stats, { clientType }),
    }),
    // **The line the settings page promises.** `replyFooter` was validated, stored, shown in the summary
    // contract and read by nothing — a footer someone configured never appeared anywhere. Empty (the
    // default) adds no element at all, which is why the field could stay inert for so long without
    // anyone noticing.
    ...(footer ? [footerElement(footer)] : []),
  ];
}
