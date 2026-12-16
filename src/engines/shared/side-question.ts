/**
 * `/btw`: a side question answered beside the running conversation (`src/engines/shared/side-question.ts`).
 *
 * The question must not interrupt the main turn, must not appear in its history, and must not wait for
 * it. No engine runs Claude Code's own `/btw` over ACP (`claude -p "/btw …"` answers "isn't available in
 * this environment"), so every engine answers through a session of its own, by the best route it has:
 *
 *  - **`native`**: Claude Code's SDK answers side questions itself (`askSideQuestion`, no tools, full
 *    context). The bundled adapter does not expose it, so `bin/claude-acp-side.mjs` adds one request,
 *    `_session/side_question`, to the adapter it wraps.
 *  - **`fork`**: `session/fork` copies the conversation into a new adapter session, the question is a
 *    prompt there, and the fork is deleted. Codex and Kiro fork a session mid-turn without disturbing it
 *    (checked against codex-acp 2.3.0 and kiro-cli 2.37.1).
 *  - **`fresh`**: a new session that is handed the last exchanges as text. Cursor and the DSH ACP
 *    profile have no fork.
 *
 * The side session's frames never reach the Feishu stream: every update for it is claimed here before
 * the engine's own handler sees it, and its permission requests are refused, which keeps it read-only.
 *
 * @module src/engines/shared/side-question
 */

/**
 * The part of `AcpClient` a side session uses. Declared here rather than imported: the client imports
 * this module to claim side-session traffic, and the audit counts a type-only import as a cycle too.
 */
export interface SideClient {
  agentCapabilities?: any;
  request(method: string, params?: any, timeoutMs?: number, signal?: AbortSignal): Promise<any>;
  sessionPrompt(params: { sessionId: string; prompt: any[]; signal?: AbortSignal }, timeoutMs?: number): Promise<any>;
  sessionClose(params: { sessionId: string }): Promise<any>;
}

/** How long a side question may take before the reader is told it gave up. */
export const SIDE_QUESTION_TIMEOUT_MS = 3 * 60_000;

/**
 * What the side session is told before the question: answer from context, change nothing.
 *
 * **It has to name the unfinished work.** A fork copies the conversation as it is, a turn in progress
 * included, and Kiro's fork model read the copied half-turn as its job and went on with it (a counting
 * task kept counting instead of answering, kiro-cli 2.37.1). Saying outright that the work belongs
 * elsewhere and is not to be continued is what made it answer.
 */
const SIDE_QUESTION_PREAMBLE =
  '【旁路提问 /btw】上面未完成的任务正在另一处继续执行，与你无关：不要继续它、不要复述它、也不要回答其中待回答的问题。' +
  '现在只回答下面这一个问题，根据已有上下文简短作答，不要调用任何会修改文件或执行命令的工具。问题：';

/** How many recent exchanges a `fresh` side session is handed. */
const FRESH_CONTEXT_EXCHANGES = 6;
/** Characters of each exchange kept in that summary. */
const FRESH_CONTEXT_CHARS = 1_200;

export interface SideAnswer {
  answer: string;
  route: 'native' | 'fork' | 'fresh';
}

/**
 * Side sessions in flight, by adapter session id, so an engine's update and permission handlers can
 * claim their traffic. One registry per process: ids are adapter-unique.
 */
const SIDE_SESSIONS = new Map<string, { text: string }>();

/** Whether this adapter session id is a side session; claims its update when it is one. */
export function claimSideUpdate(rawSessionId: unknown, update: any): boolean {
  const entry = rawSessionId ? SIDE_SESSIONS.get(String(rawSessionId)) : undefined;
  if (!entry) return false;
  if (update?.sessionUpdate === 'agent_message_chunk') {
    const text = update?.content?.text ?? update?.text;
    if (typeof text === 'string') entry.text += text;
  }
  return true;
}

/** Whether a permission request belongs to a side session. Such a request is always refused. */
export function isSideSession(rawSessionId: unknown): boolean {
  return Boolean(rawSessionId && SIDE_SESSIONS.has(String(rawSessionId)));
}

/** A recent-history summary for a `fresh` side session, from the engine's event log. */
export function recentExchangesText(events: any[] | undefined): string {
  const lines: string[] = [];
  for (const event of Array.isArray(events) ? events : []) {
    const role = event?.type === 'user/message' ? '用户' : event?.type === 'assistant/message' ? '助手' : '';
    if (!role) continue;
    const content = event?.data?.message?.content ?? event?.data?.content;
    const text = (Array.isArray(content) ? content : [])
      .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
      .trim();
    if (text) lines.push(`${role}：${text.length > FRESH_CONTEXT_CHARS ? `${text.slice(0, FRESH_CONTEXT_CHARS)}…` : text}`);
  }
  return lines.slice(-FRESH_CONTEXT_EXCHANGES * 2).join('\n\n');
}

/**
 * Run one prompt in an adapter session that exists only for this question, and return its answer.
 *
 * The session is deleted (or at least closed) afterwards, whatever happened, so a side question leaves
 * no session behind in the engine's own history.
 */
export async function askInSideSession(
  client: SideClient,
  {
    open,
    question,
    context,
    signal,
  }: {
    open: () => Promise<string>;
    question: string;
    context?: string;
    signal?: AbortSignal;
  },
): Promise<string> {
  const rawId = String(await open());
  if (!rawId) throw new Error('引擎没有返回旁路会话');
  const entry = { text: '' };
  SIDE_SESSIONS.set(rawId, entry);
  try {
    const intro = context ? `以下是当前对话最近的内容，供参考：\n\n${context}\n\n---\n\n` : '';
    await client.sessionPrompt(
      { sessionId: rawId, prompt: [{ type: 'text', text: `${intro}${SIDE_QUESTION_PREAMBLE}${question}` }], signal },
      SIDE_QUESTION_TIMEOUT_MS,
    );
    // Kiro's model appends `[STEERING steer-…: …]` after a turn that took a steer, and a fork copies
    // the turn with it; the note is about the main conversation, not this answer.
    return entry.text.replace(/\n*\[STEERING steer-[^\]]*\]?\s*$/u, '').trim();
  } finally {
    SIDE_SESSIONS.delete(rawId);
    void deleteSideSession(client, rawId);
  }
}

async function deleteSideSession(client: SideClient, rawId: string): Promise<void> {
  const caps = client.agentCapabilities?.sessionCapabilities ?? {};
  try {
    if (caps.delete) {
      await client.request('session/delete', { sessionId: rawId }, 10_000);
      return;
    }
  } catch {
    // Fall back to closing it.
  }
  if (caps.close) await client.sessionClose({ sessionId: rawId }).catch(() => {});
}

/** Whether this adapter can copy a session into a new one. */
export function canFork(client: SideClient | undefined): boolean {
  return Boolean(client?.agentCapabilities?.sessionCapabilities?.fork);
}
