/**
 * Entry point the gateway spawns for Claude Code: the bundled ACP adapter plus one request, `/btw`.
 *
 * Claude Code answers side questions in its SDK (`query.askSideQuestion`: full context, no tools, no
 * effect on the running turn), but `@agentclientprotocol/claude-agent-acp` does not expose it, and
 * `/btw` typed as a prompt answers "isn't available in this environment". This entry serves the
 * adapter's own ACP v1 app and adds `_session/side_question` beside its requests. Everything else is the
 * adapter's: the same `ClaudeAcpAgent`, the same handlers, the same `--hide-claude-auth` reading of argv.
 *
 * **It degrades to the stock adapter.** The app builder and the session table are adapter internals; if
 * an upgrade moves them, this file runs the adapter's own `index.js` instead, so Claude keeps working
 * and only `/btw` falls back to a forked session.
 *
 * @module src/engines/claude/side-entry
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const SIDE_QUESTION_METHOD = '_session/side_question';

const require = createRequire(import.meta.url);
const adapterEntry = require.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js');
const adapterDist = dirname(adapterEntry);
const adapterRequire = createRequire(adapterEntry);
// The pinned adapter ignores advisor receipts but counts their calls at end_turn.
// Apply the compatibility hook only to this subprocess and this exact adapter module.
if (adapterRequire('../package.json').version === '0.94.0') {
  register(new URL('./advisor-result-loader.js', import.meta.url), {
    data: pathToFileURL(join(adapterDist, 'acp-agent.js')).href,
  });
}
const load = (path: string) => import(pathToFileURL(path).href);

async function serveWithSideQuestions(): Promise<boolean> {
  let internals: any;
  try {
    const [agentModule, utils, policy, sdk] = await Promise.all([
      load(join(adapterDist, 'acp-agent.js')),
      load(join(adapterDist, 'utils.js')),
      load(join(adapterDist, 'managed-policy.js')),
      load(adapterRequire.resolve('@agentclientprotocol/sdk/unstable')),
    ]);
    internals = { agentModule, utils, policy, sdk };
  } catch {
    return false;
  }
  const { v1AgentApp } = internals.agentModule;
  const { nodeToWebReadable, nodeToWebWritable } = internals.utils;
  const { ndJsonStream } = internals.sdk;
  if (typeof v1AgentApp !== 'function' || typeof ndJsonStream !== 'function') return false;

  await internals.policy.applyManagedPolicyEnv?.();
  // stdout carries ACP; everything else goes to stderr, as the adapter's own entry does.
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
  console.debug = console.error;
  process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));

  const logDirectory = process.env.CLAUDE_AGENT_LOGS;
  const logger = logDirectory
    ? (() => {
        mkdirSync(logDirectory, { recursive: true });
        const file = join(logDirectory, 'agent.log');
        const write = (...args: any[]) =>
          appendFileSync(
            file,
            `${new Date().toISOString()} pid=${process.pid} ${args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : String(a))).join(' ')}\n`,
          );
        return { log: write, error: (...args: any[]) => (console.error(...args), write(...args)) };
      })()
    : undefined;

  let agent: any;
  const app = v1AgentApp(logger, (created: any) => {
    agent = created;
  }).onRequest(
    SIDE_QUESTION_METHOD,
    {
      parse: (params: any) => {
        if (!params || typeof params.sessionId !== 'string' || typeof params.question !== 'string' || !params.question.trim()) {
          throw new Error('side question needs a sessionId and a non-empty question');
        }
        return params;
      },
    },
    async (ctx: any) => {
      const session = agent?.sessions?.[ctx.params.sessionId];
      if (typeof session?.query?.askSideQuestion !== 'function') {
        throw new Error('this Claude Code session cannot take side questions');
      }
      const result = await session.query.askSideQuestion(ctx.params.question.trim());
      return { response: result?.response ?? null, synthetic: Boolean(result?.synthetic) };
    },
  );
  const { closed } = app.connect(ndJsonStream(nodeToWebWritable(process.stdout), nodeToWebReadable(process.stdin)));
  const shutdown = async () => {
    await agent?.dispose?.().catch?.((error: any) => console.error('Error during cleanup:', error));
    process.exit(0);
  };
  closed.then(shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdin.resume();
  return true;
}

if (process.argv.includes('--version') || process.argv.includes('-v') || process.argv.includes('--cli')) {
  await load(adapterEntry);
} else if (!(await serveWithSideQuestions())) {
  await load(adapterEntry);
}
