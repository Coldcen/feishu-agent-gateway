/**
 * Who owns a chat's "即时提醒" feed badge, kept on disk.
 *
 * The badge is per-user (`user_ids`), and so is its ownership: once a reader presses the header pin
 * button, that (chat, user) pair belongs to them **permanently** — the automatic rules (long turn /
 * error / waiting prompt pins; the blind clear on the next message; the HITL settle clear) never
 * touch it again, in either direction. The button is the only control from then on.
 *
 * **This must survive a restart.** The blind clear exists precisely because a badge outlives the
 * process that set it (`clearFeedTimeSensitive` in `frames.js`); if ownership were process memory,
 * the first message after a reload would take down the badge the reader pinned by hand — the exact
 * interruption the ownership rule exists to prevent. So it lives beside the binding store, not in
 * `live-cards.json`: that record is adoption-scoped (five minutes, cleared when a card settles),
 * while an ownership decision has no expiry.
 *
 * @module src/channels/feishu/bridge/reply/feed
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomically, instanceToken } from '../../../../shared/atomic-write.js';

const FILE_NAME = 'feed-pins.json';

/**
 * Bounded, insertion-ordered: one entry per (chat, user) that ever pressed the button. At the cap the
 * oldest decision is dropped — that pair returns to the automatic rules, which is the safe direction
 * (a badge can be cleared, never stuck).
 */
const MAX_OWNERS = 500;

/**
 * Open the feed-pin ownership record beside the binding store.
 *
 * @param {{ dir: string, log?: { warn: Function, debug?: Function } }} options
 */
export async function openFeedPins({ dir, log }: any) {
  const file = join(dir, FILE_NAME);
  /** @type {Map<string, { pinned: boolean, at: number }>} keyed `chatId|openId`. */
  const owners = new Map();

  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    for (const entry of Array.isArray(raw?.owners) ? raw.owners : []) {
      const chatId = typeof entry?.chatId === 'string' ? entry.chatId : '';
      const openId = typeof entry?.openId === 'string' ? entry.openId : '';
      if (!chatId || !openId.startsWith('ou_')) continue;
      owners.set(`${chatId}|${openId}`, {
        pinned: entry.pinned === true,
        at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0,
      });
    }
    while (owners.size > MAX_OWNERS) owners.delete(owners.keys().next().value);
  } catch (error) {
    // A missing file is the normal first run; anything else is worth a line, never a failure.
    if (error?.code !== 'ENOENT') {
      log?.warn?.('could not read the feed pin record', { error: String(error?.message ?? error) });
    }
  }

  const token = instanceToken();
  let timer;
  let chain = Promise.resolve();
  let lastPayload;
  let closed = false;

  /** Persist the decisions, atomically, one writer at a time (the same shape as `live.js`). */
  const flush = () => {
    const payload = `${JSON.stringify({
      version: 1,
      owners: [...owners.entries()].map(([key, value]) => {
        const sep = key.indexOf('|');
        return { chatId: key.slice(0, sep), openId: key.slice(sep + 1), pinned: value.pinned, at: value.at };
      }),
    })}\n`;
    if (payload === lastPayload) return chain;
    lastPayload = payload;
    const write = chain.then(async () => {
      await writeAtomically(file, payload, token);
    });
    // The chain carries the write, never the failure — a rejection left in it would make every later
    // write skip its body, the one way this record could go permanently stale.
    chain = write.catch(() => {});
    return write.catch((error) => {
      log?.warn?.('could not persist the feed pin record', { error: String(error?.message ?? error) });
    });
  };

  const schedule = () => {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, 200);
    timer.unref?.();
  };

  return {
    /**
     * Has this (chat, user) pressed the pin button? True means the automatic rules must not pin or
     * clear their badge — whatever its current state.
     */
    isManual(chatId, openId) {
      return owners.has(`${chatId}|${openId}`);
    },
    /** The badge state the reader's last manual action left behind, for rendering a new card's button. */
    isPinned(chatId, openId) {
      return owners.get(`${chatId}|${openId}`)?.pinned === true;
    },
    /**
     * Record a completed manual action. Called only after the API call succeeded: a failed click
     * must not hand the pair to a manual owner whose badge never moved.
     */
    set(chatId, openId, pinned) {
      if (closed || !chatId || typeof openId !== 'string' || !openId.startsWith('ou_')) return;
      const key = `${chatId}|${openId}`;
      owners.delete(key);
      owners.set(key, { pinned: pinned === true, at: Date.now() });
      while (owners.size > MAX_OWNERS) owners.delete(owners.keys().next().value);
      schedule();
    },
    /** Write what is buffered and stop. The record is deliberately left behind for the next instance. */
    async dispose() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await flush();
    },
  };
}