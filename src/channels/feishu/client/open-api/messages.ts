/**
 * Sending and reading messages.
 *
 * One family of `FeishuOpenApi`; see `./core.ts` for why these are mixins rather than free
 * functions taking the client.
 *
 * @module src/channels/feishu/client/open-api/messages
 */

import { FeishuApiError } from './errors.js';
import { retryWhileGroupIsCreated } from './shared.js';

/**
 * The readable text of a card message body, in either shape Feishu sends it in.
 *
 * Two payloads reach this function and they share almost no field names:
 *
 *  - the **degraded** card an event carries — `{title, elements: [[{tag: 'text', text}, {tag: 'a',
 *    text, href}]]}`, whose only prose for a Card 2.0 message is 「请升级至最新版本客户端」; and
 *  - the **raw** card `getMessage(..., {rawCard: true})` returns — `{schema: '2.0', body: {elements:
 *    [{tag: 'markdown', content}]}}` for 2.0, or the 1.0 shape above for a 1.0 card.
 *
 * **Links travel as `label(url)`, not as bare labels.** A forwarded requirement or enquiry card keeps
 * its payload in the URL — the title names the work, the link is the work — so a walker that keeps
 * only the label hands the model a sentence it cannot act on.
 *
 * @param {object} body Parsed `body.content` of an `interactive` message.
 * @returns {string | undefined} The card's text, or `undefined` when the body carries none.
 */
function cleanStreamAnswerMarkup(content: string): string {
  return content
    .replace(/<at\b[^>]*>(.*?)<\/at>/gis, '$1')
    .replace(/<\/?(?:font|text_tag|number_tag|person)\b[^>]*>/gi, '')
    .replace(/<hr\s*\/?>/gi, '---')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findAnswerElementContent(nodes: any): string | undefined {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node !== 'object') continue;
    if (node.element_id === 'answer' && node.tag === 'markdown' && typeof node.content === 'string') {
      const cleaned = cleanStreamAnswerMarkup(node.content);
      if (cleaned) return cleaned;
    }
    for (const childKey of ['elements', 'columns'] as const) {
      if (Array.isArray(node[childKey])) {
        const nested = findAnswerElementContent(node[childKey]);
        if (nested) return nested;
      }
    }
  }
  return undefined;
}

function cardTextOf(body) {
  // Fast path for this gateway's own Card 2.0 streaming reply cards: extract the `answer` markdown
  // body directly so Agent @Agent quotes keep multiline structure/generics without header/footer chrome.
  if (body?.schema === '2.0' && Array.isArray(body?.body?.elements)) {
    const streamAnswer = findAnswerElementContent(body.body.elements);
    if (streamAnswer) return streamAnswer;
  }
  const chunks: string[] = [];
  const title = body?.title ?? body?.header?.title?.content;
  if (typeof title === 'string' && title.trim()) chunks.push(title.trim());
  const pushLink = (label, href) => {
    if (label && href) chunks.push(`${label}(${href})`);
    else if (label) chunks.push(label);
    else if (href) chunks.push(href);
  };
  const walk = (nodes) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (Array.isArray(node)) {
        walk(node);
        continue;
      }
      if (!node || typeof node !== 'object') continue;
      const tag = typeof node.tag === 'string' ? node.tag : '';
      if (tag === 'markdown' && typeof node.content === 'string') {
        chunks.push(node.content);
      } else if (tag === 'a' || tag === 'button') {
        const label =
          typeof node.text === 'string'
            ? node.text
            : typeof node.text?.content === 'string'
              ? node.text.content
              : typeof node.content === 'string'
                ? node.content
                : '';
        const href = [node.href, node.url, node.multi_url?.url].find((v) => typeof v === 'string' && v);
        pushLink(label.trim(), href);
      } else if (typeof node.text?.content === 'string') {
        chunks.push(node.text.content);
      } else if (tag === 'text' && typeof node.text === 'string') {
        chunks.push(node.text);
      }
      if (Array.isArray(node.elements)) walk(node.elements);
      if (Array.isArray(node.columns)) walk(node.columns);
      if (Array.isArray(node.fields)) walk(node.fields);
      if (Array.isArray(node.actions)) walk(node.actions);
    }
  };
  walk(body?.body?.elements ?? body?.elements);
  return (
    chunks
      // Markup goes, its text stays: `<font color=…>**workspace**</font>` is a section label.
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/请升级至最新版本客户端，以查看内容/g, '')
      .replace(/Please upgrade to the latest version of the client to view content/gi, '')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
      .trim() || undefined
  );
}

/** Extract plain text from one Feishu message item (`text`, `post`, or `interactive`). */
function itemTextOf(item) {
  let body;
  try {
    body = JSON.parse(item?.body?.content ?? '{}');
  } catch {
    return undefined;
  }
  if (typeof body?.text === 'string') return body.text;
  if (Array.isArray(body?.content)) {
    const text = body.content
      .flatMap((paragraph) => (paragraph ?? []).map((node) => node?.text ?? ''))
      .join('')
      .trim();
    if (text) return text;
  }
  if (item?.msg_type === 'interactive') {
    return cardTextOf(body) ?? '[卡片消息]';
  }
  return undefined;
}

/** Extract downloadable resource descriptors (`image`, `file`, `audio`, `video`) from one Feishu message item. */
function itemResourcesOf(item) {
  let body;
  try {
    body = JSON.parse(item?.body?.content ?? '{}');
  } catch {
    return [];
  }
  const type = item?.msg_type;
  if (type === 'image' && typeof body?.image_key === 'string' && body.image_key) {
    return [{ type: 'image', fileKey: body.image_key }];
  }
  if ((type === 'file' || type === 'audio' || type === 'media') && typeof body?.file_key === 'string' && body.file_key) {
    return [
      {
        type: type === 'audio' ? 'audio' : type === 'media' ? 'video' : 'file',
        fileKey: body.file_key,
        ...(typeof body?.file_name === 'string' && body.file_name ? { fileName: body.file_name } : {}),
      },
    ];
  }
  if (type === 'post' && Array.isArray(body?.content)) {
    const resources: any[] = [];
    for (const paragraph of body.content) {
      for (const node of Array.isArray(paragraph) ? paragraph : []) {
        if (node?.tag === 'img' && typeof node.image_key === 'string' && node.image_key) {
          resources.push({ type: 'image', fileKey: node.image_key });
        } else if (node?.tag === 'media' && typeof node.file_key === 'string' && node.file_key) {
          resources.push({
            type: 'file',
            fileKey: node.file_key,
            ...(typeof node.file_name === 'string' && node.file_name ? { fileName: node.file_name } : {}),
          });
        }
      }
    }
    return resources;
  }
  return [];
}

/**
 * Collect downloadable child-message resources (`image`, `file`, `audio`, `video`) inside a
 * `merge_forward` bundle, stamping each resource with its own child `message_id`.
 *
 * Feishu's `im/v1/messages/:id/resources/:key` endpoint rejects the outer `merge_forward` message id
 * with `File not in msg.` — it requires the child `message_id` that actually owns the asset. Skipping
 * `interactive` items also filters out Card 2.0 fallback icons (`spinner.gif` / vendor badges) that
 * `@larksuite/channel` otherwise mistakes for user-sent images.
 */
function collectMergeForwardResources(rootId, items) {
  const seen = new Set<string>();
  const out: Array<{ type: string; fileKey: string; fileName?: string; messageId: string }> = [];
  for (const entry of Array.isArray(items) ? items.slice(0, 51) : []) {
    const childId = typeof entry?.message_id === 'string' ? entry.message_id : '';
    if (!childId || (childId === rootId && !entry?.upper_message_id)) continue;
    if (entry?.msg_type === 'interactive' || entry?.deleted) continue;
    for (const res of itemResourcesOf(entry)) {
      if (!res?.fileKey || seen.has(res.fileKey)) continue;
      seen.add(res.fileKey);
      out.push({ ...res, messageId: childId });
    }
  }
  return out;
}

/** Expand a `merge_forward` item list (`items[0]` root + descendant items) into a readable transcript. */
function formatMergeForwardItems(rootId, items) {
  const byParent = new Map<any, any>();
  for (const entry of items.slice(0, 51)) {
    if (!entry || (entry.message_id === rootId && !entry.upper_message_id)) continue;
    const parentId = entry.upper_message_id || rootId;
    let bucket = byParent.get(parentId);
    if (!bucket) {
      bucket = [];
      byParent.set(parentId, bucket);
    }
    bucket.push(entry);
  }
  for (const bucket of byParent.values()) {
    bucket.sort((a, b) => Number(a?.create_time ?? 0) - Number(b?.create_time ?? 0));
  }
  const renderTree = (parentId, depth = 0) => {
    if (depth > 4) return '';
    const children = byParent.get(parentId);
    if (!children?.length) return '';
    const lines: any[] = [];
    for (const child of children) {
      const sender = child.sender?.id ?? 'unknown';
      const content =
        child.msg_type === 'merge_forward' && child.message_id
          ? renderTree(child.message_id, depth + 1)
          : itemTextOf(child) ?? `[${child.msg_type ?? 'message'}]`;
      if (!content) continue;
      const indented = String(content)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n');
      lines.push(`${sender}:\n${indented}`);
    }
    return lines.length > 0 ? `<forwarded_messages>\n${lines.join('\n')}\n</forwarded_messages>` : '';
  };
  return renderTree(rootId);
}

/** The retry options every send in this file shares. */
const readyDelays = (api) => ({ delays: api.groupReadyDelaysMs, log: api.log, onRetry: api.onRetry });

export const messagesMethods = {
  /** A group control card visible only to its recipient. Topics retain public delivery. */
  async sendEphemeralCard(this: any, chatId: string, openId: string, card: object): Promise<string> {
    if (!chatId || !openId) throw new FeishuApiError('missing ephemeral recipient', { code: 'bad_request' });
    const json = await retryWhileGroupIsCreated(
      () => this.request('POST', '/open-apis/ephemeral/v1/send', {
        chat_id: chatId, open_id: openId, msg_type: 'interactive', card,
      }),
      readyDelays(this),
    );
    const messageId = json?.data?.message_id;
    if (!messageId) throw new FeishuApiError('ephemeral send returned no message id', { code: 'bad_response' });
    return String(messageId);
  },
  /** Ephemeral cards have their own deletion endpoint. */
  async deleteEphemeralCard(this: any, messageId: string): Promise<boolean> {
    if (!messageId) return false;
    await this.request('POST', '/open-apis/ephemeral/v1/delete', { message_id: messageId });
    return true;
  },
  /** Patch a sent card and surface Feishu's business error even on HTTP 200. */
  async patchMessageCard(this: any, messageId: string, card: object): Promise<void> {
    await this.request('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      content: JSON.stringify(card),
    });
  },
  /** Update the clicked card using Feishu's callback token, including ephemeral cards. */
  async updateCardByToken(this: any, token: string, card: object): Promise<void> {
    if (!token) throw new FeishuApiError('missing card callback token', { code: 'bad_request' });
    await this.request('POST', '/open-apis/interactive/v1/card/update', { token, card });
  },
  /**
   * Send one message.
   *
   * `content` is **stringified** onto the wire — Feishu's own shape, and the reason a card's body and a
   * file's key travel through the same field.
   *
   * The send is retried while Feishu says the group is still being created, because this is how a group's
   * own first answer travels: losing it loses the turn the group was created for.
   */
  async sendMessage(this: any, receiveId, { msgType, content, receiveIdType = 'chat_id', uuid }: any) {
    if (!receiveId) throw new FeishuApiError('missing receive id', { code: 'bad_request' });
    const json = await retryWhileGroupIsCreated(
      () =>
        this.request(
          'POST',
          `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
          { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content ?? {}), ...(uuid ? { uuid } : {}) },
        ),
      readyDelays(this),
    );
    const messageId = json?.data?.message_id;
    if (!messageId) throw new FeishuApiError('send returned no message id', { code: 'bad_response' });
    return messageId;
  },
  /**
   * One message as a reply — **the only way into a topic.**
   *
   * A topic group keeps its messages inside threads, and `receive_id` posts at the chat level: an
   * artifact sent that way lands outside the conversation the reader is reading. Feishu's reply endpoint
   * takes the message being replied to, and `reply_in_thread` keeps the new message in that topic. The
   * reply path on the card side uses the same rule (`reply.js`).
   *
   * @param {string} messageId
   * @param {{msgType: string, content: object, inThread?: boolean}} input
   * @returns {Promise<string>} The new message id.
   */
  async replyMessage(this: any, messageId, { msgType, content, inThread = true }: any) {
    if (!messageId) throw new FeishuApiError('missing reply id', { code: 'bad_request' });
    const json = await retryWhileGroupIsCreated(
      () =>
        this.request('POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
          msg_type: msgType,
          content: JSON.stringify(content ?? {}),
          reply_in_thread: inThread,
        }),
      readyDelays(this),
    );
    const sentId = json?.data?.message_id;
    if (!sentId) throw new FeishuApiError('reply returned no message id', { code: 'bad_response' });
    return sentId;
  },
  /** Send an uploaded image, in place, as its own message — into the topic when one is named. */
  async sendImage(this: any, receiveId, imageKey, /** @type {{replyTo?: any, inThread?: any}} */ { replyTo, inThread }: any = {}) {
    const content = { image_key: imageKey };
    return replyTo
      ? this.replyMessage(replyTo, { msgType: 'image', content, inThread })
      : this.sendMessage(receiveId, { msgType: 'image', content });
  },
  /** Send an uploaded file — a download card the reader taps, not a preview. */
  async sendFile(this: any, receiveId, fileKey, /** @type {{replyTo?: any, inThread?: any}} */ { replyTo, inThread }: any = {}) {
    const content = { file_key: fileKey };
    return replyTo
      ? this.replyMessage(replyTo, { msgType: 'file', content, inThread })
      : this.sendMessage(receiveId, { msgType: 'file', content });
  },
  /**
   * One message, by id — what the reader *replied to*, or a card that arrived unreadable.
   *
   * A reply in Feishu carries only `parent_id`: the normaliser hands this channel the id of the quoted
   * message and none of its text, so the text has to be fetched. Returns the message's own text, or
   * `undefined` for a shape this channel does not read (an image, a file).
   *
   * **Cards are fetched as `user_card_content`, not as the event shape.** Without the parameter Feishu
   * answers a card with the same degraded body an event carries — for a Card 2.0 message that body's
   * only prose is 「请升级至最新版本客户端，以查看内容」, which is why a forwarded requirement card used
   * to reach the model as nothing but `[interactive card]`. With it, the card's own JSON comes back and
   * {@link cardTextOf} can read the title, the body and the links. Non-card messages are unaffected.
   *
   * @param {string} messageId
   * @param {{rawCard?: boolean}} [options] `rawCard: false` asks for the degraded event shape instead.
   * @returns {Promise<{msgType?: string, text?: string, resources?: Array<{type: string, fileKey: string, fileName?: string}>} | undefined>}
   */
  /**
   * Who sent one message: `senderType` is `app` for a bot, `user` for a person.
   *
   * @returns {Promise<{senderType?: string, senderId?: string} | undefined>}
   */
  async getMessageSender(this: any, messageId) {
    if (!messageId) return undefined;
    const json = await this.request('GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`);
    const item = Array.isArray(json?.data?.items) ? json.data.items[0] : undefined;
    if (!item) return undefined;
    return {
      ...(typeof item.sender?.sender_type === 'string' ? { senderType: item.sender.sender_type } : {}),
      ...(typeof item.sender?.id === 'string' ? { senderId: item.sender.id } : {}),
    };
  },
  async getMessage(this: any, messageId, /** @type {{rawCard?: boolean}} */ { rawCard = true }: any = {}) {
    if (!messageId) return undefined;
    const query = rawCard ? '?card_msg_content_type=user_card_content' : '';
    const json = await this.request(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}${query}`,
    );
    const items = Array.isArray(json?.data?.items) ? json.data.items : [];
    const item = items[0];
    if (!item) return undefined;
    if (item.msg_type === 'merge_forward') {
      const rootId = item.message_id || messageId;
      const forwarded = formatMergeForwardItems(rootId, items);
      const resources = collectMergeForwardResources(rootId, items);
      return {
        msgType: 'merge_forward',
        ...(forwarded ? { text: forwarded } : {}),
        ...(resources.length > 0 ? { resources } : {}),
      };
    }
    const text = itemTextOf(item);
    const resources = itemResourcesOf(item);
    return {
      msgType: item.msg_type,
      ...(text ? { text } : {}),
      ...(resources.length > 0 ? { resources } : {}),
    };
  },
  /**
   * Recall/delete a message sent by the bot (`DELETE /open-apis/im/v1/messages/:message_id`).
   * Used when the user clicks "✕ 关闭" on a control panel card to remove it cleanly from the chat window.
   *
   * @param {string} messageId
   * @returns {Promise<boolean>}
   */
  async deleteMessage(this: any, messageId) {
    if (!messageId) return false;
    await this.request('DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`);
    return true;
  },
  /**
   * Open one native Feishu chain-of-thought (`message_cot`) message.
   *
   * @param {string} receiveId
   * @param {{receiveIdType?: string, replyTo?: string, inThread?: boolean, hidden?: boolean, enableBadge?: boolean, updateFeedRank?: boolean}} [options]
   * @returns {Promise<{cotId: string, messageId: string}>}
   */
  async createMessageCot(
    this: any,
    receiveId,
    {
      receiveIdType = 'chat_id',
      replyTo,
      inThread = false,
      hidden = false,
      enableBadge = false,
      updateFeedRank = false,
    }: any = {},
  ) {
    if (!receiveId) throw new FeishuApiError('missing receive id', { code: 'bad_request' });
    const json = await retryWhileGroupIsCreated(
      () =>
        this.request(
          'POST',
          `/open-apis/im/v1/message_cot?receive_id_type=${encodeURIComponent(receiveIdType)}`,
          {
            receive_id: receiveId,
            ...(replyTo ? { origin_message_id: replyTo } : {}),
            ...(inThread ? { reply_in_thread: true } : {}),
            cot_hidden: hidden === true,
            enable_badge: enableBadge === true,
            update_feed_rank: updateFeedRank === true,
          },
        ),
      readyDelays(this),
    );
    const cotId = json?.data?.cot_id;
    const messageId = json?.data?.message_id;
    if (!cotId || !messageId) {
      throw new FeishuApiError('message_cot create returned no cot_id/message_id', { code: 'bad_response' });
    }
    return { cotId: String(cotId), messageId: String(messageId) };
  },
  /**
   * Append an ordered batch of AG-UI events to a native `message_cot` stream.
   *
   * @param {{cotId: string, messageId: string, events: Array<{event_type: string, content: string, timestamp: string}>}} input
   */
  async writeMessageCot(this: any, { cotId, messageId, events }: any) {
    if (!cotId || !messageId) throw new FeishuApiError('missing cot handle', { code: 'bad_request' });
    if (!Array.isArray(events) || events.length === 0) return;
    await this.request('PUT', '/open-apis/im/v1/message_cot', {
      cot_id: cotId,
      message_id: messageId,
      events,
    });
  },
  /**
   * Finalize and lock a native `message_cot` stream (`done` | `error` | `timeout`).
   *
   * @param {{cotId: string, messageId: string, reason?: 'done' | 'error' | 'timeout'}} input
   */
  async completeMessageCot(this: any, { cotId, messageId, reason = 'done' }: any) {
    if (!cotId || !messageId) throw new FeishuApiError('missing cot handle', { code: 'bad_request' });
    await this.request(
      'POST',
      `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(cotId)}?message_id=${encodeURIComponent(messageId)}&reason=${encodeURIComponent(reason)}`,
      {},
    );
  },
};
