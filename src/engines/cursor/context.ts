/**
 * The context occupancy Cursor itself records for an ACP session (`src/engines/cursor/context.ts`).
 *
 * `cursor-agent acp` sends no usage over the protocol, but it persists each session to
 * `~/.cursor/acp-sessions/<chatId>/store.db`: a `meta` row (hex-encoded JSON naming the latest root
 * blob) and content-addressed `blobs`. The root blob is an `agent.v1.ConversationStateStructure`
 * protobuf whose field 5 is `ConversationTokenDetails { 1 used_tokens, 2 max_tokens }` — the same
 * figure Cursor's own CLI draws as its context meter.
 *
 * Read-only, and `undefined` on anything unexpected: a missing store, a Node without `node:sqlite`
 * (added in 22.5), or a layout a later `cursor-agent` changed. The tail then simply has no context
 * figure, which is the honest answer.
 *
 * @module src/engines/cursor/context
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let sqliteModule: Promise<any> | undefined;

function loadSqlite(): Promise<any> {
  if (!sqliteModule) {
    const origEmitWarning = process.emitWarning;
    process.emitWarning = ((warning: any, ...args: any[]) => {
      const msg = typeof warning === 'string' ? warning : warning?.message;
      if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return;
      return (origEmitWarning as any).call(process, warning, ...args);
    }) as typeof process.emitWarning;
    sqliteModule = import('node:sqlite')
      .catch(() => null)
      .finally(() => {
        process.emitWarning = origEmitWarning;
      });
  }
  return sqliteModule;
}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated varint');
    const byte = buf[pos++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, pos];
    scale *= 128;
  }
}

/**
 * Top-level fields of a protobuf message: varints as numbers, length-delimited fields as bytes.
 */
function protoFields(buf: Uint8Array): Array<[number, number | Uint8Array]> {
  const out: Array<[number, number | Uint8Array]> = [];
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      let value: number;
      [value, pos] = readVarint(buf, pos);
      out.push([field, value]);
    } else if (wire === 2) {
      let length: number;
      [length, pos] = readVarint(buf, pos);
      out.push([field, buf.subarray(pos, pos + length)]);
      pos += length;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

/**
 * Read token usage for a raw Cursor ACP session id (the part after `cursor:`).
 */
export async function readCursorContext(
  chatId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ usedTokens: number; maxTokens: number; compactionsCount?: number } | undefined> {
  if (!chatId || !/^[\w-]+$/.test(chatId)) return undefined;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const dbPath = join(home, '.cursor', 'acp-sessions', chatId, 'store.db');
  if (!existsSync(dbPath)) return undefined;
  const sqlite = await loadSqlite();
  if (!sqlite?.DatabaseSync) return undefined;

  let db: any;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const metaHex = db.prepare('SELECT value FROM meta LIMIT 1').get()?.value;
    if (typeof metaHex !== 'string') return undefined;
    const rootId = JSON.parse(Buffer.from(metaHex, 'hex').toString('utf8'))?.latestRootBlobId;
    if (typeof rootId !== 'string' || !rootId) return undefined;
    const blob = db.prepare('SELECT data FROM blobs WHERE id = ?').get(rootId)?.data;
    if (!(blob instanceof Uint8Array)) return undefined;

    const topFields = protoFields(blob);
    const details = topFields.find(([field, value]: any) => field === 5 && value instanceof Uint8Array)?.[1];
    if (!(details instanceof Uint8Array)) return undefined;
    const compactionsCount = topFields.filter(([field]: any) => field === 13).length;
    let usedTokens: number | undefined;
    let maxTokens: number | undefined;
    for (const [field, value] of protoFields(details)) {
      if (field === 1 && typeof value === 'number') usedTokens = value;
      if (field === 2 && typeof value === 'number') maxTokens = value;
    }
    if (!(maxTokens && maxTokens > 0) || usedTokens === undefined) return undefined;
    return {
      usedTokens,
      maxTokens,
      ...(compactionsCount > 0 ? { compactionsCount } : {}),
    };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a read-only handle is best effort.
    }
  }
}
