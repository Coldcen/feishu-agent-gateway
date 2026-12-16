#!/usr/bin/env node
/**
 * Session-group suite: the group lifecycle over a fake Feishu.
 *
 * **One file per domain, one runner.** This was a single 1 731-line script. The harness, the fake Feishu
 * and every fixture live in `./groups/harness.mjs`; each domain below registers its tests by importing it,
 * and they run in the order listed — the order they were in when they were one file.
 *
 * `--only <substring>` (repeatable) and `--list` work across the whole suite:
 *
 *   node scripts/groups.mjs --list
 *   node scripts/groups.mjs --only "disband"
 *
 * @module scripts/groups
 */

import * as harness from './groups/harness.mjs';

// In file order. Each import evaluates a domain's tests; nothing is exported back.
await import('./groups/api.mjs');
await import('./groups/tags.mjs');
await import('./groups/failures.mjs');
await import('./groups/naming.mjs');
await import('./groups/rename.mjs');
await import('./groups/disband.mjs');
await import('./groups/tag-recovery.mjs');
await import('./groups/invite.mjs');
await import('./groups/auto-bind.mjs');
await import('./groups/header.mjs');

harness.finish();
