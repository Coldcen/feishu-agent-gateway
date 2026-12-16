/**
 * What each collaborator in a group handles (`<state>/peer-notes.json`).
 *
 * The model learns over a few conversations that 多啦C梦 re-tests the staging environment and 张三 owns
 * the login module; it records that with `feishu-gateway note`, and every later session of the group is
 * told, whichever engine runs it. Notes are per group, because the same colleague can do different work
 * in different groups.
 *
 * A file of its own, not a field of `state.json`: the note command runs in a separate process while the
 * gateway holds `state.json` in memory, so a write there would not be seen until a restart. This file
 * is small and read again whenever a group's roster is built.
 *
 * @module src/channels/feishu/context/notes
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { instanceToken, writeAtomically } from '../../../shared/atomic-write.js';

const FILE_NAME = 'peer-notes.json';
const MAX_NOTE_CHARS = 120;
const MAX_NOTES_PER_CHAT = 64;
const OPEN_ID = /^ou_[A-Za-z0-9_-]{4,80}$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{4,80}$/;

type Notes = Record<string, Record<string, string>>;

export function notesFile(stateDir: string): string {
  return join(stateDir, FILE_NAME);
}

function clean(note: unknown): string {
  return String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
}

/** Every chat's notes; an absent or unreadable file is no notes. */
export function readAllNotes(stateDir: string): Notes {
  try {
    const raw = JSON.parse(readFileSync(notesFile(stateDir), 'utf8'));
    const out: Notes = {};
    for (const [chatId, notes] of Object.entries(raw ?? {})) {
      if (!CHAT_ID.test(chatId) || !notes || typeof notes !== 'object') continue;
      const entries = Object.entries(notes as Record<string, unknown>)
        .filter(([id, note]) => OPEN_ID.test(id) && clean(note))
        .slice(0, MAX_NOTES_PER_CHAT)
        .map(([id, note]) => [id, clean(note)]);
      if (entries.length > 0) out[chatId] = Object.fromEntries(entries);
    }
    return out;
  } catch {
    return {};
  }
}

/** One chat's notes, `open_id → note`. */
export function readNotes(stateDir: string, chatId: string): Record<string, string> {
  return { ...(readAllNotes(stateDir)[chatId] ?? {}) };
}

/** Set (or clear, with an empty note) one collaborator's note. Returns that chat's notes now. */
export async function writeNote(stateDir: string, chatId: string, openId: string, note: string): Promise<Record<string, string>> {
  if (!CHAT_ID.test(chatId)) throw new Error('chat_id 格式不对，应为 oc_ 开头');
  if (!OPEN_ID.test(openId)) throw new Error('找不到这个人或机器人');
  const all = readAllNotes(stateDir);
  const current = { ...(all[chatId] ?? {}) };
  const text = clean(note);
  if (text) {
    if (!(openId in current) && Object.keys(current).length >= MAX_NOTES_PER_CHAT) {
      throw new Error(`本群备注已满 ${MAX_NOTES_PER_CHAT} 条，先清掉不用的`);
    }
    current[openId] = text;
  } else {
    delete current[openId];
  }
  if (Object.keys(current).length > 0) all[chatId] = current;
  else delete all[chatId];
  await writeAtomically(notesFile(stateDir), `${JSON.stringify(all, null, 2)}\n`, instanceToken(), { mode: 0o600 });
  return current;
}
