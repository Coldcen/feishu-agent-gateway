/**
 * Human-in-the-loop cards: approvals and structured questions.
 *
 * Ported from `agent-runtime-be`'s `feishu/cards/hitl/{approval,question}.ts`, with the runtime's
 * theme primitives so these cards are visually identical to the slash-command cards rather than a
 * separate family.
 *
 * **Each body has two hosts.** `<kind>PromptElements` is the body without a card around it: the reply
 * card inserts it inline through {@link hitlInline} (one patchable `column_set` above the status bar,
 * plus any `column`-unsafe element — a question's `form` — as its sibling), and `approvalCard` /
 * `questionCard` wrap the *same* elements in a card of their own for the fallback path — no live reply
 * card, or one that will not take the write. One body, so the two hosts can never describe the same
 * request differently.
 *
 * Four decisions carried over, each of which was a bug in the source:
 *
 *  - **Question form fields are keyed by POSITION, not by id.** The source sanitized ids by
 *    replacing every non-`[A-Za-z0-9_]` character and truncating to 18 chars with no collision
 *    check, so every CJK option label collapsed to the same field name and answers were attributed
 *    to the wrong option. An index cannot collide, and both sides keep the arrays ordered.
 *  - **Answers carry option LABELS**, because that is the vocabulary the Harness answerer expects;
 *    the source used its own internal option ids.
 *  - **The approval card shows no argument preview.** The Harness approval request deliberately
 *    carries no tool arguments, so the card describes what is about to happen in exactly the terms
 *    it was given and never pretends to have more.
 *  - **A batch note attaches to a free-text answer**, never displacing a chosen option on the first
 *    question (the Harness answer type has no batch-level slot for it).
 *
 * @module src/channels/feishu/cards/hitl
 */

import { ACTION_APPROVE, ACTION_APPROVE_SESSION, ACTION_QUESTION_SUBMIT, ACTION_REJECT, withNonce } from './design/actions.js';
import {
  chipRow,
  escapeMarkdown,
  faint,
  ink,
  md,
  muted,
  plain,
  stripMarkdownDecorations,
  themeButton,
  tone,
  truncatePlainText,
} from './design/primitives.js';
import { lightCard } from './design/shell.js';

/**
 * The one separator between facts on a line, everywhere in this module.
 *
 * It used to be `'  ·  '` in the approval card's facts row and `' · '` in the line right below it —
 * two spacings for the same job on the same card, which reads as a typo rather than a distinction.
 */
const SEPARATOR = ' · ';
/** Options shown flat (checkers / description list) rather than folded into a dropdown. */
const VISIBLE_OPTIONS_MAX = 6;

/** 「5 分钟」 / 「90 秒」 for a wait budget, or nothing when none is known. */
function waitWindow(timeoutMs) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 120_000) return `${Math.round(ms / 1000)} 秒`;
  return `${Math.round(ms / 60_000)} 分钟`;
}

// ── where a prompt lives ───────────────────────────────────────────────────────────

/**
 * The element id of the inline prompt **inside the streaming reply card**.
 *
 * One prompt at a time, one id for its whole life: a question and an approval both use this slot, and
 * a later round patches the same element rather than adding a second one. That is the source's rule
 * (`docs/upstream-cardkit-spec.md`, §3.1: `question_form` / `approval_prompt` are "reused across
 * rounds"), and it is also what keeps a turn from wearing one dead card per question it asked.
 *
 * The children are what changes, and they change with the container's own `columns` — the same
 * whole-column rewrite the source performs on `progress`, which is the documented way to replace a
 * `column_set`'s insides in one `patchElement` call.
 */
const HITL_ELEMENT_ID = 'hitl_prompt';

/** The elements that make up the inline prompt's body, in the wrapping column. */
const promptColumn = (inner) => ({
  tag: 'column',
  width: 'weighted',
  weight: 1,
  vertical_spacing: '4px',
  elements: inner,
});

/**
 * The inline prompt as it is inserted into a live card, plus the patch that replaces its content
 * later.
 *
 * Returned as a pair because the two halves must agree: the element the reply card inserts, and the
 * partial element it sends on settle. A settle that rebuilt the frame from a different shape than the
 * one that was inserted is how a prompt ends up with two different bodies on two different clients.
 *
 * **A `form` is never put inside the column.** Feishu refuses the entire write when one is
 * (`300315: type of element is not supported tag: form, path: ROOT -> columns -> [0](tag: column) ->
 * elements -> [2]`), which is every question card this channel renders — a question's third element
 * is its form. The source keeps the two **siblings** at the card body's top level
 * (`questionInlineElements` = `[questionPromptElement, questionFormElement]`, inserted
 * `insert_before progress`), so the form travels beside the frame instead of inside it. Only a
 * `column`-safe element may be wrapped; a form is handed back as an extra for the caller to insert
 * next to the frame and to delete by id when the round settles.
 *
 * @param {object[]} inner The prompt elements, or the hint's.
 * @returns {{element: object, patch: object, extras: object[]}} `extras` sits at the body's top level,
 *   is not covered by `patch`, and has to be removed by id on settle.
 */
export function hitlInline(inner) {
  const extras: any[] = [];
  const wrapped: any[] = [];
  for (const element of Array.isArray(inner) ? inner : []) {
    if (element?.tag === 'form') extras.push(element);
    else wrapped.push(element);
  }
  return {
    element: {
      tag: 'column_set',
      element_id: HITL_ELEMENT_ID,
      flex_mode: 'none',
      margin: '10px 0px 0px 0px',
      columns: [promptColumn(wrapped)],
    },
    // Shallow merge on the API's side, so only what changes is sent: the id, the tag and the margin
    // stay as they were inserted.
    patch: { columns: [promptColumn(wrapped)] },
    extras,
  };
}

/**
 * One line of text where the prompt used to be — what the reader is left with.
 *
 * The round itself is also recorded in the process panel's 人机协作 section; this is the trace that
 * stays in the reading position, so "did it ask me something?" is answerable without opening the
 * panel. Deliberately a line and not a card: the answer above it is what the reader came for.
 *
 * @param {{color: string, head: string, tail?: string}} hint
 */
function hintLine({ color, head, tail }: any) {
  return md(`${tone(color, `● ${head}`)}${tail ? `  ${muted(tail)}` : ''}`, { size: 'notation' });
}

/** What an approval leaves behind, per outcome. */
const APPROVAL_HINTS = {
  approved: { color: 'sc_green', head: '已通过审批', tail: '正在继续执行' },
  rejected: { color: 'sc_red', head: '已拒绝审批', tail: '正在按你的决定继续' },
  // Not 「已交回 Web 端继续」: an approval this channel has claimed is settled **here**, fail-closed.
  // The old wording promised a hand-back that only happened if someone was watching the desktop
  // window, and the promise outlived the truth by the length of a stalled turn.
  expired: { color: 'sc_purple', head: '审批超时未处理', tail: '已按未批准处理，本轮继续' },
  cancelled: { color: 'sc_muted', head: '审批已取消' },
};

/** What a question leaves behind, per outcome. */
const QUESTION_HINTS = {
  expired: { color: 'sc_purple', head: '问题超时未回答', tail: '已交回 Web 端继续' },
  cancelled: { color: 'sc_muted', head: '提问已取消' },
};

/**
 * The trace a reloaded instance leaves on a prompt the previous instance was still waiting on.
 *
 * Unloading settles every pending wait it had claimed — fail-closed, because the request is already
 * inside the waterfall and no later instance can answer it — so the controls left on the card can no
 * longer answer anything. This line replaces them instead of leaving a dead form.
 */
export function hitlHandedBackElements() {
  return [hintLine({ color: 'sc_purple', head: '插件已重载，这一步已按未批准处理' })];
}

/** What the slot says when its form could not be drawn and the request went out as a card of its own. */
export function hitlElsewhereElements() {
  return [hintLine({ color: 'sc_blue', head: '这个问题已在下方单独发出', tail: '请在那张卡片上回答' })];
}

/**
 * The trace the slot keeps when the conversation itself is retired underneath it.
 *
 * `/new` (and archiving the bound session) closes the card and releases the turn the prompt belonged
 * to, so a prompt left in the slot would be a control that answers nothing: the click would report
 * 「已处理或已过期」 on a card the reader is still looking at, which is what "a finished reply never
 * carries a live button" exists to prevent.
 */
export function hitlRetiredElements() {
  return [hintLine({ color: 'sc_muted', head: '会话已归档，这一步已取消' })];
}

/** The approval prompt's one-line trace after the wait ended. */
export function approvalHintElements(outcome) {
  return [hintLine(APPROVAL_HINTS[outcome] ?? APPROVAL_HINTS.expired)];
}

/** The question prompt's one-line trace after the wait ended, with the answer when there is one. */
export function questionHintElements(outcome, summary?) {
  if (outcome === 'answered') {
    return [hintLine({ color: 'sc_green', head: '已回答', tail: plain(summary || '已提交', 120) })];
  }
  return [hintLine(QUESTION_HINTS[outcome] ?? QUESTION_HINTS.expired)];
}

// ── approval ───────────────────────────────────────────────────────────────────────

/**
 * A status banner: a tinted strip with a coloured marker line, used by every HITL state.
 *
 * The marker line is rendered **from `line`**, always first, and `extra` appends to it. Two callers
 * used to pass the same sentence twice — once as `line` and once as their first element — because
 * `elements` replaced the line wholesale; any later edit to one copy would have left the card saying
 * two different things in the same strip.
 *
 * @param {string} color
 * @param {string} line Markdown for the banner's own first line.
 * @param {{extra?: object[], fill?: string, margin?: string, size?: string, elementId?: string}} [options]
 */
function statusBanner(color, line, options: any = {}) {
  const elements = [line ? md(line, { size: options.size ?? 'normal' }) : undefined, ...(options.extra ?? [])]
    .filter(Boolean);
  return {
    tag: 'column_set',
    ...(options.elementId ? { element_id: options.elementId } : {}),
    flex_mode: 'none',
    background_style: options.fill ?? color,
    margin: options.margin ?? '8px 0px 0px 0px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '8px 12px 8px 12px',
        vertical_spacing: '4px',
        elements,
      },
    ],
  };
}

/**
 * A capsule followed by inline text, as the first line of a small card.
 *
 * Local to the HITL cards because they use the older `column_set` banner shape rather than the
 * theme shell; the visual result is the same.
 */
function hitlPillLine(pillText, color, elements) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    vertical_align: 'center',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [
          {
            tag: 'interactive_container',
            width: 'auto',
            height: 'auto',
            corner_radius: '999px',
            has_border: false,
            background_style: color,
            padding: '2px 8px 2px 8px',
            horizontal_align: 'center',
            behaviors: [],
            elements: [md(`**${tone(color, pillText)}**`, { size: 'notation', align: 'center' })],
          },
        ],
      },
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements },
    ],
  };
}

/**
 * Build the approval card.
 *
 * This is the card that matters most in a coding agent, and the one a chat-shaped design gets most
 * wrong. Approving a tool is the moment something irreversible can happen, and the reader is on a
 * phone, away from the terminal, holding a card that used to say 「即将执行 bash」.
 *
 * So the card answers four questions, in the order they are asked:
 *
 *  1. **What exactly will run** — the command, the path, the URL. Taken from the `tool/call` event by
 *     `callId`, because the approval event deliberately carries no arguments.
 *  2. **Where** — the workspace, because the same command means different things in two repos.
 *  3. **Why** — the Host's own reason for asking.
 *  4. **What rejecting does** — stated on the card rather than hidden in a hover tip, since that is
 *     the choice a hesitant reader is actually weighing.
 *
 * A risk note appears when the command matches a shape that has really bitten people — recursive
 * deletion, force-push, piping a download into a shell. It is a prompt to read carefully, never a
 * verdict: this channel cannot tell routine cleanup from a disaster, and a badge that cries wolf is
 * one the reader learns to ignore.
 *
 * @param {object} input
 * @param {{ toolName: string, reason?: string, displayReason?: Record<string,string> }} input.request
 * @param {string} input.token Opaque id used to match the click back to the waiting request.
 * @param {string} [input.agentLabel] Where the request came from, for the card subtitle.
 * @param {string} [input.sessionId] Session id shown so a multi-chat user can tell them apart.
 * @param {{tool: string, value?: string, valueKey?: string, risks: string[], extra: string[]}} [input.call]
 *   The described tool call, when the arguments could be correlated.
 * @param {string} [input.workspace] The repository the session works in.
 */
export function approvalCard(input) {
  const { request } = input;
  return lightCard(approvalPromptElements(input), {
    summary: `需要你的审批 · ${request.toolName || '工具调用'}`,
    spacing: '0px',
  });
}

/**
 * The approval prompt's elements, without a card around them.
 *
 * Split out because the prompt has **two hosts**: a card of its own when the conversation has no live
 * reply card (the writer is on the Web UI, or the card could not be written), and the reply card
 * itself otherwise. One body, so the two can never describe the same request differently.
 *
 * @param {object} input Same as {@link approvalCard}.
 * @returns {object[]}
 */
export function approvalPromptElements({ request, token, agentLabel, sessionId, call, workspace, timeoutMs }: any) {
  const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason ?? '';
  const label = request.toolName || '工具调用';
  const risks = call?.risks ?? [];
  const deadline = waitWindow(timeoutMs);

  // The thing being decided, in the most literal form available: a shell command reads as a command,
  // a path as a path.
  const formatInlineCode = (val: unknown, maxChars = 240) => {
    const clean = truncatePlainText(String(val ?? ''), maxChars);
    return clean.includes('`') ? `\`\` ${clean.replace(/``/g, "'")} \`\`` : `\`${clean}\``;
  };
  const subject = call?.value
    ? call.valueKey === 'command'
      ? formatInlineCode(call.value, 320)
      : escapeMarkdown(call.value)
    : undefined;

  const facts = [
    workspace ? `工作区 ${workspace}` : '',
    `工具 ${label}`,
    ...(call?.extra?.length ? [call.extra.map(escapeMarkdown).join('  ')] : []),
  ].filter(Boolean);

  return [
    hitlPillLine('审批', risks.length ? 'sc_red' : 'sc_yellow', [
      md(muted(risks.length ? '这一步需要你确认，建议先看清楚' : '有操作需要你确认后才会执行'), {
        size: 'notation',
      }),
    ]),
    statusBanner(risks.length ? 'sc_red' : 'sc_yellow', `**${ink('需要你的审批')}**  ${tone('sc_yellow', '● 待确认')}`, {
      extra: [
        ...(subject
          ? [
              md('**将要执行**', { size: 'notation', margin: '6px 0px 0px 0px' }),
              md(subject, { size: 'normal' }),
            ]
          : [md(`即将执行 ${formatInlineCode(label, 80)}`, { size: 'notation' })]),
        ...(risks.length
          ? [
              md(risks.map((note) => tone('sc_red', escapeMarkdown(note))).join('\n'), {
                size: 'notation',
                icon: { tag: 'standard_icon', token: 'warning_filled', color: 'red' },
              }),
            ]
          : []),
        md(faint(facts.join(SEPARATOR)), { size: 'notation', margin: '4px 0px 0px 0px' }),
        ...(reason ? [md(muted(plain(reason, 200)), { size: 'notation' })] : []),
        // The deadline, on the card: a reader who sees this an hour later should know the turn did
        // not wait for them, and one who sees it now knows how long they have.
        ...(deadline ? [md(faint(`${deadline}内未处理将按未批准处理，本轮继续`), { size: 'notation' })] : []),
        ...(agentLabel || sessionId
          ? [
              md(
                faint(
                  [agentLabel ? `来源：${escapeMarkdown(agentLabel)}` : '', sessionId ? `会话：${plain(sessionId, 40)}` : '']
                    .filter(Boolean)
                    .join(SEPARATOR),
                ),
                { size: 'notation' },
              ),
            ]
          : []),
      ],
    }),
    chipRow(
      [
        themeButton('通过并继续', [{ type: 'callback', value: withNonce({ action: ACTION_APPROVE, t: token }) }], {
          variant: 'primary',
          hoverTip: '按原参数执行，随后继续',
        }),
        // **Not offered on a flagged command.** The risk note exists to make the reader look; a button
        // that stops them being asked again is the wrong thing to put next to it.
        ...(risks.length
          ? []
          : [
              themeButton(
                '本会话都通过',
                [{ type: 'callback', value: withNonce({ action: ACTION_APPROVE_SESSION, t: token }) }],
                {
                  variant: 'secondary',
                  hoverTip: '这次通过，之后本会话所有常规操作不再询问；带风险提示的命令仍会单独询问',
                },
              ),
            ]),
        themeButton('拒绝', [{ type: 'callback', value: withNonce({ action: ACTION_REJECT, t: token }) }], {
          variant: 'secondary',
          hoverTip: '不执行该操作，由你的决定替代工具结果继续',
        }),
      ],
      '6px 0px 0px 0px',
      'flow',
    ),
    // Stated on a flagged command, where a reader is actually weighing it; on a routine one the hover
    // tip on 「拒绝」 says the same and the line was a sentence read on every card.
    ...(risks.length
      ? [
          md(faint('拒绝后：这条命令不会执行，agent 会收到拒绝结果并据此继续。'), {
            size: 'notation',
            margin: '2px 0px 0px 0px',
          }),
        ]
      : []),
  ];
}

/** The approval card after a decision, with the action row removed. */
export function approvalSettledCard(decision) {
  const approved = decision === 'approve';
  return lightCard(
    [
      hitlPillLine('审批', approved ? 'sc_green' : 'sc_red', [md(muted('审批已处理'), { size: 'notation' })]),
      statusBanner(
        approved ? 'sc_green' : 'sc_red',
        approved
          ? `${tone('sc_green', '● 已通过审批')}  ${muted('正在继续执行')}`
          : `${tone('sc_red', '● 已拒绝审批')}  ${muted('正在根据你的决定继续')}`,
        { fill: 'sc_panel', margin: '4px 0px 0px 0px' },
      ),
    ],
    { summary: approved ? '已通过审批' : '已拒绝审批', spacing: '0px' },
  );
}

/** The approval card after the wait expired with no click. */
export function approvalExpiredCard(text = '审批超时未处理：这一步已按未批准处理，本轮继续。') {
  return lightCard(
    [
      hitlPillLine('审批', 'sc_purple', [md(muted('审批未处理'), { size: 'notation' })]),
      statusBanner('sc_panel', faint(`● ${plain(text, 120)}`), { fill: 'sc_panel', margin: '4px 0px 0px 0px' }),
    ],
    { summary: '审批已过期', spacing: '0px' },
  );
}

// ── question ───────────────────────────────────────────────────────────────────────

/** Optional free-note field, appended to every question form. */
const NOTE_FIELD = 'note';

/**
 * Form field name for a question's control.
 *
 * Keyed by position — see the module doc for why an id-derived name is unsafe.
 */
const fieldForQuestion = (questionIndex) => `q_${questionIndex}`;
const fieldForOption = (questionIndex, optionIndex) => `q_${questionIndex}_${optionIndex}`;


/** Feishu form layout shared by every question form. */
const FORM_LAYOUT = {
  direction: 'vertical',
  vertical_spacing: '12px',
  padding: '4px 0px',
  margin: '8px 0px 0px 0px',
};

/** Classify a Harness question into the form control that can express it. */
function questionControl(question) {
  return question.options?.length ? 'choice' : 'text';
}

/** Title + optional detail as form-surface elements (not markdown-surface). */
function questionStemElements(question, index, total) {
  const title = stripMarkdownDecorations(question.question ?? '');
  const header = question.header ? `${stripMarkdownDecorations(question.header)} · ` : '';
  const elements: any[] = [
    md(`**${tone('sc_blue', `${index + 1}/${total}`)}**  ${escapeMarkdown(header)}${escapeMarkdown(title)}`),
  ];
  if (question.detail) {
    for (const line of stripMarkdownDecorations(question.detail)
      .split('\n')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, 8)) {
      elements.push(md(faint(escapeMarkdown(line)), { size: 'notation', margin: '2px 0px 0px 0px' }));
    }
  }
  if (question.multiSelect) {
    elements.push(md(muted('可多选'), { size: 'notation', margin: '2px 0px 0px 0px' }));
  }
  const authUrl =
    typeof question.authUrl === 'string' && /^https?:\/\//i.test(question.authUrl.trim())
      ? question.authUrl.trim()
      : undefined;
  if (authUrl) {
    elements.push(
      chipRow(
        [
          themeButton('打开授权页面', [{ type: 'open_url', default_url: authUrl }], {
            variant: 'primary',
            hoverTip: '在浏览器中打开外部授权认证页面',
          }),
        ],
        '4px 0px 0px 0px',
        'flow',
      ),
    );
  }
  return elements;
}

/**
 * One question's form controls.
 *
 * Option labels travel in the submit value (as an ordered array) and are also the values the
 * select and checker controls report, so the decoder never needs a second lookup table.
 */
function questionControlElements(question, questionIndex) {
  const options = question.options ?? [];
  const elements: any[] = [];

  if (options.length > 0 && question.multiSelect) {
    // A flat checker list keeps every option (and its description) visible; past the limit it
    // would dominate the card.
    if (options.length <= VISIBLE_OPTIONS_MAX) {
      options.forEach((option, optionIndex) => {
        elements.push({
          tag: 'checker',
          name: fieldForOption(questionIndex, optionIndex),
          checked: false,
          overall_checkable: true,
          text: option.description
            ? {
                tag: 'lark_md',
                content: `**${escapeMarkdown(option.label)}**\n<font color='sc_muted'>${escapeMarkdown(option.description)}</font>`,
              }
            : { tag: 'plain_text', content: option.label },
          checked_style: { show_strikethrough: false, opacity: 1 },
          padding: '4px 0px',
        });
      });
    } else {
      elements.push({
        tag: 'multi_select_static',
        name: fieldForQuestion(questionIndex),
        type: 'default',
        width: 'fill',
        placeholder: { tag: 'plain_text', content: '请选择一项或多项' },
        required: false,
        selected_values: [],
        options: options.map((option) => ({
          text: { tag: 'plain_text', content: option.label },
          value: option.label,
        })),
      });
    }
  } else if (options.length > 0) {
    elements.push({
      tag: 'select_static',
      name: fieldForQuestion(questionIndex),
      type: 'default',
      width: 'fill',
      placeholder: { tag: 'plain_text', content: '请选择一项' },
      required: false,
      ...(typeof question.initialOption === 'string' && question.initialOption
        ? { initial_option: question.initialOption }
        : {}),
      options: options.map((option) => ({
        text: { tag: 'plain_text', content: option.label },
        value: option.label,
      })),
    });
    // A dropdown has no room for descriptions, and they are the part that tells two options apart —
    // listed under it, the same way the checker list shows them, up to the same visible limit.
    const described = options.filter((option) => option.description);
    if (described.length > 0 && options.length <= VISIBLE_OPTIONS_MAX) {
      elements.push(
        md(
          described
            .map((option) => `${ink(escapeMarkdown(option.label))}${faint(` — ${escapeMarkdown(option.description)}`)}`)
            .join('\n'),
          { size: 'notation', margin: '2px 0px 0px 0px' },
        ),
      );
    }
  } else {
    elements.push({
      tag: 'input',
      name: fieldForQuestion(questionIndex),
      placeholder: { tag: 'plain_text', content: '请输入' },
      required: true,
      width: 'fill',
      max_length: 600,
      input_type: 'multiline_text',
      rows: 3,
      auto_resize: true,
      max_rows: 6,
    });
  }

  return elements;
}

/** The submit button's value: everything the decoder needs, so clicking stays stateless. */
function questionSubmitValue(request, token) {
  return withNonce({
    action: ACTION_QUESTION_SUBMIT,
    t: token,
    req: request.requestId ?? '',
    qs: (request.questions ?? []).map((question) => ({
      i: question.id,
      k: questionControl(question),
      o: (question.options ?? []).map((option) => option.label),
      m: question.multiSelect === true,
      ...(typeof question.initialOption === 'string' && question.initialOption
        ? { d: question.initialOption }
        : {}),
    })),
  });
}

/**
 * Build the question card.
 *
 * @param {object} input
 * @param {{ questions: Array<object>, requestId?: string }} input.request
 * @param {string} input.token
 * @param {string} [input.agentLabel]
 */
export function questionCard(input) {
  return lightCard(questionPromptElements(input), { summary: '需要你补充信息', spacing: '0px' });
}

/**
 * The question prompt's elements, without a card around them.
 *
 * The two hosts are the same as the approval prompt's, and so is the reason: one body, whichever
 * surface ends up carrying it.
 *
 * @param {object} input Same as {@link questionCard}.
 * @returns {object[]}
 */
export function questionPromptElements({ request, token }: any) {
  const questions = request.questions ?? [];
  const title = plain(questions.length > 1 ? `请补充以下 ${questions.length} 项信息` : '请补充以下信息', 60);

  // **One line, and only the line that is information.** The banner used to carry 「来源：飞书 05e7ef」
  // and 「5 分钟内未回答将交回其它应答方」 underneath it: the source says nothing a reader in the chat
  // does not already know, and the deadline is gone (see `HitlBridge#wait` — a question no longer
  // expires), so advertising one would be a lie. What is left is the ask and its state, which is the
  // whole of what the banner is for.
  return [
    hitlPillLine('提问', 'sc_blue', [md(muted('回答后会从当前进度继续'), { size: 'notation' })]),
    statusBanner('sc_blue', `**${ink(title)}**  ${tone('sc_blue', '● 待回答')}`),
    {
      tag: 'form',
      element_id: 'question_form_body',
      name: 'question_form_body',
      ...FORM_LAYOUT,
      elements: [
        ...questions.flatMap((question, index) => [
          ...questionStemElements(question, index, questions.length),
          ...questionControlElements(question, index),
        ]),
        md(faint('补充说明（选填）'), { size: 'notation', margin: '8px 0px 0px 0px' }),
        {
          tag: 'input',
          name: NOTE_FIELD,
          placeholder: { tag: 'plain_text', content: '如有其他想说明的，填在这里…' },
          required: false,
          width: 'fill',
          max_length: 600,
          input_type: 'multiline_text',
          rows: 2,
          auto_resize: true,
          max_rows: 5,
        },
        {
          tag: 'button',
          element_id: 'question_submit',
          name: 'question_submit',
          text: { tag: 'plain_text', content: '提交并继续' },
          type: 'primary_filled',
          width: 'default',
          size: 'small',
          margin: '8px 0px 0px 0px',
          form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: questionSubmitValue(request, token) }],
        },
      ],
    },
  ];
}

/** Read one selected scalar out of a form value, tolerating Feishu's several shapes. */
function selectedValue(raw) {
  if (typeof raw === 'string') return raw || undefined;
  if (raw && typeof raw === 'object' && typeof raw.value === 'string') return raw.value || undefined;
  return undefined;
}

function selectedValues(raw) {
  if (Array.isArray(raw)) return raw.filter((item) => typeof item === 'string' && item);
  if (raw && typeof raw === 'object' && Array.isArray(raw.value)) {
    return raw.value.filter((item) => typeof item === 'string' && item);
  }
  const single = selectedValue(raw);
  return single ? [single] : [];
}

/**
 * Decode a form submission into the Harness answer vocabulary.
 *
 * `selected` carries option labels. A free-text answer — either the question's own input, or a
 * typed "other" — becomes `custom`, which is how the Harness expresses "the user typed their own
 * answer rather than picking one". When a single-select question somehow has both a pick and typed
 * text, both are kept rather than silently dropping the pick.
 *
 * @param {{ qs?: unknown, [key: string]: unknown }} value The submit button's callback value.
 * @param {Record<string, unknown>} formValue `CardActionEvent.action.formValue`.
 * @returns {{ answers: Array<{ id: string, selected: string[], custom?: string }> } | null}
 */
export function decodeQuestionFormValue(value, formValue) {
  const specs = Array.isArray(value?.qs) ? value.qs : [];
  if (specs.length === 0 || !formValue || typeof formValue !== 'object') return null;

  const answers: any[] = [];
  specs.forEach((spec, index) => {
    if (!spec || typeof spec !== 'object' || typeof spec.i !== 'string') return;
    const questionId = spec.i;

    if (spec.k !== 'choice') {
      const raw = formValue[fieldForQuestion(index)];
      const typed = typeof raw === 'string' ? raw.trim() : '';
      answers.push({ id: questionId, selected: [], ...(typed ? { custom: typed } : {}) });
      return;
    }

    const picked: any[] = [];
    for (const label of selectedValues(formValue[fieldForQuestion(index)])) {
      if (label) picked.push(label);
    }
    for (const [optionIndex, label] of (Array.isArray(spec.o) ? spec.o : []).entries()) {
      if (formValue[fieldForOption(index, optionIndex)] === true) picked.push(label);
    }
    if (picked.length === 0 && typeof spec.d === 'string' && spec.d) {
      picked.push(spec.d);
    }

    // **No free-text branch here.** One used to read an `other_N` input that no card renders, so the
    // "escape hatch" it documented was unreachable code. A question that wants free text declares it in
    // its own options, and anything the model still needs can be asked for again.
    answers.push({ id: questionId, selected: [...new Set<any>(picked)] });
  });

  if (answers.length === 0) return null;
  const note = typeof formValue[NOTE_FIELD] === 'string' ? String(formValue[NOTE_FIELD]).trim() : '';
  if (note) {
    // The form's free note belongs to the batch, not to one question, and the Harness answer
    // vocabulary has no batch-level slot for it. Attach it to a free-text answer when there is
    // one — that is where a reader looks for prose — and only otherwise to the first answer, so a
    // note can never displace a chosen option on the first question.
    const target = answers.find((answer) => answer.selected.length === 0) ?? answers[0];
    target.custom = target.custom ? `${target.custom}\n${note}` : note;
  }
  return { answers };
}

/** The question card after a submission, with the form removed. */
export function questionAnsweredCard(summary) {
  return lightCard(
    [
      hitlPillLine('提问', 'sc_green', [md(muted('回答已提交'), { size: 'notation' })]),
      statusBanner(
        'sc_panel',
        `${tone('sc_green', '● 已收到你的回答')}  ${muted(plain(summary || '已提交', 120))}`,
        { fill: 'sc_panel', margin: '4px 0px 0px 0px' },
      ),
    ],
    { summary: '已收到回答', spacing: '0px' },
  );
}

/** The question card after the wait expired with no submission. */
export function questionExpiredCard(text = '问题已过期，请重新发送消息。') {
  return lightCard(
    [
      hitlPillLine('提问', 'sc_purple', [md(muted('问题未回答'), { size: 'notation' })]),
      statusBanner('sc_panel', faint(`● ${plain(text, 120)}`), { fill: 'sc_panel', margin: '4px 0px 0px 0px' }),
    ],
    { summary: '问题已过期', spacing: '0px' },
  );
}
