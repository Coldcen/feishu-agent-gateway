/**
 * `feishu-gateway context --chat <oc_…> [--thread <omt_…>] [-n 30]`.
 *
 * Runs the user's lark-cli on the gateway's profile (which the engine's environment already selects)
 * and prints the discussion as `时间 发言人：内容` lines, oldest first, without this channel's own noise.
 *
 * @module src/channels/feishu/context/command
 */

import { spawn } from 'node:child_process';

import { buildCliInvocation } from '../../../engines/contract.js';
import { findLarkCli } from '../cli/profile.js';
import { contextArgs, formatLines, toLines } from './read.js';

function flag(argv: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    for (const name of names) {
      if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
    }
  }
  return undefined;
}

/** lark-cli's JSON, after any `[page 1] fetching...` progress lines it prints first. */
function parseJsonOutput(stdout: string): any {
  const start = stdout.indexOf('{');
  if (start < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

function run(bin: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const invocation = buildCliInvocation(bin, args);
    const child = spawn(invocation.cmd, invocation.args, { ...invocation.options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: String(error?.message ?? error) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function runContextCommand(argv: string[]): Promise<number> {
  const chatId = flag(argv, '--chat', '--chat-id');
  const threadId = flag(argv, '--thread', '--thread-id');
  const limit = Number(flag(argv, '-n', '--limit') ?? 30);
  let args: string[];
  try {
    args = contextArgs({ chatId, threadId, limit });
  } catch (error: any) {
    process.stderr.write(`${error.message}\n用法：feishu-gateway context --chat <oc_…> [--thread <omt_…>] [-n 30]\n`);
    return 2;
  }
  const bin = findLarkCli('', process.env.LARK_CLI_BIN);
  if (!bin) {
    process.stderr.write('这台机器没有 lark-cli。\n');
    return 127;
  }
  const result = await run(bin, args);
  const json = parseJsonOutput(result.stdout);
  if (result.code !== 0 || json?.ok === false) {
    const message = json?.error?.message ?? (result.stderr.trim() || result.stdout.trim() || `lark-cli 退出码 ${result.code}`);
    process.stderr.write(`读取失败：${message}\n`);
    return result.code || 1;
  }
  const selfAppId = String(process.env.FEISHU_GATEWAY_APP_ID ?? '');
  const lines = toLines(json?.data?.messages ?? [], { selfAppId });
  const scope = threadId ? '当前话题' : '本群';
  process.stdout.write(lines.length > 0 ? `${scope}最近 ${lines.length} 条（旧→新）：\n${formatLines(lines)}\n` : `${scope}没有可读的消息。\n`);
  if (json?.data?.has_more === true) process.stdout.write('（还有更早的消息，需要时加大 -n，最多 50）\n');
  return 0;
}

/** The group's people and bots with names, through the user's lark-cli on the gateway's profile. */
async function roster(bin: string, chatId: string): Promise<Array<{ id: string; name: string; bot: boolean }>> {
  const result = await run(bin, ['im', '+chat-members-list', '--chat-id', chatId, '--as', 'bot', '--page-all', '--format', 'json']);
  const json = parseJsonOutput(result.stdout);
  if (result.code !== 0 || json?.ok === false) {
    throw new Error(json?.error?.message ?? (result.stderr.trim() || `lark-cli 退出码 ${result.code}`));
  }
  const data = json?.data ?? {};
  const people = (data.users ?? data.items ?? []).map((m: any) => ({ id: m.member_id ?? m.open_id, name: m.name, bot: false }));
  const bots = (data.bots ?? []).map((b: any) => ({ id: b.member_id ?? b.bot_id ?? b.open_id, name: b.name ?? b.bot_name, bot: true }));
  return [...people, ...bots].filter((m) => typeof m.id === 'string' && typeof m.name === 'string' && m.name.trim());
}

/**
 * `feishu-gateway note --chat <oc_…> --name <名字> "<负责什么>"`: record what a colleague handles.
 * An empty note clears it. The name is matched against the group's members and bots.
 */
export async function runNoteCommand(argv: string[]): Promise<number> {
  const chatId = flag(argv, '--chat', '--chat-id') ?? '';
  const name = String(flag(argv, '--name') ?? '').replace(/^@/, '').trim();
  const valueFlags = new Set(['--chat', '--chat-id', '--name']);
  const positional = argv.filter((arg, i) => !arg.startsWith('--') && !valueFlags.has(argv[i - 1] ?? ''));
  const note = positional.join(' ');
  if (!chatId || !name) {
    process.stderr.write('用法：feishu-gateway note --chat <oc_…> --name <名字> "负责什么"（空字符串清除）\n');
    return 2;
  }
  const bin = findLarkCli('', process.env.LARK_CLI_BIN);
  if (!bin) {
    process.stderr.write('这台机器没有 lark-cli。\n');
    return 127;
  }
  const { resolveStateDir } = await import('../../../shared/store.js');
  const { writeNote } = await import('./notes.js');
  try {
    const members = await roster(bin, chatId);
    const matches = members.filter((m) => m.name.trim() === name);
    if (matches.length !== 1) {
      const hint = matches.length > 1 ? `群里有 ${matches.length} 个叫「${name}」的成员` : `群里没有叫「${name}」的成员或机器人`;
      process.stderr.write(`${hint}，没有记录。\n`);
      return 1;
    }
    const target = matches[0];
    await writeNote(resolveStateDir().dir, chatId, target.id, note);
    process.stdout.write(note.trim() ? `已记录：${target.name}${target.bot ? '[机器人]' : ''}——${note.trim()}\n` : `已清除 ${target.name} 的备注。\n`);
    return 0;
  } catch (error: any) {
    process.stderr.write(`记录失败：${error?.message ?? error}\n`);
    return 1;
  }
}
