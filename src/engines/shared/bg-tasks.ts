/**
 * The session's background-task registry, shared by the engines that publish one (Claude's AIR
 * `asyncTasks`, DSH's jobs).
 *
 * `record.bgTasks` is a `Map` in memory. **It is process state, never persisted state.** A task is a
 * child of the adapter process that spawned it; after a restart the adapter is new and the tasks are
 * gone. Writing the map to disk also could not work: `JSON.stringify` turns a `Map` into `{}`, and the
 * `{}` read back made every later `tasks.get(...)` throw `tasks.get is not a function` (seen live
 * 2026-11-24, nine times in one evening) while `{}.size === undefined` slipped past the "has tasks"
 * check. Anything that is not a `Map` is therefore replaced, not converted.
 *
 * @module src/engines/shared/bg-tasks
 */

/** The registry on a session record, created (or replaced, when a stale non-Map was loaded) on demand. */
export function taskRegistry(record: any): Map<string, any> {
  if (!(record.bgTasks instanceof Map)) record.bgTasks = new Map();
  return record.bgTasks;
}

/** A task is running until the engine says otherwise; `stopping` is still running. */
function isRunningTask(task: any): boolean {
  const state = String(task?.state ?? '');
  return state === 'running' || state === 'stopping';
}

/** How many of the session's tasks are still running; `0` for a record with no registry. */
export function runningTaskCount(record: any): number {
  const tasks = record?.bgTasks;
  if (!(tasks instanceof Map)) return 0;
  let count = 0;
  for (const task of tasks.values()) if (isRunningTask(task)) count += 1;
  return count;
}

/** Whether the session has any task in its registry, running or settled. */
export function hasTaskRegistry(record: any): boolean {
  return record?.bgTasks instanceof Map && record.bgTasks.size > 0;
}

/** A session record as written to disk: without the process-only task registry. */
export function persistableRecord(record: any): any {
  if (!record || typeof record !== 'object' || !('bgTasks' in record)) return record;
  const { bgTasks: _dropped, ...rest } = record;
  return rest;
}
