/**
 * Cursor Plan Mode Markdown Formatting Helpers (`src/engines/cursor/plan.ts`).
 *
 * @module src/engines/cursor/plan
 */

export { sanitizePlanFileSlug, parsePlanChatDecision, buildPlanExecutionPrompt, buildPlanFollowUpPrompt } from '../shared/plan.js';

export function normalizePlanTodos(rawTodos?: any[]): Array<{ id: string; content: string; status: string }> {
  if (!Array.isArray(rawTodos)) return [];
  return rawTodos
    .map((entry, idx) => {
      const content = String(entry?.content ?? entry?.title ?? entry?.text ?? entry?.id ?? '').trim();
      if (!content) return null;
      const status =
        typeof entry?.status === 'number'
          ? ({ 1: 'pending', 2: 'in_progress', 3: 'completed', 4: 'cancelled' }[entry.status as 1 | 2 | 3 | 4] ??
            'pending')
          : String(entry?.status ?? 'pending').toLowerCase();
      return {
        id: String(entry?.id ?? `step-${idx + 1}`),
        content,
        status,
      };
    })
    .filter(Boolean) as Array<{ id: string; content: string; status: string }>;
}

export function formatCursorPlanMarkdown(payload?: Record<string, any>): string {
  const name = String(payload?.name || '执行计划').trim() || '执行计划';
  const overview = String(payload?.overview || '').trim();
  const planBody = String(payload?.plan || '').trim();
  const todos = normalizePlanTodos(payload?.todos);
  const phases = Array.isArray(payload?.phases) ? payload.phases : [];

  const sections: string[] = [];
  const startsWithHeading = /^#\s+/.test(planBody);
  if (!startsWithHeading) {
    sections.push(`# ${name}`);
  }
  if (overview && !planBody.includes(overview)) {
    sections.push(`> ${overview.replace(/\r?\n/g, '\n> ')}`);
  }
  if (phases.length > 0 && !/##\s+/.test(planBody)) {
    const phaseLines: string[] = ['## 阶段与步骤'];
    for (const phase of phases) {
      if (phase?.name) phaseLines.push(`### ${String(phase.name).trim()}`);
      for (const todo of normalizePlanTodos(phase?.todos)) {
        const mark = todo.status === 'completed' ? 'x' : ' ';
        phaseLines.push(`- [${mark}] ${todo.content}`);
      }
    }
    sections.push(phaseLines.join('\n'));
  } else if (todos.length > 0 && !/^\s*-\s*\[[ xX]\]/m.test(planBody)) {
    const todoLines: string[] = [
      '## 实施步骤清单',
      ...todos.map((todo) => `- [${todo.status === 'completed' ? 'x' : ' '}] ${todo.content}`),
    ];
    sections.push(todoLines.join('\n'));
  }
  if (planBody) {
    sections.push(planBody);
  }
  return `${sections.join('\n\n').trim()}\n`;
}

export function isPlanMarkdownDuplicate(text?: string, planArtifact?: Record<string, any>): boolean {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;
  if (planArtifact?.synthesizedFromReply) return false;
  const md = String(planArtifact?.markdown ?? '').trim();
  if (md && (trimmed === md || (md.includes(trimmed) && trimmed.length >= 30))) return true;
  return false;
}

const PLAN_CARD_BODY_MAX_CHARS = 3_600;

function extractPlanBodyForCard(planArtifact?: Record<string, any>, cleanReply = ''): string {
  const rawBody = String(planArtifact?.planBody || planArtifact?.markdown || '').trim();
  const todos = Array.isArray(planArtifact?.todos) ? planArtifact.todos : [];
  let body = rawBody.replace(/^#\s+[^\r\n]+\r?\n*/, '').trim();
  if (cleanReply && body && cleanReply.includes(body)) {
    return '';
  }
  if (!body && todos.length > 0) {
    body = todos
      .map((todo: any, idx: number) => `${idx + 1}. ${String(todo?.content ?? todo?.id ?? '').trim()}`)
      .filter(Boolean)
      .join('\n');
  }
  if (!body) return '';
  if (body.length > PLAN_CARD_BODY_MAX_CHARS) {
    let cut = body.slice(0, PLAN_CARD_BODY_MAX_CHARS);
    const lastNewline = cut.lastIndexOf('\n');
    if (lastNewline > PLAN_CARD_BODY_MAX_CHARS * 0.7) {
      cut = cut.slice(0, lastNewline);
    }
    return `${cut.trim()}\n\n> _（计划篇幅较长，其余章节已省略，可点击下方按钮获取完整 \`.plan.md\` 文档）_`;
  }
  return body;
}

export function formatPlanCardSummary(
  planArtifact?: Record<string, any>,
  { updated = false, modelReply = '' }: { updated?: boolean; modelReply?: string } = {},
): string {
  const name = String(planArtifact?.name || '执行计划').trim() || '执行计划';
  const fileName = String(planArtifact?.fileName || 'plan.md').trim();
  const overview = String(planArtifact?.overview || '').trim();
  const todos = Array.isArray(planArtifact?.todos) ? planArtifact.todos : [];
  const verb = updated ? '已更新' : '已生成';
  const stepSuffix = todos.length > 0 ? `，共 ${todos.length} 个步骤` : '';

  const lines: string[] = [];
  const cleanReply = String(modelReply || '').trim();
  if (cleanReply) {
    lines.push(cleanReply);
    lines.push('');
  }
  lines.push(`${verb}计划「**${name}**」（文档：\`${fileName}\`${stepSuffix}）。`);
  const cardPlanBody = extractPlanBodyForCard(planArtifact, cleanReply);
  if (overview && !cleanReply.includes(overview) && !cardPlanBody.includes(overview)) {
    lines.push(`\n> ${overview.replace(/\r?\n/g, '\n> ')}`);
  }
  if (cardPlanBody) {
    lines.push(`\n${cardPlanBody}`);
  }
  lines.push(
    '\n---\n完整计划已写入 `.plan.md` 文档，可点击下方按钮发送文档或开始执行计划，也可继续发消息修改计划。',
  );
  return lines.join('\n').trim();
}
