/**
 * ACP Tool Call & Result Normalizers (`src/engines/acp/tool-normalizer.ts`).
 *
 * Translates heterogeneous ACP `tool_call` and `tool_call_update` payloads across
 * DeepSeek Harness, Cursor, Claude Code, Kiro, and Codex into the unified Cordis tool vocabulary.
 *
 * @module src/engines/acp/tool-normalizer
 */

const TODO_STATUS_BY_NUMBER = {
  1: 'pending',
  2: 'in_progress',
  3: 'completed',
  4: 'cancelled',
};

const TOOL_NAME_MAP = {
  read: 'read',
  fs_read: 'read',
  read_file: 'read',
  readtextfile: 'read',
  'fs/read_text_file': 'read',
  notebookread: 'read',
  notebook_read: 'read',
  write: 'write',
  fs_write: 'write',
  write_file: 'write',
  writetextfile: 'write',
  'fs/write_text_file': 'write',
  edit: 'edit',
  strreplace: 'edit',
  str_replace: 'edit',
  multi_edit: 'multi_edit',
  multiedit: 'multi_edit',
  notebookedit: 'notebook_edit',
  notebook_edit: 'notebook_edit',
  edit_notebook: 'notebook_edit',
  delete: 'delete',
  delete_file: 'delete',
  shell: 'bash',
  shell_command: 'bash',
  local_shell: 'bash',
  exec: 'bash',
  apply_patch: 'edit',
  update_plan: 'todo_write',
  bash: 'bash',
  execute_bash: 'bash',
  execute_command: 'bash',
  'terminal/create': 'bash',
  powershell: 'pwsh',
  pwsh: 'pwsh',
  exec_command: 'exec_command',
  glob: 'glob',
  file_search: 'glob',
  grep: 'grep',
  grep_search: 'grep',
  search_files: 'grep',
  ls: 'list_dir',
  list_dir: 'list_dir',
  list_files: 'list_dir',
  websearch: 'web_search',
  web_search: 'web_search',
  remote_web_search: 'web_search',
  webfetch: 'web_fetch',
  web_fetch: 'web_fetch',
  fetch: 'web_fetch',
  todowrite: 'todo_write',
  todo_write: 'todo_write',
  update_todos: 'todo_write',
  taskcreate: 'todo_write',
  taskupdate: 'todo_write',
  tasklist: 'todo_write',
  askquestion: 'ask_user_question',
  ask_question: 'ask_user_question',
  askuserquestion: 'ask_user_question',
  ask_user_question: 'ask_user_question',
  request_user_input: 'ask_user_question',
  createplan: 'exit_plan_mode',
  create_plan: 'exit_plan_mode',
  exitplanmode: 'exit_plan_mode',
  exit_plan_mode: 'exit_plan_mode',
  enterplanmode: 'switch_mode',
  enter_plan_mode: 'switch_mode',
  switchmode: 'switch_mode',
  switch_mode: 'switch_mode',
  agent: 'subagent',
  task: 'subagent',
  subagent: 'subagent',
  subagent_fork: 'subagent_fork',
  spawn_agent: 'subagent',
  send_input: 'subagent',
  wait: 'wait_subagents',
  close_agent: 'close_subagents',
  use_subagent: 'subagent',
  invoke_subagent: 'subagent',
  generateimage: 'generate_image',
  generate_image: 'generate_image',
  skill: 'skill',
  skills: 'skills',
  read_image: 'read_image',
  view_image: 'read_image',
  lsp: 'lsp',
  code: 'lsp',
  readlints: 'lsp',
  read_lints: 'lsp',
  knowledge: 'knowledge',
  semsearch: 'knowledge',
  sem_search: 'knowledge',
  semantic_search: 'knowledge',
  codebase_search: 'knowledge',
  introspect: 'introspect',
  toolsearch: 'introspect',
  tool_search: 'introspect',
  bashoutput: 'job_output',
  bash_output: 'job_output',
  killbash: 'job_kill',
  kill_bash: 'job_kill',
  taskstop: 'job_kill',
};

/**
 * Extract a normalized tool name and arguments from an ACP `tool_call` update or permission payload.
 *
 * @param {Record<string, any>} toolCall
 * @returns {{ callId: string, name: string, args: Record<string, any> }}
 */
export function normalizeAcpToolCall(toolCall: any = {}) {
  const callId = String(toolCall.toolCallId ?? toolCall.id ?? `call_${Date.now()}`);
  let rawInput: Record<string, any> = {};
  if (toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)) {
    rawInput = toolCall.rawInput;
  } else if (typeof toolCall.rawInput === 'string' && toolCall.rawInput.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(toolCall.rawInput);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawInput = parsed;
      }
    } catch {
      // Ignore malformed rawInput string
    }
  }
  const kind = String(toolCall.kind ?? '').toLowerCase();
  const title = String(toolCall.title ?? '').trim();

  const claudeToolName = String(toolCall?._meta?.claudeCode?.toolName ?? '').trim();
  const codexToolName = String(toolCall?._meta?.codex?.toolName ?? '').trim();
  const qoderToolName = String(toolCall?._meta?.qoder?.toolName ?? '').trim();
  const antigravityToolName = String(toolCall?._meta?.antigravity?.toolName ?? '').trim();
  const kiroMcpIdentity = toolCall?._meta?.kiro?.mcpTool?.identity;
  const kiroMcpToolName =
    kiroMcpIdentity?.serverName && kiroMcpIdentity?.toolName
      ? `${kiroMcpIdentity.serverName}/${kiroMcpIdentity.toolName}`
      : String(kiroMcpIdentity?.toolName ?? '').trim();
  const rawName = String(
    claudeToolName ||
      kiroMcpToolName ||
      codexToolName ||
      qoderToolName ||
      antigravityToolName ||
      toolCall.name ||
      rawInput._toolName ||
      '',
  ).trim();
  const lowerRawName = rawName.toLowerCase();

  let name = TOOL_NAME_MAP[lowerRawName] || '';
  if (!name) {
    if (Array.isArray(rawInput.todos) || /^update\s+todos\b/i.test(title)) {
      name = 'todo_write';
    } else if (Array.isArray(rawInput.questions) || /^ask\s+question\b/i.test(title)) {
      name = 'ask_user_question';
    } else if (/^create\s+plan\b/i.test(title) || (rawInput.plan && rawInput.overview)) {
      name = 'exit_plan_mode';
    } else if (
      (rawInput.command === 'create' || rawInput.command === 'write') &&
      (typeof rawInput.path === 'string' || typeof rawInput.file_path === 'string')
    ) {
      name = 'write';
    } else if (
      rawInput.command === 'str_replace' &&
      (typeof rawInput.path === 'string' || typeof rawInput.file_path === 'string')
    ) {
      name = 'edit';
    } else if (kind === 'execute' || typeof rawInput.command === 'string' || /^`.+`$/.test(title)) {
      name = 'bash';
    } else if (/^delete\b|^removing\b/i.test(title) || kind === 'delete') {
      name = 'delete';
    } else if (/^write\b|^creating\b/i.test(title) || kind === 'write') {
      name = 'write';
    } else if (kind === 'edit' || /^edit\b|^updating\b|^modifying\b/i.test(title)) {
      name = 'edit';
    } else if (/^list\b/i.test(title)) {
      name = 'list_dir';
    } else if (/^find\b|^glob\b/i.test(title) || typeof rawInput.glob_pattern === 'string') {
      name = 'glob';
    } else if (/^web\s+search\b/i.test(title) || typeof rawInput.searchTerm === 'string') {
      name = 'web_search';
    } else if (kind === 'fetch' || /^(?:web\s+)?fetch\b/i.test(title) || typeof rawInput.url === 'string') {
      name = 'web_fetch';
    } else if (/^(?:search|codebase\s+search)\b/i.test(title) || typeof rawInput.query === 'string') {
      name = 'knowledge';
    } else if (/^read\s+lints\b/i.test(title)) {
      name = 'lsp';
    } else if (kind === 'search' || /^grep\b/i.test(title) || typeof rawInput.pattern === 'string') {
      name = 'grep';
    } else if (kind === 'read' || /^read\b|^reading\b/i.test(title)) {
      name = 'read';
    } else if (/^task\b/i.test(title)) {
      name = 'subagent';
    } else if (/^switch\s+mode\b/i.test(title)) {
      name = 'switch_mode';
    } else if (/^generate\s+image\b/i.test(title)) {
      name = 'generate_image';
    } else if (kind === 'think') {
      // An ACP `think` call is an internal reasoning-kind operation, not a tool the model chose.
      // Codex reports context compaction ("Compact conversation") and the auto-approval review
      // ("Guardian Review") this way; splitting on the adapter's own title gives each a stable,
      // nameable identity instead of one opaque `think` row. Anything else keeps the kind name.
      if (/^compact\s+conversation$/i.test(title)) name = 'context_compaction';
      else if (/^guardian\s+review$/i.test(title)) name = 'guardian_review';
      else name = 'think';
    } else if (rawName) {
      name = lowerRawName;
    } else {
      const cleanedFirstWord = title
        .split(/\s+/)[0]
        ?.replace(/[^a-zA-Z0-9_-]/g, '')
        ?.toLowerCase();
      name = TOOL_NAME_MAP[cleanedFirstWord] || cleanedFirstWord || kind || 'tool';
    }
  }

  // Kiro fs_write sub-commands: `create` -> `write`, `str_replace` -> `edit`
  if ((name === 'write' || name === 'edit') && typeof rawInput.command === 'string') {
    if (rawInput.command === 'create') name = 'write';
    else if (rawInput.command === 'str_replace') name = 'edit';
  }

  const args = { ...rawInput };
  delete args._toolName;
  if ((name === 'write' || name === 'edit') && (args.command === 'create' || args.command === 'str_replace')) {
    delete args.command;
  }
  if (typeof args.old_str === 'string' && args.old_string === undefined) {
    args.old_string = args.old_str;
  }
  if (typeof args.new_str === 'string' && args.new_string === undefined) {
    args.new_string = args.new_str;
  }
  if (typeof args.file_text === 'string' && args.content === undefined) {
    args.content = args.file_text;
  }

  // Kiro fs_read / batch read shapes: `operations: [{ path, start_line, end_line }]`, `paths: [...]`, `start_line` / `end_line`
  if (name === 'read') {
    if (Array.isArray(args.operations) && args.operations.length > 0) {
      const opPaths = args.operations
        .map((op: any) => (typeof op?.path === 'string' ? op.path.trim() : ''))
        .filter(Boolean);
      if (!args.file_path && !args.path && opPaths.length > 0) {
        args.file_path = opPaths[0];
        if (opPaths.length > 1 && !args.file_paths) args.file_paths = opPaths;
      }
      const firstOp = args.operations[0];
      const sLine = Number(firstOp?.start_line ?? firstOp?.startLine);
      const eLine = Number(firstOp?.end_line ?? firstOp?.endLine);
      if (Number.isFinite(sLine) && sLine > 0 && args.offset === undefined) {
        args.offset = sLine;
        if (Number.isFinite(eLine) && eLine >= sLine && args.limit === undefined) {
          args.limit = eLine - sLine + 1;
        }
      }
    }
    if (Array.isArray(args.paths) && args.paths.length > 0 && !args.file_path && !args.path) {
      const cleanPaths = args.paths.map((p: any) => String(p ?? '').trim()).filter(Boolean);
      if (cleanPaths.length > 0) {
        args.file_path = cleanPaths[0];
        if (cleanPaths.length > 1 && !args.file_paths) args.file_paths = cleanPaths;
      }
    }
    const rawStartLine = Number(args.start_line ?? args.startLine);
    const rawEndLine = Number(args.end_line ?? args.endLine);
    if (Number.isFinite(rawStartLine) && rawStartLine > 0 && args.offset === undefined) {
      args.offset = rawStartLine;
      if (Number.isFinite(rawEndLine) && rawEndLine >= rawStartLine && args.limit === undefined) {
        args.limit = rawEndLine - rawStartLine + 1;
      }
    }
  }

  // Extract file_path and diff texts from locations, diff content blocks, or rawOutput
  if (Array.isArray(toolCall.content)) {
    const diffItems = toolCall.content.filter(
      (c) => c?.type === 'diff' || c?.content?.type === 'diff' || c?.path || c?.content?.path,
    );
    if (diffItems.length > 0) {
      const first = diffItems[0];
      const diffPath = first.path ?? first?.content?.path;
      if (!args.file_path && !args.path && diffPath) {
        args.file_path = diffPath;
      }
      if (diffItems.length === 1) {
        const oldText =
          first.oldText ?? first.old_string ?? first?.content?.oldText ?? first?.content?.old_string;
        const newText =
          first.newText ?? first.new_string ?? first?.content?.newText ?? first?.content?.new_string;
        if (typeof oldText === 'string' && args.old_string === undefined && args.oldText === undefined) {
          args.old_string = oldText;
        }
        if (typeof newText === 'string' && args.new_string === undefined && args.newText === undefined) {
          args.new_string = newText;
        }
      } else if (!Array.isArray(args.edits)) {
        args.edits = diffItems
          .map((item) => {
            const editPath = item.path ?? item?.content?.path;
            return {
              ...(typeof editPath === 'string' && editPath ? { path: editPath } : {}),
              old_string:
                item.oldText ?? item.old_string ?? item?.content?.oldText ?? item?.content?.old_string ?? '',
              new_string:
                item.newText ?? item.new_string ?? item?.content?.newText ?? item?.content?.new_string ?? '',
            };
          })
          .filter((e) => e.old_string || e.new_string);
      }
    }
  }
  const rawOutput =
    toolCall.rawOutput && typeof toolCall.rawOutput === 'object' ? toolCall.rawOutput : undefined;
  if (rawOutput) {
    if (!args.file_path && !args.path && (rawOutput.file_path || rawOutput.path || rawOutput.filePath)) {
      args.file_path = rawOutput.file_path ?? rawOutput.path ?? rawOutput.filePath;
    }
    if (args.old_string === undefined && args.oldText === undefined) {
      const roOld = rawOutput.old_string ?? rawOutput.oldText;
      if (typeof roOld === 'string') args.old_string = roOld;
    }
    if (args.new_string === undefined && args.newText === undefined) {
      const roNew = rawOutput.new_string ?? rawOutput.newText;
      if (typeof roNew === 'string') args.new_string = roNew;
    }
    if (args.diff === undefined && typeof rawOutput.diff === 'string') {
      args.diff = rawOutput.diff;
    }
  }
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) {
    const firstLoc = toolCall.locations[0];
    const locPath = typeof firstLoc === 'string' ? firstLoc : firstLoc?.path;
    if (!args.file_path && !args.path && typeof locPath === 'string' && locPath.trim()) {
      args.file_path = locPath.trim();
    }
    if (name === 'read' && args.offset === undefined && typeof firstLoc === 'object' && typeof firstLoc?.line === 'number' && firstLoc.line > 0) {
      args.offset = firstLoc.line;
    }
  }

  // Extract arguments from title when rawInput omits fields (e.g. Cursor line ranges, Codex/Claude titles, permission requests)
  if (title) {
    if (name === 'read' && args.offset === undefined) {
      const rangeMatch = /\((?:lines?\s+)?(\d+)\s*-\s*(\d+)\)\s*$/i.exec(title);
      if (rangeMatch) {
        const startNum = Number(rangeMatch[1]);
        const endNum = Number(rangeMatch[2]);
        if (Number.isFinite(startNum) && startNum > 0) {
          args.offset = startNum;
          if (Number.isFinite(endNum) && endNum >= startNum && args.limit === undefined) {
            args.limit = endNum - startNum + 1;
          }
        }
      } else {
        const fromMatch = /\(from\s+line\s+(\d+)\)\s*$/i.exec(title);
        if (fromMatch) {
          const startNum = Number(fromMatch[1]);
          if (Number.isFinite(startNum) && startNum > 0) args.offset = startNum;
        }
      }
    }
    if (!args.command && name === 'bash') {
      const m = /^`([\s\S]+)`$/.exec(title);
      if (m) args.command = m[1];
    }
    if (!args.file_path && !args.path && (name === 'read' || name === 'write' || name === 'edit' || name === 'delete' || name === 'list_dir' || name === 'lsp')) {
      const tickMatch = /`([^`]+)`/.exec(title);
      if (tickMatch) {
        args.file_path = tickMatch[1];
      } else {
        const prefixMatch = /^(?:read(?:\s+lints)?|reading|write|creating|edit|updating|modifying|delete|removing|list)\s+(?:(?:file|files\s+in|the)\s+)?(.+)$/i.exec(title);
        if (prefixMatch && prefixMatch[1].trim()) {
          const cleaned = prefixMatch[1]
            .trim()
            .replace(/\s+\((?:(?:lines?\s+)?\d+\s*-\s*\d+|from\s+line\s+\d+|\+\d+\s+more)\)\s*$/i, '')
            .replace(/\s+directory's\s+contents\s*$/i, '')
            .replace(/^['"]+|['"]+$/g, '')
            .trim();
          if (cleaned && !/^(?:file|files|lints|current\s+directory's\s+contents)$/i.test(cleaned)) {
            args.file_path = cleaned;
          }
        }
      }
    }
    if (!args.url && name === 'web_fetch') {
      const urlMatch = /^(?:web\s+)?fetch:?\s+(\S+)/i.exec(title);
      if (urlMatch) args.url = urlMatch[1];
    }
    if (!args.queries && !args.query && name === 'web_search') {
      if (typeof args.searchTerm === 'string' && args.searchTerm) {
        args.queries = [args.searchTerm];
      } else {
        const searchMatch = /^web\s+search:\s*(.+)$/i.exec(title);
        if (searchMatch) args.queries = [searchMatch[1].replace(/^["']|["']$/g, '').trim()];
      }
    }
    if (!args.query && name === 'knowledge') {
      const semMatch = /^(?:codebase\s+)?search:\s*(.+)$/i.exec(title);
      if (semMatch) args.query = semMatch[1].replace(/^["']|["']$/g, '').trim();
    }
    if (!args.pattern && name === 'glob') {
      if (typeof args.glob_pattern === 'string') {
        args.pattern = args.glob_pattern;
      } else {
        const findMatch = /^find\s+(.+)$/i.exec(title);
        if (findMatch && !/^files$/i.test(findMatch[1].trim())) {
          args.pattern = findMatch[1].replace(/`/g, '').trim();
        }
      }
    }
    if (!args.pattern && name === 'grep') {
      const grepTickMatch = /^grep\s+`([^`]+)`/i.exec(title);
      const grepQuotedMatch = /\s"([^"]+)"\s*$/.exec(title);
      if (grepTickMatch) args.pattern = grepTickMatch[1];
      else if (grepQuotedMatch) args.pattern = grepQuotedMatch[1];
    }
    if (!args.description && !args.prompt && name === 'subagent') {
      const taskMatch = /^task:\s*(.+)$/i.exec(title);
      if (taskMatch) args.description = taskMatch[1].trim();
    }
  }

  if (name === 'web_search' && !args.queries && typeof args.searchTerm === 'string') {
    args.queries = [args.searchTerm];
  }
  if (name === 'glob' && !args.pattern && typeof args.glob_pattern === 'string') {
    args.pattern = args.glob_pattern;
  }

  // Normalize numeric todo status (Cursor uses 1=pending, 2=in_progress, 3=completed, 4=cancelled)
  if (Array.isArray(args.todos)) {
    args.todos = args.todos.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const rawStatus = item.status;
      const normalizedStatus =
        typeof rawStatus === 'number'
          ? (TODO_STATUS_BY_NUMBER[rawStatus] ?? 'pending')
          : String(rawStatus ?? 'pending').toLowerCase();
      return {
        ...item,
        content: String(item.content ?? item.title ?? item.text ?? ''),
        status: normalizedStatus,
      };
    });
  }

  return { callId, name, args };
}

function countChangedLines(oldRaw, newRaw) {
  const oldLines = typeof oldRaw === 'string' && oldRaw.length > 0 ? oldRaw.split(/\r?\n/) : [];
  const newLines = typeof newRaw === 'string' && newRaw.length > 0 ? newRaw.split(/\r?\n/) : [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  const midOld = oldLines.slice(start, endOld + 1);
  const midNew = newLines.slice(start, endNew + 1);
  if (midOld.length === 0 && midNew.length === 0) return { added: 0, deleted: 0 };
  if (midOld.length * midNew.length > 1600) {
    return { added: midNew.length, deleted: midOld.length };
  }
  const m = midOld.length;
  const n = midNew.length;
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] =
        midOld[i] === midNew[j]
          ? 1 + dp[i + 1][j + 1]
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lcs = dp[0][0];
  return { added: n - lcs, deleted: m - lcs };
}

/**
 * Extract result text and error flag from an ACP `tool_call_update` payload.
 *
 * @param {Record<string, any>} update
 * @returns {{ text: string, isError: boolean }}
 */
export function extractAcpToolResult(update: any = {}) {
  const status = String(update.status ?? '').toLowerCase();
  const rawOutput = update.rawOutput;
  const kiroFailureReason = String(update?._meta?.kiro?.failureReason ?? '').toLowerCase();

  let isError =
    status === 'failed' ||
    status === 'error' ||
    kiroFailureReason === 'cancelled' ||
    kiroFailureReason === 'denied' ||
    kiroFailureReason === 'error';
  const metaExitCode = update?._meta?.terminal_exit?.exit_code;
  const rawExitCode =
    rawOutput && typeof rawOutput === 'object'
      ? (rawOutput.exitCode ?? rawOutput.exit_code ?? rawOutput.return_code)
      : undefined;
  const exitCode = typeof rawExitCode === 'number' ? rawExitCode : typeof metaExitCode === 'number' ? metaExitCode : undefined;
  if (typeof exitCode === 'number' && exitCode !== 0) {
    isError = true;
  }
  if (rawOutput && typeof rawOutput === 'object') {
    if (rawOutput.error || rawOutput.rejected || rawOutput.permissionDenied) {
      isError = true;
    }
  }

  const contentBlocks = Array.isArray(update.content) ? update.content : [];
  let diffAdded = 0;
  let diffDeleted = 0;
  let hasDiffCounts = false;
  const fallbackDiffPaths: any[] = [];
  const textParts: any[] = [];

  for (const block of contentBlocks) {
    if (typeof block?.content?.text === 'string' && block.content.text) {
      textParts.push(block.content.text);
      continue;
    }
    if (typeof block?.text === 'string' && block.text) {
      textParts.push(block.text);
      continue;
    }
    const diffBlock = block?.type === 'diff' ? block : block?.content?.type === 'diff' ? block.content : undefined;
    if (diffBlock) {
      const oldText = diffBlock.oldText ?? diffBlock.old_string;
      const newText = diffBlock.newText ?? diffBlock.new_string;
      if (typeof oldText === 'string' || typeof newText === 'string') {
        const { added, deleted } = countChangedLines(oldText, newText);
        diffAdded += added;
        diffDeleted += deleted;
        hasDiffCounts = true;
      } else if (diffBlock.path) {
        fallbackDiffPaths.push(`已修改 ${diffBlock.path}`);
      }
    }
  }

  const metaTerminalChunk =
    update?._meta?.terminal_output_delta?.data ?? update?._meta?.terminal_output?.data;
  if (typeof metaTerminalChunk === 'string' && metaTerminalChunk) {
    textParts.push(metaTerminalChunk);
  }

  if (textParts.length === 0 && !hasDiffCounts && fallbackDiffPaths.length === 0) {
    if (typeof rawOutput === 'string') {
      textParts.push(rawOutput);
    } else if (rawOutput && typeof rawOutput === 'object') {
      const combinedStreams: string[] = [];
      if (typeof rawOutput.stdout === 'string' && rawOutput.stdout.trim()) {
        combinedStreams.push(rawOutput.stdout.replace(/\r?\n$/, ''));
      }
      if (typeof rawOutput.stderr === 'string' && rawOutput.stderr.trim()) {
        const stderrClean = rawOutput.stderr.replace(/\r?\n$/, '');
        if (!combinedStreams.includes(stderrClean)) {
          combinedStreams.push(stderrClean);
        }
      }
      if (typeof rawOutput.error === 'string' && rawOutput.error.trim()) {
        const errClean = rawOutput.error.trim();
        if (!combinedStreams.includes(errClean)) {
          combinedStreams.push(errClean);
        }
      }
      if (combinedStreams.length > 0) {
        textParts.push(combinedStreams.join('\n'));
      } else if (typeof rawOutput.content === 'string') {
        textParts.push(rawOutput.content);
      } else if (typeof rawOutput.text === 'string') {
        textParts.push(rawOutput.text);
      } else if (typeof rawOutput.output === 'string') {
        textParts.push(rawOutput.output);
      } else if (typeof rawOutput.aggregatedOutput === 'string') {
        textParts.push(rawOutput.aggregatedOutput);
      } else if (Array.isArray(rawOutput.files) && rawOutput.files.length > 0) {
        textParts.push(rawOutput.files.join('\n'));
      } else if (Array.isArray(rawOutput.entries) && rawOutput.entries.length > 0) {
        textParts.push(rawOutput.entries.join('\n'));
      } else if (Array.isArray(rawOutput.matches) && rawOutput.matches.length > 0) {
        textParts.push(
          rawOutput.matches
            .map((m: any) => (typeof m === 'string' ? m : `${m?.file ?? ''}:${m?.lineNumber ?? m?.line ?? ''}:${m?.content ?? ''}`))
            .join('\n'),
        );
      } else if (Array.isArray(rawOutput.references) && rawOutput.references.length > 0) {
        textParts.push(
          rawOutput.references
            .map((r: any) => `- [${r?.title || r?.url || '网页'}](${r?.url || ''})${r?.chunk ? `\n  ${String(r.chunk).trim()}` : ''}`)
            .join('\n'),
        );
      } else if (typeof rawOutput.results === 'string' && rawOutput.results.trim()) {
        textParts.push(rawOutput.results);
      } else if (typeof rawOutput.markdown === 'string' && rawOutput.markdown.trim()) {
        textParts.push(rawOutput.markdown);
      } else if (typeof rawOutput.reason === 'string' && rawOutput.reason.trim()) {
        textParts.push(rawOutput.reason);
      } else if (typeof rawOutput.totalDiagnostics === 'number') {
        const filesChecked = Number(rawOutput.totalFiles ?? 0);
        textParts.push(
          rawOutput.totalDiagnostics > 0
            ? `检查 ${filesChecked} 个文件，发现 ${rawOutput.totalDiagnostics} 项诊断`
            : '检查完成，无 Lint 错误',
        );
      } else if (typeof rawOutput.totalMatches === 'number') {
        textParts.push(rawOutput.totalMatches > 0 ? `匹配 ${rawOutput.totalMatches} 处` : '(无匹配内容)');
      } else if (typeof rawOutput.totalFiles === 'number') {
        textParts.push(rawOutput.totalFiles > 0 ? `共 ${rawOutput.totalFiles} 个文件` : '(未找到匹配文件)');
      } else if (typeof rawOutput.referenceCount === 'number') {
        textParts.push(`检索到 ${rawOutput.referenceCount} 条网页参考`);
      } else if (typeof rawOutput.resultCount === 'number') {
        textParts.push(`检索到 ${rawOutput.resultCount} 处相关代码片段`);
      } else if (typeof rawOutput.filePath === 'string' && rawOutput.filePath.trim()) {
        textParts.push(`已生成文件 ${rawOutput.filePath}`);
      } else if (typeof rawOutput.binaryBytes === 'number') {
        textParts.push(`(二进制/媒体文件 · ${rawOutput.binaryBytes} 字节)`);
      }
    }
  }

  if (hasDiffCounts) {
    textParts.push(`+${diffAdded} −${diffDeleted} 行`);
  } else if (fallbackDiffPaths.length > 0) {
    textParts.push(...fallbackDiffPaths);
  }
  const hadStdout = Boolean(
    rawOutput && typeof rawOutput === 'object' && typeof rawOutput.stdout === 'string' && rawOutput.stdout.trim(),
  );
  if (typeof exitCode === 'number' && exitCode !== 0 && (hadStdout || exitCode !== 1 || textParts.length === 0)) {
    const joined = textParts.join('\n');
    if (!new RegExp(`\\bexit(?:\\s+code)?\\s*:?\\s*${exitCode}\\b`, 'i').test(joined)) {
      textParts.push(`[exit code: ${exitCode}]`);
    }
  }
  const text = textParts.filter(Boolean).join('\n');

  return { text, isError };
}

/**
 * Extract live streaming output from a non-terminal ACP `tool_call_update` payload.
 */
export function extractAcpToolProgress(update: any = {}): { delta?: string; snapshot?: string } | undefined {
  const deltaRaw = update?._meta?.terminal_output_delta?.data ?? update?._meta?.mcp_output_delta?.data;
  if (typeof deltaRaw === 'string' && deltaRaw.length > 0) {
    return { delta: deltaRaw };
  }
  const metaSnapshot = update?._meta?.terminal_output?.data;
  if (typeof metaSnapshot === 'string' && metaSnapshot.trim().length > 0) {
    return { snapshot: metaSnapshot };
  }
  const contentBlocks = Array.isArray(update.content) ? update.content : [];
  const blockTexts: string[] = [];
  for (const block of contentBlocks) {
    if (typeof block?.content?.text === 'string' && block.content.text) {
      blockTexts.push(block.content.text);
    } else if (typeof block?.text === 'string' && block.text) {
      blockTexts.push(block.text);
    }
  }
  if (blockTexts.length > 0) {
    return { snapshot: blockTexts.join('\n') };
  }
  const rawOutput = update.rawOutput;
  if (typeof rawOutput === 'string' && rawOutput.trim().length > 0) {
    return { snapshot: rawOutput };
  }
  if (rawOutput && typeof rawOutput === 'object') {
    const streamOut =
      rawOutput.stdout ?? rawOutput.output ?? rawOutput.aggregatedOutput ?? rawOutput.text ?? rawOutput.content;
    if (typeof streamOut === 'string' && streamOut.trim().length > 0) {
      return { snapshot: streamOut };
    }
  }
  return undefined;
}
