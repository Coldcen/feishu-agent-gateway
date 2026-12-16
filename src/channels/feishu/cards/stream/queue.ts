/**
 * The queue a running turn is holding: its own block, at the tail of the reply card.
 *
 * **Why a block and not a line in 过程详情.** The process panel's body is one markdown element, and a
 * markdown element cannot carry a button. The queue's whole purpose is to be acted on, so it needs real
 * elements — which makes it a sibling of the panel rather than a section inside it. That is also the
 * better position: the process panel starts collapsed, and a queue the reader has to expand a fold to
 * find is a queue nobody finds.
 *
 * **It starts expanded**, for the same reason. A collapsed block shows only its header, and the reader
 * who needs this block needs it *now* — the alternative is one extra tap on a control whose entire
 * visible content is 「排队 2 条」.
 *
 * @module src/channels/feishu/cards/stream/queue
 */

import {
  ACTION_QUEUE,
  QUEUE_EDIT,
  QUEUE_EDIT_STEER,
  QUEUE_EDIT_SUBMIT,
  QUEUE_REMOVE,
  QUEUE_STEER,
  withNonce,
} from '../design/actions.js';
import { COLOR_FILL } from '../design/tokens.js';
import { autoRow, callbackChip, escapeInline, faint, ink, md, muted, panel, pill, tone } from '../design/primitives.js';
import { menuBackChip, panelCloseChip } from '../picker/shared.js';
import { processHeader } from '../process/index.js';
import { lightCard } from '../design/shell.js';

/** The one element the queue owns, so a change can be patched rather than re-inserted. */
export const QUEUE_ELEMENT_ID = 'queue_panel';

/**
 * How many rows are drawn before the rest are counted.
 *
 * **The cap is a height budget, and it used to be too small to be one.** It exists because a queue can
 * in principle be long and a block that pushes the status bar off the card helps nobody — but every row
 * past it is replaced by 「还有 N 条」, and a counted message is one nobody can steer or delete from this
 * channel at all. A cap of four turned a busy group into exactly that. Eight keeps the block inside one
 * comfortable scroll on a phone and is past the point where a queue stops being interactive in practice.
 */
export const QUEUE_MAX_ROWS = 8;

/**
 * The conversation a control belongs to, as every card in this channel spells it.
 *
 * Deliberately the same three fields the other cards carry — a click is refused when the `cid` does not
 * match the chat it came from, and a queue button is no different from any other.
 */
const scopeOf = (scope) => ({
  cid: scope?.conversationKey,
  ...(scope?.sessionId ? { sid: scope.sessionId } : {}),
});

/**
 * The text one queued message shows.
 *
 * The inbox item is the Host's own message shape — `{id, source, content}` with the same content blocks
 * `prompt` was handed — so the readable part is the text blocks, joined. A message queued with only an
 * attachment has no text at all, and saying so beats an empty row.
 *
 * @param {{content?: Array<{type?: string, text?: string}>}} item
 * @param {number} [max]
 */
export function queuedText(item, max = 60) {
  const text = (Array.isArray(item?.content) ? item.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  const others = (Array.isArray(item?.content) ? item.content : []).filter(Boolean).length;
  return others > 0 ? '（图片或文件）' : '（空消息）';
}

function fullQueuedText(item) {
  const fromBlocks = (Array.isArray(item?.content) ? item.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (fromBlocks) return fromBlocks;
  return typeof item?.text === 'string' ? item.text.trim() : '';
}

/**
 * One row: what was queued, and the gestures (`插话`, `修改`, `删除`).
 *
 * **Adaptive across PC and Mobile:**
 * - Action columns use explicit fixed pixel widths (`44px`) so Feishu never squeezes button labels into
 *   vertical 2-line wraps (`插\n话`) when the message text is long.
 * - The message column uses `div` + `plain_text` with native `lines` clamping (`lines: 1` on mobile / default
 *   so mobile never wraps into ugly narrow multi-line strips, and `lines: 2` when `clientType === 'pc'`
 *   with up to 200 chars so wide PC screens show the message as completely as possible).
 * - Tapping `修改` opens `queueEditCard` where the full untruncated text is shown and editable.
 *
 * @param {{id: string, content?: object[], text?: string}} row
 * @param {{running?: boolean, scope?: object, standalone?: boolean, clientType?: string}} input
 */
function queueRow(row, { running, scope, standalone = false, clientType }: any) {
  const value = (op) =>
    withNonce({
      action: ACTION_QUEUE,
      op,
      id: row.id,
      ...(standalone ? { standalone: true } : {}),
      ...scopeOf(scope),
    });
  const fullText = fullQueuedText(row);
  const maxChars = clientType === 'mobile' ? 120 : 200;
  const displayText = queuedText(row, maxChars);
  const maxLines = clientType === 'pc' ? 2 : 1;
  const chipPad = '2px 6px 2px 6px';

  const rightColumns: any[] = [
    ...(running
      ? [
          {
            tag: 'column',
            width: '44px',
            vertical_align: 'center',
            elements: [callbackChip('插话', value(QUEUE_STEER), { variant: 'primary', padding: chipPad })],
          },
        ]
      : [
          {
            tag: 'column',
            width: '116px',
            vertical_align: 'center',
            elements: [md(faint('仅运行中可插话发送'), { size: 'notation' })],
          },
        ]),
    {
      tag: 'column',
      width: '44px',
      vertical_align: 'center',
      elements: [
        callbackChip('修改', value(QUEUE_EDIT), {
          variant: 'ghost',
          padding: chipPad,
          ...(fullText.length > 16 ? { hoverTip: fullText.slice(0, 300) } : {}),
        }),
      ],
    },
    {
      tag: 'column',
      width: '44px',
      vertical_align: 'center',
      elements: [callbackChip('删除', value(QUEUE_REMOVE), { variant: 'ghost', padding: chipPad })],
    },
  ];

  return panel(
    [
      {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '4px',
        horizontal_align: 'left',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'center',
            elements: [
              {
                tag: 'div',
                text_size: 'notation',
                text: {
                  tag: 'plain_text',
                  content: displayText,
                  text_size: 'notation',
                  text_color: 'sc_ink',
                  text_align: 'left',
                  lines: maxLines,
                },
              },
            ],
          },
          ...rightColumns,
        ],
      },
    ],
    {
      fill: 'sc_canvas',
      padding: '6px 8px 6px 8px',
      margin: '0px 0px 2px 0px',
    },
  );
}

/**
 * Build a standalone interactive card for editing and managing queued messages without disrupting
 * the live streaming card's focus.
 *
 * @param {object} input
 * @param {{id: string, content?: object[], text?: string}} [input.item] The item currently selected for editing.
 * @param {Array<{id: string, content?: object[], text?: string}>} [input.rows] All currently queued items.
 * @param {boolean} [input.running] Whether a turn is actively running.
 * @param {object} [input.scope] Conversation/session routing scope.
 * @param {string} [input.notice] Feedback banner text after saving/steering/removing.
 * @param {'success'|'info'|'warn'} [input.noticeTone]
 * @param {string} [input.clientType]
 */
export function queueEditCard({
  item,
  rows = [],
  running = true,
  scope,
  notice,
  noticeTone = 'success',
  clientType,
}: any = {}) {
  const elements: any[] = [
    autoRow(
      [
        pill('QUEUE', 'sc_blue'),
        md(muted(rows.length > 0 ? `当前排队 ${rows.length} 条` : '当前队列已清空'), { size: 'notation' }),
      ],
      [menuBackChip(scope), panelCloseChip(scope)],
    ),
  ];

  if (notice) {
    const color = noticeTone === 'warn' ? 'sc_yellow' : noticeTone === 'info' ? 'sc_blue' : 'sc_green';
    elements.push(panel([md(tone(color, notice), { size: 'notation' })], { fill: 'sc_panel' }));
  }

  if (item?.id) {
    const initialText = fullQueuedText(item);
    if (initialText) {
      elements.push(
        panel(
          [
            md(faint('完整排队内容'), { size: 'notation' }),
            md(escapeInline(initialText), { size: 'notation' }),
          ],
          { fill: 'sc_panel', padding: '6px 8px 6px 8px' },
        ),
      );
    }
    elements.push({
      tag: 'form',
      element_id: 'queue_edit_form',
      name: 'queue_edit_form',
      direction: 'vertical',
      vertical_spacing: '6px',
      padding: '6px 0px 4px 0px',
      elements: [
        md(`**${ink('编辑排队消息')}**  ${faint('（修改后主回复卡片队列将实时同步）')}`, { size: 'notation' }),
        {
          tag: 'input',
          name: 'queue_text',
          default_value: initialText,
          placeholder: { tag: 'plain_text', content: '输入修改后的消息内容…' },
          required: true,
          width: 'fill',
          max_length: 1000,
          input_type: 'multiline_text',
          rows: 3,
          auto_resize: true,
          max_rows: 8,
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  element_id: 'queue_save_btn',
                  name: 'queue_save_btn',
                  text: { tag: 'plain_text', content: '保存修改' },
                  type: 'primary_filled',
                  size: 'small',
                  form_action_type: 'submit',
                  behaviors: [
                    {
                      type: 'callback',
                      value: withNonce({
                        action: ACTION_QUEUE,
                        op: QUEUE_EDIT_SUBMIT,
                        id: item.id,
                        standalone: true,
                        ...scopeOf(scope),
                      }),
                    },
                  ],
                },
              ],
            },
            ...(running
              ? [
                  {
                    tag: 'column',
                    width: 'auto',
                    elements: [
                      {
                        tag: 'button',
                        element_id: 'queue_steer_btn',
                        name: 'queue_steer_btn',
                        text: { tag: 'plain_text', content: '保存并立即插话' },
                        type: 'primary',
                        size: 'small',
                        form_action_type: 'submit',
                        behaviors: [
                          {
                            type: 'callback',
                            value: withNonce({
                              action: ACTION_QUEUE,
                              op: QUEUE_EDIT_STEER,
                              id: item.id,
                              standalone: true,
                              ...scopeOf(scope),
                            }),
                          },
                        ],
                      },
                    ],
                  },
                ]
              : []),
            {
              tag: 'column',
              width: 'auto',
              elements: [
                callbackChip(
                  '删除此条',
                  withNonce({
                    action: ACTION_QUEUE,
                    op: QUEUE_REMOVE,
                    id: item.id,
                    standalone: true,
                    ...scopeOf(scope),
                  }),
                  { variant: 'danger' },
                ),
              ],
            },
          ],
        },
      ],
    });
  }

  if (rows.length > 0) {
    elements.push(
      panel(
        [
          md(faint(`排队列表（共 ${rows.length} 条）`), { size: 'notation' }),
          ...rows.slice(0, QUEUE_MAX_ROWS).map((row) =>
            queueRow(row, { running, scope, standalone: true, clientType }),
          ),
        ],
        { fill: 'sc_panel' },
      ),
    );
  }

  return lightCard(elements, { summary: '管理排队消息' });
}

/**
 * The queue block, or `undefined` when there is nothing queued.
 *
 * Returning `undefined` rather than an empty block is load-bearing: the card inserts this element when
 * it appears and deletes it when the queue drains, and an always-present block would leave 「排队 0 条」
 * on every reply the channel ever sends.
 *
 * @param {object} input
 * @param {Array<{id: string, content?: object[]}>} [input.rows] The pending messages, oldest first.
 * @param {boolean} [input.running] Whether the turn can still take a steered message.
 * @param {object} [input.scope] The conversation a click belongs to.
 * @param {number} [input.maxRows]
 * @param {string} [input.clientType]
 */
export function queuePanelElement({
  rows = [],
  running = false,
  scope,
  maxRows = QUEUE_MAX_ROWS,
  clientType,
}: any = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  const shown = rows.slice(0, maxRows);
  const elements: any[] = shown.map((row) => queueRow(row, { running, scope, clientType }));
  const hidden = rows.length - shown.length;
  if (hidden > 0) elements.push(md(faint(`· 还有 ${hidden} 条`), { size: 'notation' }));
  return {
    tag: 'collapsible_panel',
    element_id: QUEUE_ELEMENT_ID,
    expanded: true,
    background_color: COLOR_FILL,
    // The header reuses the process panel's builder: a `collapsible_panel` header title has no
    // per-element text colour, so the grey summary is a `<font>` run, and that knowledge lives there.
    header: processHeader({ lead: '排队', summary: `${rows.length} 条` }),
    vertical_spacing: '2px',
    padding: '6px 8px 6px 8px',
    margin: '0px 0px 4px 0px',
    elements,
  };
}
