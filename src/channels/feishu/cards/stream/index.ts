/**
 * The streaming reply card: one card, built so that every part of it can be updated on its own.
 *
 * ## Why the card is shaped the way it is
 *
 * This is the difference between a card that shows an answer and the runtime's card. Feishu's
 * element-level API (`cardkit.v1.cardElement.content`) replaces **one element's** content and
 * animates the difference — that is what produces the typewriter, and it is also the only way to
 * keep a finished element frozen while another keeps changing. So the card is built as a set of
 * independently addressable elements, each of which changes at a different rate:
 *
 * | Element | Changes | Why it is separate |
 * |---|---|---|
 * | `process_timing` | once | 「思考过程 12s」, the panel's only stable anchor |
 * | `process_thinking` | every token and tool | the scrolling timeline window |
 * | `process_detail` | on discrete events | plan / interactions / skills; must not scroll away |
 * | `answer` | every token | the typewriter surface |
 * | `stream_status` | on tool changes | cheap to update on its own |
 * | the stop button | never | static for the whole turn |
 *
 * A single markdown element holding answer *and* status would force every status change to rewrite
 * the answer, which is exactly what makes the text jump.
 *
 * ## Two kinds of update
 *
 *  - **Content updates** (`cardElement.content`) for the markdown elements — many per turn, and the
 *    only kind that animates.
 *  - **Whole-card updates** (`card.update`) when the *structure* changes, which happens twice: once
 *    when the turn ends and the stop bar becomes the feedback bar, and once per feedback click.
 *
 * @module src/channels/feishu/cards/stream/index
 */

import { ACTION_STOP, withNonce } from '../design/actions.js';
import { escapeMarkdown, faint, md, muted, plain, tone } from '../design/primitives.js';
import { contextElements } from './context.js';
/** Public list-shaped context builder retained on the card barrel. */
export { contextElements };
import { recoveryElements } from './recovery.js';
import { planProgressElement } from './plan-progress.js';
import { bgTasksElement } from './bg-tasks.js';
import { PROCESS_ELEMENT_ID } from '../process/index.js';
import { formatElapsed } from '../process/shared.js';
import { codeChangesElement } from '../process/codeblock.js';
import { CARD_STYLE_COLORS, CARD_STYLE_TEXT_SIZE, CARD_WIDTH_MODE } from '../design/tokens.js';

export const ANSWER_ELEMENT_ID = 'answer';
export { PROCESS_ELEMENT_ID };
/** The model tail row on a finished card. */
export const MODEL_TAIL_ELEMENT_ID = 'model_tail';
const USER_QUESTION_ELEMENT_ID = 'user_question';

/**
 * Every character any rule in {@link holdUnstableTailPass} keys on.
 *
 * The class is the guard for that function's fast path, so it is **exhaustive by construction**: each
 * entry is here because a rule below tests for it and nothing else on the line. Digits are deliberately
 * absent — a digit is in most Chinese sentences, and the one rule that can fire on a digit-only line is
 * checked by pattern instead of by character, which is what keeps the fast path fast.
 */
const RISKY_TAIL_CHARS = /[`*!@\[|\-+<\u2014\u2015\u2500\u2501]/;

/** How long the answer may grow before the card is rolled over. */
/**
 * The longest answer that goes onto a card, **in bytes**.
 *
 * Feishu bounds the size of a card and rejects the whole update when it is exceeded — so an
 * unbounded answer does not degrade, it **stops**: the card freezes on its last accepted frame and the
 * reader sees a reply that simply never finishes. A long answer is also unreadable in a chat window,
 * and the reader is going to want it somewhere else anyway.
 *
 * **Bytes, not characters** — the same lesson `lib/cards/picker.js` records for the model card, and
 * this constant had to learn it twice. 24,000 *characters* is ~24 KB of English but **~72 KB of
 * Chinese**, against Feishu's ~30 KB ceiling: a Chinese answer was refused from the first frame past
 * roughly 10,000 characters, which is the freeze above. The budget below leaves room for the process
 * panel, the model tail, the prompt slot and the card's own chrome under that ceiling.
 */
export const ANSWER_MAX_BYTES = 20 * 1024;

/**
 * The in-memory accumulation cap, in characters.
 *
 * Deliberately looser than the card's own bound and measured in characters because it guards
 * `appendText`'s hot path — one comparison per delta, not a byte count. Past it only the *fact* that
 * more text arrived is kept (`answerOverflow`), which is all the card can show anyway.
 */
export const ANSWER_MAX_CHARS = 24_000;

/** The notice appended when an answer was too long for one card. */
const TRUNCATION_NOTICE = '\n\n---\n\n_（回复过长，卡片只显示到这里；完整内容随后以文件发出。）_';

/** The UTF-8 size of one code point, the way the API counts it. */
const utf8Width = (codePoint) =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

/**
 * Bound a rendered answer to what a card can carry.
 *
 * Applied after sanitizing, because sanitizing rewrites the text — measuring first would cap the wrong
 * string. Cut at a line boundary where one is close, so a code block is not sliced mid-statement, and
 * **between code points**, so a cut cannot leave half a surrogate pair (an emoji or a rare hanzi)
 * which Feishu would render as a replacement glyph.
 */
export function boundAnswer(markdown) {
  const text = String(markdown ?? '');
  const budget = ANSWER_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTICE, 'utf8') - 8;
  let bytes = 0;
  let kept = 0;
  for (const char of text) {
    const width = utf8Width(char.codePointAt(0));
    if (bytes + width > budget) break;
    bytes += width;
    kept += char.length;
  }
  if (kept >= text.length) return text;
  const slice = text.slice(0, kept);
  const lastBreak = slice.lastIndexOf('\n');
  // Only prefer a line break when it is not throwing away a large part of the budget.
  const body = lastBreak > kept - 400 ? slice.slice(0, lastBreak) : slice;
  let openFence = '';
  for (const line of body.split('\n')) {
    const match = /^\s*(```|~~~)/.exec(line);
    if (!match) continue;
    if (!openFence) openFence = match[1];
    else if (match[1] === openFence) openFence = '';
  }
  const fenceClosure = openFence ? `\n${openFence}` : '';
  return body + fenceClosure + TRUNCATION_NOTICE;
}

/**
 * Client-side typewriter pacing.
 *
 * `delay` keeps a backlog animating at a steady rate; `fast` dumps it in one go and the text
 * appears in lumps. The values are the runtime's, measured against how fast a Chinese model
 * actually produces tokens: pushing content more often is the lever, not typing faster.
 */
const STREAMING_CONFIG = {
  streaming_mode: true,
  streaming_config: {
    print_frequency_ms: { default: 45, android: 45, ios: 45, pc: 30 },
    print_step: { default: 2, android: 2, ios: 2, pc: 3 },
    print_strategy: 'delay',
  },
};

/**
 * Hold back a tail that is not yet safe to show.
 *
 * The card is a *server-pushes-full-text, client-plays-it-out* model: the client animates the
 * difference between the text it has and the text it is given. That animation only stays smooth while
 * **each frame is a prefix extension of the previous one** — the moment a frame is not, the client
 * re-renders the paragraph and the reader sees the text jump.
 *
 * A streaming model produces such a frame constantly: half a `**bold**`, an unclosed code fence, a
 * link whose `)` has not arrived, a table row still growing a column. Each of those renders as
 * literal punctuation for one frame and then snaps into shape. Holding the unstable tail back until
 * it is unambiguous costs a few characters of latency and removes the flicker. The terminal frame
 * does not go through this, so nothing is ever lost.
 *
 * A fixpoint loop rather than one pass, because the rules interact: holding back a bare `!` can
 * change whether an earlier rule applies, so the text is trimmed until no rule fires again.
 */
export function holdUnstableTail(text) {
  let result = String(text ?? '');
  for (let pass = 0; pass < 20; pass += 1) {
    const next = holdUnstableTailPass(result);
    if (next === result) return result;
    result = next;
  }
  return result;
}

function isInsideFencedCodeBlock(text, beforeIndex) {
  if (beforeIndex <= 0) return false;
  if (!text.includes('```') && !text.includes('~~~')) return false;
  let openFence = '';
  const prefix = text.slice(0, beforeIndex);
  for (const line of prefix.split('\n')) {
    const match = /^\s*(```|~~~)/.exec(line);
    if (!match) continue;
    if (!openFence) openFence = match[1];
    else if (match[1] === openFence) openFence = '';
  }
  return openFence !== '';
}

function holdUnstableTailPass(text) {
  if (!text) return text;
  const lineStart = text.lastIndexOf('\n') + 1;
  const tail = text.slice(lineStart);

  if (isInsideFencedCodeBlock(text, lineStart)) {
    // Inside a fenced code block, `sanitizeFeishuCardMarkdown` leaves every line verbatim except a
    // closing fence delimiter itself. Hold back only a potential closing fence line still being typed.
    if (/^\s*(`{1,}|~{1,})[\w+-]*$/.test(tail)) return text.slice(0, lineStart);
    return text;
  }

  // **The fast path, and it is the common one.** Prose carries none of the punctuation any rule below
  // keys on, so one scan answers what a dozen regexes and two `match` allocations (each one building an
  // array of *every* `**` and every backtick on the line) would otherwise be asked. This runs on the
  // last line of the whole answer, on every frame of every turn, as a fixpoint — so it runs at least
  // once per frame and usually two or three times.
  //
  // The one rule that can fire without any of those characters is a line that is nothing but a list
  // marker still being typed (`2`, `2.`), which is checked separately rather than folding digits into
  // the character class: a digit is in most Chinese sentences, and `[0-9]` in the class would send
  // nearly every line back through the slow path.
  if (!RISKY_TAIL_CHARS.test(tail) && !/^\s*\d{1,3}\.?\s*$/.test(tail)) return text;

  // A code fence is only a fence once it is complete: while the last line is nothing but backticks
  // (and maybe a language), whether it opens or closes one is unknowable.
  if (/^`{1,}[\w+-]*$/.test(tail)) return text.slice(0, lineStart);

  // A trailing `!` or `@` starts image or mention syntax, and a trailing `*` may be half of `**`;
  // showing it and then replacing it is not a prefix extension.
  if (tail.endsWith('!') || tail.endsWith('@') || tail.endsWith('*')) return text.slice(0, lineStart + tail.length - 1);

  // A name still being typed (`@王` → `@王文杰`). Once it resolves, the card shows the name with no
  // `@`, which is not a prefix of `@王`. Hold the open mention until a space or punctuation closes it,
  // so the typewriter never paints the `@` and then has to take it back. An address (`a@b`) is not one:
  // the character before `@` is ASCII.
  const openMention = /(?:^|[^A-Za-z0-9._%+-])@[^ \t,，。.、;；:：!！?？()（）[\]【】<>《》"'“”‘’`*_~|/\\@]{1,32}$/.exec(tail);
  if (openMention) return text.slice(0, lineStart + openMention.index + (openMention[0].startsWith('@') ? 0 : 1));

  const image = /!\[[^\]]*\]?(\([^)]*)?$/.exec(tail);
  if (image) return text.slice(0, lineStart + image.index);
  const link = /(?<!!)\[[^\]]*\]?(\([^)]*)?$/.exec(tail);
  if (link) return text.slice(0, lineStart + link.index);

  // An odd `**` count means the last one opened a bold run that has not closed.
  if ((tail.match(/\*\*/g) ?? []).length % 2 === 1) {
    const index = tail.lastIndexOf('**');
    if (index >= 0) return text.slice(0, lineStart + index);
  }
  // Same for inline code.
  if ((tail.match(/`/g) ?? []).length % 2 === 1) {
    const index = tail.lastIndexOf('`');
    if (index >= 0) return text.slice(0, lineStart + index);
  }

  // A table row cannot be judged until its newline arrives: another column may still be coming, and
  // the header separator is inserted once and never adjusted.
  if (/^\s*\|/.test(tail)) return text.slice(0, lineStart);
  // A line that may still become a list marker (`2` → `2.`, `-` → `- [x]`): the sanitizer breaks a
  // list off from the paragraph after it, so the line flips between paragraph and item.
  if (/^\s*(\d{1,3}\.?|[-*+])\s*$/.test(tail)) return text.slice(0, lineStart);
  // A task-list marker still growing (`- [`, `- [x`).
  if (/^\s*[-*+]\s+\[( |x|X)?\]?\s*$/.test(tail)) return text.slice(0, lineStart);
  // A long-dash divider only becomes one once the line ends.
  if (/^[\u2014\u2015\u2500\u2501\s]*$/.test(tail) && /[\u2014\u2015\u2500\u2501]/.test(tail)) {
    return text.slice(0, lineStart);
  }

  // A Feishu rich-text tag or an HTML emphasis tag: showing the literal `<fo` and then a coloured run
  // is exactly the jump this function exists to prevent.
  const tag = /<(font|text_tag|at|person|strong|strike|b|em|del|i|s)\b/gi;
  let firstOpen = -1;
  for (const match of tail.matchAll(tag)) {
    const index = match.index ?? -1;
    const name = match[1].toLowerCase();
    if (tail.slice(index).toLowerCase().includes(`</${name}>`)) continue;
    if (firstOpen < 0 || index < firstOpen) firstOpen = index;
  }
  if (firstOpen >= 0) return text.slice(0, lineStart + firstOpen);

  // A tag name still being typed (`<fo`, `</text_t`).
  const halfTag = /<\/?[a-z_]*$/i.exec(tail);
  if (halfTag) return text.slice(0, lineStart + halfTag.index);

  // A trailing `<` that is not obviously a tag start is left alone: `a < b` must not stall the line.
  return text;
}

/**
 * The quoted question, for a card that is a standalone message.
 *
 * **Not used by the reply card.** A reply card is sent with `replyTo`, and Feishu renders
 * 「回复 <sender>：<question>」 above it — quoting it again inside the card shows the same sentence
 * twice. Kept only for the case where a card cannot be sent as a reply (no inbound message id), so
 * the question is not lost entirely.
 */
function quotedPromptElement(prompt) {
  const oneLine = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  const capped = oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine;
  return {
    tag: 'markdown',
    element_id: USER_QUESTION_ELEMENT_ID,
    content: `> ${escapeMarkdown(capped)}`,
    text_size: 'notation',
    margin: '0px 0px 6px 0px',
  };
}

export const PROGRESS_ELEMENT_ID = 'progress';
export const PROGRESS_STATUS_ELEMENT_ID = 'progress_status';

/**
 * The status bar: a `div` with a spinner token and the status text, and the stop button.
 *
 * A `div` rather than a markdown element, because its text is updated with
 * `partial_update_element` — which is a smaller write than replacing a whole markdown element, and
 * is the shape the runtime uses for the same reason.
 */
export function progressElement(text, options: any = {}) {
  const columns: any[] = [];
  // An animated GIF, rendered as an image, when one has been uploaded. A `standard_icon` token is a
  // static glyph: a spinner that never turns reads as a card that has stopped working, which is worse
  // than no spinner at all. The icon is only a fallback for when the upload has not happened yet.
  if (options.spinnerKey) {
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [
        {
          tag: 'img',
          img_key: options.spinnerKey,
          // Feishu shows an image alt as a hover tip. An empty string is the documented way to
          // show none; a space still opens the black bubble.
          alt: { tag: 'plain_text', content: '' },
          preview: false,
          transparent: true,
          scale_type: 'crop_center',
          size: '16px 16px',
        },
      ],
    });
  }
  columns.push({
    tag: 'column',
    width: 'weighted',
    weight: 1,
    vertical_align: 'center',
    padding: '4px 0px 4px 0px',
    elements: [
      {
        tag: 'div',
        element_id: PROGRESS_STATUS_ELEMENT_ID,
        ...(options.spinnerKey
          ? {}
          : { icon: { tag: 'standard_icon', token: options.icon ?? 'loading_outlined', color: 'blue' } }),
        text: { tag: 'plain_text', content: text, text_color: options.color || 'blue', text_size: 'notation' },
      },
    ],
  });
  if (options.scope) {
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [stopButton(options.scope)],
    });
  }
  return {
    tag: 'column_set',
    element_id: PROGRESS_ELEMENT_ID,
    flex_mode: 'none',
    horizontal_spacing: '4px',
    margin: '4px 0px 0px 0px',
    columns,
  };
}

/** The partial update for the status text alone, leaving the stop button untouched. */
export function progressStatusPatch(text, color = 'blue') {
  return { text: { tag: 'plain_text', content: text, text_color: color || 'blue', text_size: 'notation' } };
}

/**
 * A whole element reduced to a valid `partial_element`.
 *
 * **`tag` and `element_id` must not be included.** A partial update merges the fields it is given into
 * the element already on the card; the tag and the id are not mutable, and sending either makes Feishu
 * reject the call — which fails the *whole* batch, silently taking the answer frame down with it. That
 * is how a card ends up showing a panel and an empty body.
 */
export function partialElementOf(element) {
  const { tag, element_id, ...rest } = element ?? {};
  void tag;
  void element_id;
  return rest;
}

/**
 * The answer element.
 *
 * Inserted when the first text arrives rather than pre-created empty: CardKit rejects empty content,
 * so a placeholder element would have to be padded with a space and would then be visible as a blank
 * gap in every fresh card.
 */
export function answerElement(content) {
  return { tag: 'markdown', element_id: ANSWER_ELEMENT_ID, content, text_size: 'normal' };
}

/** The stop control. A native button, so the icon token renders and a hover tip is available. */
function stopButton(scope) {
  return {
    tag: 'button',
    element_id: 'stop_button',
    type: 'text',
    size: 'small',
    width: 'default',
    icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
    text: { tag: 'plain_text', content: '停止' },
    hover_tips: { tag: 'plain_text', content: '停止这一轮' },
    behaviors: [
      { type: 'callback', value: withNonce({ action: ACTION_STOP, ck: scope?.conversationKey }) },
    ],
  };
}

const EFFORT_TAIL_LABELS = {
  minimal: '极低',
  min: '极低',
  low: '低',
  medium: '中',
  med: '中',
  high: '高',
  xhigh: '超高',
  extra_high: '超高',
  'extra-high': '超高',
  max: '最高',
  maximum: '最高',
};

function resolveTailEffortLabel(model, explicitEffort) {
  let raw = String(explicitEffort ?? '').trim().toLowerCase();
  if (!raw && model) {
    const bracket = String(model).match(/\[([^\]]*)\]/);
    if (bracket) {
      const m = bracket[1].match(/(?:^|,)\s*(?:reasoning_effort|effort|reasoning|thought_level)=([a-z0-9_-]+)/i);
      if (m) raw = m[1].toLowerCase();
    }
  }
  if (!raw) return '';
  return EFFORT_TAIL_LABELS[raw] ?? raw;
}

/**
 * The model that answered, and what the session has cost, as the card's tail line.
 *
 * A card that does not say which model wrote it is ambiguous the moment a session has switched
 * models — and comparing two answers is exactly when a reader wants to know. The vendor icon comes
 * from the same uploaded set the model picker uses, resolved by the caller because a card cannot wait
 * on an upload.
 *
 * **The turn's own duration is deliberately not here.** The process panel's title already carries
 * 「整轮 58s」, and it is the panel that has room to explain it; repeating it under every reply spends
 * the tail's one line on the number a reader can already see.
 *
 * What replaces it is the session's running totals (`meta`, built by `replyStatsLine`) — the figures
 * the GUI shows in its composer, which a reader of a long-running conversation wants at the point of
 * reading rather than after a `/status` round trip.
 *
 * Nothing is shown when there is nothing to say: no model resolved, no line. A placeholder row is
 * worse than an absent one — and a session whose Host serves no statistics loses the tail's second
 * half rather than gaining a row of zeroes.
 *
 * @param {{model?: string, provider?: string, reasoningEffort?: string, vendorIconKey?: string, meta?: string}} [state]
 */
export function modelTailElements(state: any = {}) {
  const model = String(state.model ?? '').trim();
  const isMobile = state.clientType === 'mobile';
  const meta = String(state.meta ?? '').trim();
  if (!model && !meta) return [];
  const rawLabel = (model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model)
    .replace(/\[[^\]]*\]\s*$/, '')
    .trim();
  // A phone drops the vendor word and the date suffix: `claude-haiku-5-5-20251001` reads `haiku-5-5`.
  const compactMobileLabel = rawLabel.replace(/^claude-/i, '').replace(/-\d{8}$/, '');
  const label =
    isMobile && compactMobileLabel.length > 22
      ? `${compactMobileLabel.slice(0, 21)}…`
      : isMobile
        ? compactMobileLabel
        : rawLabel;
  const effortLabel = resolveTailEffortLabel(model, state.reasoningEffort);
  const line = [
    label ? escapeMarkdown(label) : '',
    effortLabel
      ? isMobile
        ? escapeMarkdown(effortLabel)
        : `思考: ${escapeMarkdown(effortLabel)}`
      : '',
    meta,
  ]
    .filter(Boolean)
    .join(' · ');
  const icon = state.vendorIconKey
    ? [
        {
          tag: 'img',
          img_key: state.vendorIconKey,
          alt: { tag: 'plain_text', content: label || '模型' },
          preview: false,
          // Same reason as the model picker's badge: the icon is transparent and must be treated so.
          transparent: true,
          scale_type: 'crop_center',
          size: '14px 14px',
        },
      ]
    : [];
  return [
    {
      tag: 'column_set',
      element_id: MODEL_TAIL_ELEMENT_ID,
      flex_mode: 'none',
      horizontal_spacing: '6px',
      vertical_align: 'center',
      margin: '4px 0px 0px 0px',
      columns: [
        ...icon.map((element) => ({
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [element],
        })),
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [
            {
              tag: 'markdown',
              // `muted`, not `faint`. The tail used to be a model name and nothing else, so the
              // lightest grey on the card was the right level for it; it now carries five figures a
              // reader is meant to read, and `sc_faint` lands at ~3:1 against the light-mode card —
              // below the 4.5:1 small-text floor. `sc_muted` is ~5.3:1 there and ~7.5:1 in dark mode,
              // and it is the same secondary shade the `/status` statistics line already uses.
              content: muted(line),
              text_size: 'notation',
            },
          ],
        },
      ],
    },
  ];
}

/**
 * What a finished card says about how it finished.
 *
 * The green check sits at the **tail**, under the answer. A long reply pushes the fold at the top
 * off the screen; the last thing in view is this line, so that is where 「任务已完成」 has to be
 * large enough to read without scrolling back up. The fold header stays a small status for the
 * process itself and does not carry the clock.
 *
 * The channel used to offer like / dislike / copy / retry here. They are gone: this is a work channel,
 * the only control worth having is the one that stops a runaway answer, and a row of icons under every
 * reply is clutter the reader has to look past.
 */
function outcomeElements(state) {
  if (state.outcome === 'success') {
    if (state.prefaceOnly === true) return [];
    // A phone line is short, so the clock is written in English (`Took 4m 25s`) and drops the
    // background follow-up detail. The desktop keeps the Chinese wording.
    const mobile = state.clientType === 'mobile';
    const spent = mobile ? formatElapsedEnglish(state.elapsedMs) : formatElapsed(state.elapsedMs);
    // Work that outlived the main turn is part of the reader's one request: the clock covers it and
    // says how much of it ran in the background, so a 46-minute total does not read as 46 minutes
    // of the model thinking.
    const follow = Number(state.bgFollowMs) > 0 ? formatElapsed(state.bgFollowMs) : '';
    const time = spent ? `  ${faint(mobile ? spent : `用时 ${spent}${follow ? `（含后台续跑 ${follow}）` : ''}`)}` : '';
    const still = Number(state.bgStillRunning) > 0 ? `  ${faint(`· 后台 ${state.bgStillRunning} 项仍在运行，完成后会另发一条`)}` : '';
    return [
      {
        tag: 'markdown',
        element_id: 'outcome',
        margin: '8px 0px 2px 0px',
        text_size: 'normal',
        icon: { tag: 'standard_icon', token: 'succeed_filled', color: 'green' },
        content: `**${tone('sc_green', '任务已完成')}**${time}${still}`,
      },
    ];
  }
  if (state.outcome === 'stopped') {
    return [
      md(faint('已停止生成'), {
        size: 'notation',
        margin: '6px 0px 0px 0px',
        icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
      }),
    ];
  }
  if (state.outcome === 'error') {
    const rawError = String(state.errorText || '本次回复未能完成').trim() || '本次回复未能完成';
    const formatErrorLine = (line: string) => {
      const parts = line.split(/(https?:\/\/[^\s<>)"'`，。；！）\]]+)/gi);
      return parts
        .map((part, idx) => (idx % 2 === 1 ? part.replace(/[.,;:!?)]+$/, '') : escapeMarkdown(part)))
        .join('');
    };
    const errorLines = rawError
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const formattedError =
      errorLines.length <= 1 && !rawError.includes('http')
        ? tone('sc_red', escapeMarkdown(rawError))
        : errorLines
            .map((line, idx) =>
              idx === 0 ? `**${tone('sc_red', formatErrorLine(line))}**` : muted(formatErrorLine(line)),
            )
            .join('\n');
    // The one card that keeps a control: a turn that produced nothing usable, where retrying is the
    // only way to recover without retyping the question.
    return [
      md(formattedError, {
        size: 'notation',
        margin: '6px 0px 0px 0px',
        icon: { tag: 'standard_icon', token: 'close_filled', color: 'red' },
      }),
      ...recoveryElements(state.recovery ?? {}, rawError),
    ];
  }
  if (state.outcome === 'truncated') {
    return [
      md(tone('sc_yellow', '本次回复未完整生成'), {
        size: 'notation',
        margin: '6px 0px 0px 0px',
        icon: { tag: 'standard_icon', token: 'warning_filled', color: 'orange' },
      }),
    ];
  }
  // The card stopped tracking a turn it never saw end: by the safety valve, by a grace timer, or
  // because the adopted stream went quiet. Saying 「已完成」 here — which an unmapped reason did —
  // told the reader the reply was finished while its turn was still running.
  if (state.outcome === 'detached') {
    return [
      md(tone('sc_yellow', '本卡片已停止跟随这一轮'), {
        size: 'notation',
        margin: '6px 0px 0px 0px',
        icon: { tag: 'standard_icon', token: 'warning_filled', color: 'orange' },
      }),
    ];
  }
  // A card that was continued below has to say so. Stopped mid-answer with no note, it reads as a
  // failure rather than as "the rest is in the next card", and the reader starts looking for
  // something that was never missing.
  if (state.outcome === 'continued') {
    return [md(faint('已接续到下方新卡片 ↓'), { size: 'notation', margin: '6px 0px 0px 0px' })];
  }
  return [];
}

/** `4m 25s` for the phone footer; the same breakdown as `formatElapsed`, in short English units. */
function formatElapsedEnglish(ms) {
  if (ms == null || ms < 1000) return '';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

/**
 * Outcome and model tail, in the order a finished card appends them.
 *
 * On a success the result and the model share one footer on both desktop and phone, on the left, at
 * the same `notation` size. The model cell takes the rest of the row, so on a phone the pair stays on
 * one line as long as the text is short (English clock, `Ctx`, no vendor prefix). Anything that is
 * not the model — file chips, a configured footer — stays off the row.
 */
function finishElements(state) {
  const outcome = outcomeElements(state);
  const tail = Array.isArray(state.tail) ? state.tail : [];
  const modelIndex = tail.findIndex((element) => element?.element_id === MODEL_TAIL_ELEMENT_ID);
  if (state.outcome !== 'success' || modelIndex < 0 || outcome.length !== 1) {
    return [...outcome, ...tail];
  }
  const model = { ...tail[modelIndex], margin: '0px' };
  const rest = tail.filter((_, index) => index !== modelIndex);
  const bar = {
    tag: 'column_set',
    element_id: 'finish_bar',
    flex_mode: 'none',
    horizontal_align: 'left',
    horizontal_spacing: '12px',
    vertical_align: 'center',
    margin: '8px 0px 0px 0px',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [{ ...outcome[0], margin: '0px', text_size: 'notation' }],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [model],
      },
    ],
  };
  return [
    ...rest.filter((element) => element?.element_id !== 'reply_footer'),
    bar,
    ...rest.filter((element) => element?.element_id === 'reply_footer'),
  ];
}

/**
 * The card as it is created: the status bar, and nothing else.
 *
 * This is the whole placeholder. A card that also carried a collapsed process panel and an empty
 * answer area would open with two blank boxes, which is what a reader notices immediately — and the
 * empty markdown would have to be padded with a space, because CardKit rejects empty content.
 *
 * Everything else is **inserted when it first has something to say** (`insertElements`), so the card
 * grows into its final shape instead of starting there.
 */
export function initialCard(state) {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: CARD_WIDTH_MODE,
      ...STREAMING_CONFIG,
      summary: { content: state.summaryText || '正在思考…' },
      style: { color: CARD_STYLE_COLORS, text_size: CARD_STYLE_TEXT_SIZE },
    },
    // Elements straight into the body, so the placeholder and the grown card share one surface and
    // the inset does not jump when the card is finalized.
    body: {
      elements: [
        // The header is on the placeholder too: the wait is when "where am I" is loudest.
        ...contextElements(state),
        progressElement(state.statusText, { scope: state.scope, spinnerKey: state.spinnerKey, color: state.statusColor }),
      ],
    },
  };
}

/**
 * Assemble the whole card for a given state.
 *
 * Used for the terminal write and for a card this process can no longer grow, so it always emits
 * every element the state has content for — in the same order the streaming inserts would have
 * produced.
 */
export function streamingCard(state) {
  // The header first: where this is happening and what it is about, before anything else on the card.
  const elements: any[] = state.prefaceOnly === true ? [] : [...contextElements(state)];

  if (state.answer) elements.push({ ...md(state.answer, { size: 'normal' }), element_id: ANSWER_ELEMENT_ID });

  const codeBlock = codeChangesElement(state.changes, { clientType: state.clientType, expanded: true, cwd: state.cwd });
  if (codeBlock) elements.push(codeBlock);

  // The human-in-the-loop prompt, when this card is carrying one. It sits **above the status bar**,
  // which is where the streaming insert puts it (`insert_before progress`) and where the reader is
  // already looking — an approval or a question that arrives below the fold of a long answer is one
  // that gets missed. A whole-card rewrite has to render it too, or the rebuild would silently drop a
  // prompt the reader is still expected to answer.
  if (state.hitlFrame) elements.push(state.hitlFrame);
  // The frame cannot hold everything the prompt is: a `form` is not allowed inside a `column`, so it
  // travels beside the frame (`hitlInline().extras`). A rewrite that rendered only the frame would
  // leave a question the reader can read and cannot answer — but a **finished** card must not carry a
  // form at all: that is a control the reader can still fill in and submit into a run that is over.
  if (state.running && Array.isArray(state.hitlExtra) && state.hitlExtra.length > 0) {
    elements.push(...state.hitlExtra);
  }

  // The plan's progress bar, above the live-state rows: it is state about the work in flight, the
  // same group as the goal and the queue, and the first of them a reader glances at.
  const ring = planProgressElement(state);
  if (ring) elements.push(ring);

  // The background-task row, right under the progress bar: same live-state group, same order the
  // streaming inserts produce (progress → bg tasks → goal → queue → status bar).
  const bgTasks = bgTasksElement(state);
  if (bgTasks) elements.push(bgTasks);

  // The two state rows, at the very tail: after the answer, after any prompt, immediately above the
  // status bar — the goal first, then the queue. **This is the order the streaming inserts produce**,
  // and a whole-card rewrite that disagreed would move a row every time a card was rebuilt: the goal
  // anchors on the queue when the queue is present and on the status bar otherwise (see the batch in
  // `lib/bridge/reply/index.js`), which is what makes 「目标在排队之上」 a fact rather than an arrival order.
  if (state.goalElement) elements.push(state.goalElement);
  if (state.queueElement) elements.push(state.queueElement);

  elements.push(
    progressElement(state.statusText, {
      scope: state.running ? state.scope : undefined,
      spinnerKey: state.spinnerKey,
      color: state.statusColor,
    }),
  );

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: CARD_WIDTH_MODE,
      ...(state.running ? STREAMING_CONFIG : {}),
      summary: { content: String(state.summaryText || state.statusText || '正在思考…').slice(0, 60) },
      style: { color: CARD_STYLE_COLORS, text_size: CARD_STYLE_TEXT_SIZE },
    },
    // Elements sit directly in the body, as the runtime's streaming card does. A wrapping
    // `interactive_container` would paint its own background over the card's, and the two do not have
    // to agree — which is how a card ends up with a body area a different shade from its edges.
    body: { elements },
  };
}

/**
 * Whether the process panel has anything worth showing.
 *
 * A bare elapsed time is **not** content. The workspace over 「整轮 0s」 is the single most
 * obvious "this card is not ready" tell, and it is what a placeholder built from the summary alone
 * produces. The panel appears when there is a timeline to read, or sections to read — otherwise it
 * stays absent and the status bar carries the turn on its own.
 */
export function hasPanelContent(_state) {
  return false;
}

/**
 * The batch that finishes a card **without replacing it**.
 *
 * The progress bar is deleted and the terminal elements appended, so the card keeps its entity, its
 * element ids and — crucially — its already-rendered answer. Replacing the whole card would re-render
 * everything from scratch, which the reader sees as one last hitch at the exact moment the reply
 * finishes.
 */
export function finalizeActions(state) {
  const actions: any[] = [
    { action: 'delete_elements', params: { element_ids: [PROGRESS_ELEMENT_ID] } },
  ];
  // The progress bar's live slot is taken off by the terminal path itself (`finalize` drops it as its own
  // best-effort call before this batch): a delete inside an atomic batch would take the whole
  // terminal write down if the element was already gone. The final ring is appended below, in the
  // same position `streamingCard` renders it — above the outcome row.
  const ring = planProgressElement({ ...state, running: false });
  if (ring) {
    actions.push({ action: 'add_elements', params: { type: 'append', elements: [ring] } });
  }
  if (Array.isArray(state.panelPatches) && state.panelPatches.length > 0) {
    actions.push(...state.panelPatches);
  }
  if (state.answerPatch) {
    actions.push({
      action: 'partial_update_element',
      params: { element_id: ANSWER_ELEMENT_ID, partial_element: { content: state.answerPatch } },
    });
  }
  // The inline prompt slot is repaired on the way out. A round that settled **as the turn was
  // cancelled** — the reader pressed 停止 while the card was waiting for them — queues its trace
  // behind a write the terminal path is about to drain, so the card can otherwise finish with the
  // buttons still on it: a dead control in a finished reply, which is exactly what the reader
  // presses. Patching it to what the terminal render already holds is idempotent when nothing drifted.
  if (state.hitlFrame) {
    actions.push({
      action: 'partial_update_element',
      params: {
        element_id: state.hitlFrame.element_id,
        partial_element: { columns: state.hitlFrame.columns },
      },
    });
  }
  // ...and its extras go with it. A form left on a finished reply is a control the reader can still
  // fill in and submit into a run that is over. **Not as a batch action**: a batch is atomic on
  // Feishu's side, so a delete naming an element the card does not have would take the terminal
  // elements down with it. The reply manager removes them one best-effort call each
  // (`ReplyManager.dropElement`) right after this batch lands.
  for (const element of finishElements(state)) {
    actions.push({ action: 'add_elements', params: { type: 'append', elements: [element] } });
  }
  return actions;
}

/**
 * The card once the turn is over: streaming off, the progress bar replaced by the terminal state.
 *
 * Sent as one whole-card update because the *structure* changed. `streaming_mode` must be turned off
 * at the same time: until it is, the client keeps the typewriter pacing, and a card left in streaming
 * mode cannot be relied on for the element updates a later click would need.
 *
 * @param {object} state
 * @param {'success'|'stopped'|'error'|'truncated'|'detached'|'continued'} state.outcome
 * @param {object[]} [state.tail] The model tail, when the caller resolved one.
 * @param {string} [state.summaryText]
 * @param {string} [state.statusText]
 */
export function finalizedCard(state) {
  const card = streamingCard({ ...state, running: false });
  // The progress bar has done its job; whatever replaces it carries the outcome.
  const elements = (card.body.elements ?? []).filter(
    (element) => element.element_id !== PROGRESS_ELEMENT_ID,
  );
  elements.push(...finishElements(state));

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: CARD_WIDTH_MODE,
      streaming_mode: false,
      summary: { content: String(state.summaryText || state.statusText || '回复').slice(0, 60) },
      style: { color: CARD_STYLE_COLORS, text_size: CARD_STYLE_TEXT_SIZE },
    },
    body: { elements },
  };
}

/** A card whose turn failed before producing a reply, with the reason. */
export function failureCard({ title = '运行出错', text, prompt }: any) {
  const elements: any[] = [];
  // A failure card may be a fresh message rather than a reply, so the question is worth repeating.
  const quoted = prompt ? quotedPromptElement(prompt) : undefined;
  if (quoted) elements.push(quoted);
  elements.push(
    md(
      `**<font color='sc_ink'>${escapeMarkdown(title)}</font>**\n<font color='sc_muted'>${plain(text, 300)}</font>`,
      { size: 'notation' },
    ),
  );
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: CARD_WIDTH_MODE,
      summary: { content: title.slice(0, 60) },
      style: { color: CARD_STYLE_COLORS, text_size: CARD_STYLE_TEXT_SIZE },
    },
    body: { padding: '10px 14px 10px 14px', vertical_spacing: '6px', elements },
  };
}
