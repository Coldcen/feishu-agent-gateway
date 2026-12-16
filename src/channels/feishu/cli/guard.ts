/**
 * Scope lists as the `/cli` card shows them.
 *
 * This file used to hold the `lark-cli` wrapper older releases put on PATH; agents now run the user's
 * own CLI on the gateway's profile (`cli/env.ts`).
 *
 * @module src/channels/feishu/cli/guard
 */

/** Collapse a long scope list into the few prefixes a card can show. */
export function summarizeScopes(scopes, limit = 6) {
  const counts = new Map<string, number>();
  for (const scope of Array.isArray(scopes) ? scopes : []) {
    const head = String(scope).split(':')[0] || String(scope);
    if (!head) continue;
    counts.set(head, (counts.get(head) ?? 0) + 1);
  }
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    total: Array.isArray(scopes) ? scopes.length : 0,
    groups: groups.slice(0, limit),
    rest: Math.max(0, groups.length - limit),
  };
}

