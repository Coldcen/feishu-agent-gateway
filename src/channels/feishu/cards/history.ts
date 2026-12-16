/**
 * Manual session history summary card (`/history` and the 「历史」 chip on session rows).
 *
 * Shows the latest N turns persisted on disk (e.g. Codex `thread_history_1.sqlite`) without
 * auto-spamming the chat whenever a session is switched or updated on Desktop.
 *
 * @module src/channels/feishu/cards/history
 */

import { ACTION_SESSION, SESSION_HISTORY, withNonce } from './design/actions.js';
import { formatWhen, shortenPath } from './design/format.js';
import {
  callbackChip,
  chipRow,
  escapeInline,
  faint,
  ink,
  md,
  muted,
  panel,
  truncatePlainText,
} from './design/primitives.js';
import { themedCard } from './design/shell.js';
import { menuBackChip, panelCloseChip, scopeOf } from './picker/shared.js';

function cleanExcerpt(text: string, maxChars: number): string {
  const singleLine = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!singleLine) return '';
  return escapeInline(truncatePlainText(singleLine, maxChars));
}

export function sessionHistoryCard({
  title,
  sessionId,
  cwd,
  turns = [],
  totalTurns = 0,
  limit = 5,
  scope,
}: {
  title?: string;
  sessionId: string;
  cwd?: string;
  turns?: Array<{
    turnId: string;
    status?: string;
    startedAt?: number;
    completedAt?: number;
    userText?: string;
    assistantText?: string;
  }>;
  totalTurns?: number;
  limit?: number;
  scope?: any;
}) {
  const heading = title ? escapeInline(truncatePlainText(title, 36)) : '会话历史';
  const metaParts: string[] = [];
  if (cwd) metaParts.push(escapeInline(shortenPath(cwd)));
  if (totalTurns > 0) metaParts.push(`共 ${totalTurns} 轮，当前展示最近 ${turns.length} 轮`);

  const body: any[] = [];
  if (metaParts.length > 0) {
    body.push(md(muted(metaParts.join(' · ')), { size: 'notation' }));
  }

  if (turns.length === 0) {
    body.push(
      panel([
        md(faint('暂无可展示的落盘历史回合（可能尚未开始对话，或当前引擎暂不支持本地历史摘要）。'), {
          size: 'notation',
        }),
      ]),
    );
  } else {
    const startIndex = Math.max(1, totalTurns - turns.length + 1);
    const maxUserChars = limit > 6 ? 120 : 180;
    const maxAssistantChars = limit > 6 ? 180 : 280;

    turns.forEach((turn, idx) => {
      const roundNo = startIndex + idx;
      const when = formatWhen(turn.completedAt || turn.startedAt);
      const statusSuffix =
        turn.status && turn.status !== 'completed' ? ` · ${escapeInline(turn.status)}` : '';
      const header = `**#${roundNo}**${when ? ` ${faint(when)}` : ''}${statusSuffix ? faint(statusSuffix) : ''}`;
      const userLine = cleanExcerpt(turn.userText || '', maxUserChars);
      const assistantLine = cleanExcerpt(turn.assistantText || '', maxAssistantChars);

      const lines = [header];
      if (userLine) lines.push(`${muted('问：')}${ink(userLine)}`);
      if (assistantLine) lines.push(`${muted('答：')}${assistantLine}`);
      if (!userLine && !assistantLine) lines.push(faint('（本轮无文本内容）'));
      body.push(panel([md(lines.join('\n'), { size: 'notation' })]));
    });
  }

  const controls = [
    callbackChip(
      '最近 5 轮',
      withNonce({
        action: ACTION_SESSION,
        op: SESSION_HISTORY,
        ...scopeOf(scope),
        sid: sessionId,
        n: 5,
      }),
      { type: limit === 5 ? 'primary_text' : 'text' },
    ),
    callbackChip(
      '最近 10 轮',
      withNonce({
        action: ACTION_SESSION,
        op: SESSION_HISTORY,
        ...scopeOf(scope),
        sid: sessionId,
        n: 10,
      }),
      { type: limit === 10 ? 'primary_text' : 'text' },
    ),
    callbackChip(
      '刷新',
      withNonce({
        action: ACTION_SESSION,
        op: SESSION_HISTORY,
        ...scopeOf(scope),
        sid: sessionId,
        n: limit,
      }),
    ),
  ];

  body.push(chipRow(controls));

  return themedCard({
    pill: { text: 'HISTORY', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    title: `历史摘要 · ${heading}`,
    subtitle: '仅按需查看，不自动刷屏',
    elements: body,
  });
}
