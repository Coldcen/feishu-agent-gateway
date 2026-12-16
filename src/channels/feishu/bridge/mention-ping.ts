/**
 * Body of the mention ping, after the real @.
 *
 * The card already says the substance. This sentence only marks the Feishu @ event: there is
 * something above to look at. It is a notice for people and for other engines, not a new task.
 * This gateway's own bots still collapse it and read the quoted card as 「请结合引用内容继续处理」.
 */
export const PING_MENTION_TEXT = '上面有内容需要你看一下';

/**
 * Bodies earlier builds put in the same ping. Empty is the bare-@ form; the sentence is what the
 * running build still sends. Inbound treats both as this @ event.
 */
const EARLIER_PING_MENTION_TEXT = new Set(['', '上面的回复提到了你']);

/** True when the text left after mention tokens is this ping and not some other message. */
export function isMentionPingText(text: string): boolean {
  const rest = String(text ?? '').trim();
  return rest === PING_MENTION_TEXT || EARLIER_PING_MENTION_TEXT.has(rest);
}

const MENTION_ALL = new Set(['所有人', '全体成员', 'all', 'everyone', 'here']);
const MAX_MENTION_CHARS = 32;
const MENTION_STOP = /[\s,，。.、;；:：!！?？()（）\[\]【】<>《》"'“”‘’`*_~|/\\@]/;

/** The longest request line carried into an @ message; the card above holds the rest. */
const MAX_PING_LINE_CHARS = 300;

/**
 * Group an answer's @-mentions by the line they sit on, so each @ message says what is asked of whom.
 *
 * The model is told to write a request to a colleague as its own line: 「@多啦C梦 场景三修好了，请复测」.
 * A line that opens with the @ is a request: with the `@名字` tokens taken out (Feishu puts the real @
 * in front) it becomes the body of the @ message, which quotes the reply card. A name in the middle of
 * a sentence, a line of names only, and anyone no request line covers get {@link PING_MENTION_TEXT}.
 * Code is never a request.
 *
 * @param rawText The model's answer, before mention resolution.
 * @param resolve Name → open_id, the same resolver the card uses.
 * @returns One entry per message to send, in answer order; ids are unique across entries.
 */
export function mentionRequests(
  rawText: string,
  resolve: (name: string) => string | undefined,
): Array<{ text: string; ids: string[] }> {
  const source = String(rawText ?? '').replace(/```[\s\S]*?```/g, '\n');
  const out: Array<{ text: string; ids: string[] }> = [];
  const seen = new Set<string>();
  const bare: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    if (!rawLine.includes('@')) continue;
    const line = rawLine.replace(/`[^`\n]*`/g, (code) => code.replace(/@/g, '＠'));
    const ids: string[] = [];
    let rest = line;
    let i = 0;
    while (i < line.length) {
      const at = line.indexOf('@', i);
      if (at < 0) break;
      i = at + 1;
      if (at > 0 && /[A-Za-z0-9._%+-]/.test(line[at - 1])) continue;
      let end = i;
      while (end < line.length && end - i < MAX_MENTION_CHARS && !MENTION_STOP.test(line[end])) end += 1;
      for (let length = end - i; length > 0; length -= 1) {
        const name = line.slice(i, i + length);
        if (MENTION_ALL.has(name.toLowerCase())) break;
        const id = resolve(name);
        if (typeof id === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(id)) {
          if (!ids.includes(id)) ids.push(id);
          rest = rest.replace(`@${name}`, ' ');
          i += length;
          break;
        }
      }
    }
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length === 0) continue;
    for (const id of fresh) seen.add(id);
    // Only a line addressed to someone (it opens with the @, after list or quote markers) is a request.
    // A name in the middle of a sentence (「请 @张三 看一下」) reads wrong with the name taken out.
    if (!/^[\s>*#-]*(?:\d+[.)、]\s*)?@/.test(line)) {
      bare.push(...fresh);
      continue;
    }
    const text = rest
      .replace(/＠/g, '@')
      .replace(/^[\s>*#-]+/, '')
      .replace(/^[，,:：、\s]+/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    // A line that is only names (resolved or not) or punctuation around them carries no request.
    const words = text.replace(/(^|[^A-Za-z0-9._%+-])@[^\s,，。.、;；:：!！?？]+/g, '$1');
    if (!text || !/[\p{L}\p{N}]/u.test(words)) {
      bare.push(...fresh);
      continue;
    }
    out.push({ text: text.length > MAX_PING_LINE_CHARS ? `${text.slice(0, MAX_PING_LINE_CHARS)}…` : text, ids: fresh });
  }
  if (bare.length > 0) out.push({ text: PING_MENTION_TEXT, ids: bare });
  return out;
}

/** How many people one Feishu text message @-mentions. Further people go out as another reply. */
export const MENTION_PING_BATCH = 20;


/**
 * `@姓名` still sitting in prose after mention resolution.
 *
 * Code fences, inline code, and addresses (`a@b.com`) are not names. What remains is a token the
 * roster did not resolve to exactly one member.
 */
export function unresolvedProseMentions(text: unknown): string[] {
  const source = String(text ?? '');
  if (!source.includes('@')) return [];
  const stripped = source
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/<at id=ou_[A-Za-z0-9_-]+><\/at>/g, ' ');
  const found: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < stripped.length) {
    const at = stripped.indexOf('@', i);
    if (at < 0) break;
    i = at + 1;
    if (at > 0 && /[A-Za-z0-9._%+-]/.test(stripped[at - 1])) continue;
    let end = i;
    while (end < stripped.length && end - i < MAX_MENTION_CHARS && !MENTION_STOP.test(stripped[end])) end += 1;
    const name = stripped.slice(i, end);
    if (!name || MENTION_ALL.has(name.toLowerCase())) continue;
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
    i = end;
  }
  return found;
}
