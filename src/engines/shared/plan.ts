/**
 * Plan-mode chat helpers shared by engines (`src/engines/shared/plan.ts`).
 *
 * Reading a typed approval such as 「同意，开始执行」, building the prompt that executes an approved plan,
 * and naming plan files. Cursor, Kiro and DSH all use them.
 *
 * @module src/engines/shared/plan
 */

export function sanitizePlanFileSlug(title?: string): string {
  const cleaned = String(title || '执行计划')
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || 'plan';
}

export function parsePlanChatDecision(rawText?: string): { approved: boolean; customNote: string } {
  const text = String(rawText ?? '').trim();
  if (!text) return { approved: false, customNote: '' };
  if (
    /(?:不同意|不批准|先别|不要|别执行|暂停|等等|不对|不行|再改|修改|调整|换个|换一种|去掉|删掉|加上|补充一下计划|重新规划)/.test(
      text,
    ) &&
    !/^(?:同意|批准|确认|按(?:照)?(?:这个|此|上述)?计划执行)/.test(text)
  ) {
    return { approved: false, customNote: '' };
  }
  const exactMatch =
    /^(?:同意|批准|确认|通过|可以|好的?|行|没问题|开始|执行|开干|动手|ok|okay|yes|lgtm|approved?|start|go)(?:[，,。.！!、~\s]*(?:并)?(?:按(?:照)?(?:这个|此|上述|刚才的)?计划)?(?:开始|立即|直接)?(?:执行|实施|落地|实现|开发|动手|写代码|修改代码)?(?:吧|了|即可|就行|哈|呀)?)*[。.！!~]*$/i.test(
      text,
    );
  if (exactMatch) {
    return { approved: true, customNote: '' };
  }
  const prefixMatch =
    /^(?:(?:同意|批准|确认)(?:并(?:开始)?执行|计划)?|(?:请|现在|直接|开始|立即)?(?:按(?:照)?(?:这个|此|上述|刚才的)?计划)(?:开始)?(?:执行|实施|落地|实现|开发)|(?:开始|立即|直接)(?:执行|实施|落地)(?:该|这个|此)?计划)(?:[，,。.！!：:\s]+([\s\S]*))?$/i.exec(
      text,
    );
  if (prefixMatch) {
    return { approved: true, customNote: (prefixMatch[1] ?? '').trim() };
  }
  return { approved: false, customNote: '' };
}

export function buildPlanExecutionPrompt(plan: Record<string, any>): string {
  const lines: string[] = [
    `用户已批准计划「${plan.name || '执行计划'}」${plan.filePath ? `（计划文件：${plan.filePath}）` : ''}。现在已切换至 Agent 执行模式，请严格按照该计划逐步落地实施代码修改，并在执行过程中实时更新 todo 状态。`,
  ];
  if (plan.customNote) {
    lines.push(`\n用户补充要求：${plan.customNote}`);
  }
  if (plan.markdown) {
    lines.push(`\n<approved-plan>\n${plan.markdown.trim()}\n</approved-plan>`);
  }
  return lines.join('\n');
}

export function buildPlanFollowUpPrompt(userText?: string, pendingPlan?: Record<string, any>): string {
  const clean = String(userText ?? '').trim();
  if (!pendingPlan?.filePath) return clean;
  return [
    clean,
    `\n[系统提示：当前处于 Plan 模式，已存在计划文档 \`${pendingPlan.fileName || 'plan.md'}\`（标题：「${pendingPlan.name || '执行计划'}」）。如果存在需要向用户澄清或确认的问题，请优先调用 AskQuestion 工具向用户提问；如果用户的消息需要修改、调整或补充计划内容，请调用 create_plan 工具提交更新后的完整计划（在回复正文中仅需简要说明修改要点，不要在正文中重复输出整篇计划全文）；如果用户只是提问或讨论，请直接简要回答。]`,
  ]
    .filter(Boolean)
    .join('\n');
}
