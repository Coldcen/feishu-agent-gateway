/**
 * Heuristics for distinguishing brief pre-tool chatter ("我先查看一下配置文件…")
 * from substantial structured deliverable prose (an architecture summary, implementation report,
 * or multi-section answer emitted before a final verification/cleanup tool call).
 *
 * When an agent streams a full deliverable report and then runs one last verification tool
 * (e.g. checking background test output or git status), treating that report as disposable
 * pre-tool chatter wipes it from the answer card and replaces the whole turn's reply with a
 * two-line epilogue. Locking substantial prose preserves it on the answer card across the tool.
 *
 * @module src/shared/prose
 */

const DELIVERABLE_MIN_CHARS = 520;
const STRUCTURED_PROSE_MIN_CHARS = 110;

/**
 * Return `true` when `raw` looks like user-facing deliverable content that must stay on the
 * answer card rather than being demoted into transient pre-tool narration.
 */
function isSubstantialDeliverableProse(raw: unknown): boolean {
  const text = String(raw ?? '').trim();
  if (text.length < STRUCTURED_PROSE_MIN_CHARS) return false;
  if (text.length >= DELIVERABLE_MIN_CHARS) return true;

  const hasHeading = /(?:^|\n)#{1,4}\s+\S/.test(text);
  const listOrTableLines = text
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:[-*+]\s+\S|\d+[.)、]\s+\S|\|.+\|)/.test(line)).length;
  if (hasHeading && listOrTableLines >= 2) return true;
  if (hasHeading && text.length >= 220) return true;
  return listOrTableLines >= 4 && text.length >= 180;
}

/**
 * Longest single paragraph still treated as pre-tool narration.
 *
 * A model working through a task routinely says two or three sentences before each call: what it
 * found, what it decided, what it does next ("!50 is merged. Starting the change on a new branch…",
 * "I kept the file minimal: … Updating the tests next."). That is the work log, and on 2026-11-23 a
 * nine-minute Claude turn put six of them, 64 to 230 characters each, at the top of the answer body
 * ahead of the actual reply. A paragraph this short with no structure stays in the thinking chain.
 *
 * Measured in display columns (a CJK character counts two), so the limit means the same amount of
 * text in Chinese and English: about 160 Chinese characters or 320 Latin ones.
 */
const NARRATION_MAX_COLUMNS = 320;

/** Display columns of `text`: two for a CJK or full-width character, one for anything else. */
function displayColumns(text: string): number {
  let columns = 0;
  for (const char of text) columns += /[\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(char) ? 2 : 1;
  return columns;
}

/**
 * Phrases that mark a short paragraph as a conclusion rather than a step in the work.
 *
 * Only words that state an outcome. Connectives such as 所以 / 因此 / 说明 / 注意 / 下一步 are just as
 * common in narration ("所以我再查一下路由。") and kept it in the body, as were `done` / `fixed` /
 * `completed`, which match inside "abandoned" or "prefixed". English words are matched whole.
 */
const REPLY_MARKER =
  /(?:结论|总结|综上|结果(?:是|为|如下|：|:)|(?:已|已经)(?:完成|修复|定位|确认|处理|解决)|问题(?:是|在|出|定位|源于|在于)|建议|风险|\b(?:summary|conclusion|as a result|root cause)\b)/iu;

/**
 * Return `true` when `raw` reads like a real intermediate reply — a report, a structured answer, a
 * stated conclusion — that must stay in the answer body even though more tools follow.
 *
 * Both ACP SDKs (`claude-agent-acp`, `codex-acp`) stream all assistant text as `agent_message_chunk`,
 * so the protocol cannot tell a reply from narration and this shape test does. Content-shaped text
 * (several lines, Markdown structure, a code fence, a long paragraph) and an explicit conclusion stay
 * in the body. Everything else, including multi-sentence "what I found, what I do next" paragraphs,
 * is the work log and folds into the thinking chain; the turn's last step is the answer either way.
 *
 * @module src/shared/prose
 */
export function isIntermediateReplyProse(raw: unknown): boolean {
  const text = String(raw ?? '').trim();
  if (!text) return false;
  if (isSubstantialDeliverableProse(text)) return true;
  // Anything shaped like content: multiple lines, Markdown structure, a code fence, real length.
  if (text.includes('\n')) return true;
  if (/```|(?:^|\n)\s*(?:#{1,6}\s+\S|[-*+]\s+\S|\d+[.)、]\s+\S|\|.+\||>\s+\S)/.test(text)) return true;
  if (displayColumns(text) >= NARRATION_MAX_COLUMNS) return true;
  return REPLY_MARKER.test(text);
}
