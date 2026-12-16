#!/usr/bin/env node
/**
 * Slash-command suite: the command layer driven end to end through its real router.
 *
 * **One file per domain, one runner.** This was a single 2 878-line script — the largest file in the
 * repository, and the same shape the streaming suite had before it was split. The harness, the stub
 * Harness and every fixture live in `./commands/harness.mjs`; each domain file below registers its own
 * tests by importing it, and they run in the order listed, which is the order they were in when they were
 * one file.
 *
 * What the suite is really guarding:
 *
 *  - **The fall-through rules.** An unknown `/cmd` and a zero-argument command with trailing text must
 *    both reach the model. Getting this wrong archives a conversation to answer a question about
 *    archiving conversations, which is unrecoverable from the chat.
 *  - **Every card is structurally legal.** Feishu rejects a card whose containers nest past five levels,
 *    whose `element_id` is malformed, or which references a colour its `config.style.color` does not
 *    define — and it does so at render time, in the user's chat, not in a test run.
 *  - **Every button value round-trips.** A chip's `action` must survive `readAction` and address the
 *    command it claims to.
 *
 * `--only <substring>` (repeatable) and `--list` work across the whole suite:
 *
 *   node scripts/commands.mjs --list
 *   node scripts/commands.mjs --only "disband"
 *
 * @module scripts/commands
 */

import * as harness from './commands/harness.mjs';

// In file order. Each import evaluates a domain's tests; nothing is exported back.
await import('./commands/parser.mjs');
await import('./commands/sessions.mjs');
await import('./commands/workspace.mjs');
await import('./commands/group-side.mjs');
await import('./commands/disband.mjs');
await import('./commands/safety.mjs');
await import('./commands/surface.mjs');
await import('./commands/admin.mjs');
await import('./commands/reply.mjs');
await import('./commands/bind.mjs');
await import('./commands/env.mjs');
await import('./commands/settings.mjs');

harness.finish();
