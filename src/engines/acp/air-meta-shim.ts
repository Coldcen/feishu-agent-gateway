/**
 * The AIR→legacy wire shim for the Claude adapter's incremental `_meta` contract.
 *
 * **Why this exists.** Declaring `_meta.jetbrains.air` in the client capabilities (which the
 * gateway does to receive `async_task_*` background-task updates) makes the adapter treat the
 * client as JetBrains AIR. An AIR client is expected to *merge* `_meta` keys per tool call, so
 * the adapter's `ChangedMetaFilter` strips every key an earlier report already carried:
 * `claudeCode.toolName` / `parentToolUseId` arrive on the first frame only. The gateway's
 * engine reads those keys on *every* frame (subagent routing via `isChildUpdate`, compact
 * detection, elapsed-time heartbeats), so without a shim a long Bash would lose its name and a
 * subagent's later frames would leak into the top-level feed.
 *
 * **What it does.** Remembers the merged `claudeCode.*` and `jetbrains.air.*` keys per tool
 * call and re-stamps them onto every later `tool_call_update`, reproducing the full-meta wire
 * the engine was built against. Terminal output keys (`terminal_output`, `terminal_exit`, …)
 * are append-only data, never merged — they pass through untouched. Verified against the live
 * adapter (probe phases B/C): the filter compares exactly these two namespaces plus the flags
 * `is_mcp_tool_call` / `terminal_info`, so those four are the whole merge surface.
 *
 * **What it deliberately does not do.** Restore `rawInput`/`rawOutput`/`content` — the field
 * tracker's dedup of those is value-based and the engine already merges args per call id; the
 * one real loss (Read/Grep result text under AIR's viewed-files rendering) is compensated in
 * the driver, where the session cwd and the tool's input are known.
 *
 * @module src/engines/acp/air-meta-shim
 */

/** The `_meta` namespaces whose keys an AIR client merges one by one (adapter `MERGED_NAMESPACES` + air). */
const MERGED_NAMESPACES = ['claudeCode', 'jetbrains'] as const;
/** Top-level `_meta` flags that stay the same for a tool call (adapter `FLAGS`). */
const MERGED_FLAGS = ['is_mcp_tool_call', 'terminal_info'] as const;
/** How many tool calls the shim remembers, matching the adapter's own filter limit. */
const TOOL_CALL_LIMIT = 2048;

export class AirMetaShim {
  /** toolCallId → merged meta, as a plain object rebuilt on each stamp. */
  private held = new Map<string, Record<string, any>>();

  /** Forget everything: a respawned adapter starts its filter empty, so must the shim. */
  reset(): void {
    this.held.clear();
  }

  /**
   * The update with the held `_meta` keys re-stamped, or the update unchanged when it is not a
   * tool-call frame. A `tool_call` starts a fresh entry (the adapter's filter does the same);
   * a `tool_call_update` merges its new keys into the entry and gets the whole merged set back.
   * Never mutates the incoming update — the engine may hold references to it.
   */
  apply(update: any): any {
    const kind = update?.sessionUpdate;
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return update;
    const callId = String(update?.toolCallId ?? '');
    if (!callId) return update;

    if (kind === 'tool_call' || !this.held.has(callId)) {
      const merged: Record<string, any> = {};
      mergeInto(merged, update?._meta);
      this.remember(callId, merged);
      // The first frame already carries everything it has; stamping is a no-op but keeps the
      // entry honest when the first frame is an update (a call the shim never saw open).
      return stamp(update, merged);
    }

    const merged = this.held.get(callId)!;
    this.remember(callId, merged);
    mergeInto(merged, update?._meta);
    return stamp(update, merged);
  }

  private remember(callId: string, merged: Record<string, any>): void {
    this.held.delete(callId);
    this.held.set(callId, merged);
    if (this.held.size > TOOL_CALL_LIMIT) {
      const oldest = this.held.keys().next().value;
      if (oldest !== undefined) this.held.delete(oldest);
    }
  }
}

/** Merge the compared namespaces/flags of `meta` into `held`, key by key, latest value wins. */
function mergeInto(held: Record<string, any>, meta: any): void {
  if (!meta || typeof meta !== 'object') return;
  for (const ns of MERGED_NAMESPACES) {
    const values = meta[ns];
    if (!values || typeof values !== 'object') continue;
    if (ns === 'jetbrains') {
      // Only the `air` sub-object is merged key-by-key; other jetbrains keys (none today)
      // would be whole values. Mirror the adapter: it compares `jetbrains.air.*` keys.
      const air = values.air;
      if (!air || typeof air !== 'object') continue;
      const heldJetbrains = (held.jetbrains ??= {});
      const heldAir = (heldJetbrains.air ??= {});
      for (const [key, value] of Object.entries(air)) heldAir[key] = value;
      continue;
    }
    const heldNs = (held[ns] ??= {});
    for (const [key, value] of Object.entries(values)) heldNs[key] = value;
  }
  for (const flag of MERGED_FLAGS) {
    if (meta[flag] !== undefined) held[flag] = meta[flag];
  }
}

/** The update with the merged meta keys present, keeping any non-merged keys it carries. */
function stamp(update: any, merged: Record<string, any>): any {
  if (Object.keys(merged).length === 0) return update;
  const meta: Record<string, any> = { ...(update._meta ?? {}) };
  for (const ns of MERGED_NAMESPACES) {
    if (!merged[ns]) continue;
    meta[ns] = ns === 'jetbrains'
      ? { ...(meta[ns] ?? {}), air: { ...(meta[ns]?.air ?? {}), ...merged[ns].air } }
      : { ...merged[ns], ...(meta[ns] ?? {}) };
  }
  for (const flag of MERGED_FLAGS) {
    if (merged[flag] !== undefined && meta[flag] === undefined) meta[flag] = merged[flag];
  }
  return { ...update, _meta: meta };
}