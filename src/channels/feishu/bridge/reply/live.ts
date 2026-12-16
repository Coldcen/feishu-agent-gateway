/**
 * The card a running turn is writing into, kept on disk.
 *
 * **A reload is the one restart this channel cannot avoid.** Editing a file, saving a setting or
 * applying an update disposes and re-applies the plugin while turns are running, and every in-memory
 * reply state goes with it. Without a record of what was live, the next frame found no card and opened
 * a fresh placeholder: one turn left two or three cards in the chat, none of them complete, and the
 * text that had already streamed was stranded in the abandoned one.
 *
 * This file is the handover. It is written while a card is live (coalesced — a turn writes it at most
 * once every `WRITE_COALESCE_MS`), read once at startup, and cleared when the card is settled. It is
 * deliberately not the binding store: that file is the durable chat↔session table, rewritten only when
 * a binding changes, while this one changes every second or so while a turn runs.
 *
 * @module src/channels/feishu/bridge/reply/live
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomically, instanceToken } from '../../../../shared/atomic-write.js';

import { headUnits } from '../../../../shared/text.js';
/**
 * How long a card is worth adopting.
 *
 * A card is only continued while its turn can still be running; adopting a record from an hour ago
 * would resurrect a card whose turn ended long before the plugin went down. The reply manager closes
 * an adopted card that receives no frames anyway — this bound is what keeps that from being the only
 * thing standing between a stale record and a rewritten card.
 */
const ADOPTABLE_MS = 5 * 60_000;
/** Feishu only permits bots to recall messages within 24 hours; older recall ledger rows are dead weight. */
const RECALL_RETENTION_MS = 24 * 60 * 60_000;
const MAX_TURNS_PER_CONVERSATION = 12;
const MAX_TURN_CONVERSATIONS = 20;

const FILE_NAME = 'live-cards.json';

/** A turn's card identity changes constantly while it streams; one write a second is plenty. */
const WRITE_COALESCE_MS = 1_000;

/**
 * Open the live-card record beside the binding store.
 *
 * @param {{ dir: string, log?: { warn: Function, debug?: Function } }} options
 */
export async function openLiveCards({ dir, log }: any) {
  const file = join(dir, FILE_NAME);
  const cards = new Map<any, any>();
  const turns = new Map<any, any>();
  const expiredCots: Array<{ conversationKey: string; cotId: string; cotMessageId: string }> = [];
  let timer;
  let chain = Promise.resolve();
  let stale = 0;

  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const now = Date.now();
    for (const entry of Array.isArray(raw?.cards) ? raw.cards : []) {
      if (!entry?.conversationKey || (!entry?.cardId && !(entry?.cotId && entry?.cotMessageId))) continue;
      if (now - Number(entry.at ?? 0) > ADOPTABLE_MS) {
        stale += 1;
        if (entry.cotId && entry.cotMessageId) {
          expiredCots.push({
            conversationKey: String(entry.conversationKey),
            cotId: String(entry.cotId),
            cotMessageId: String(entry.cotMessageId),
          });
        }
        continue;
      }
      cards.set(entry.conversationKey, entry);
    }
    if (raw?.turns && typeof raw.turns === 'object' && !Array.isArray(raw.turns)) {
      for (const [convKey, list] of Object.entries((raw.turns) as Record<string, any>)) {
        if (!convKey || !Array.isArray(list)) continue;
        const cleaned = list
          .filter((item) => {
            if (!item || typeof item.userMessageId !== 'string' || !item.userMessageId.trim()) return false;
            const started = Number(item.startedAt);
            if (Number.isFinite(started) && started > 0 && now - started > RECALL_RETENTION_MS) return false;
            return true;
          })
          .slice(-MAX_TURNS_PER_CONVERSATION)
          .map((item) => ({
            userMessageId: item.userMessageId.trim(),
            ...(Array.isArray(item.aliasMessageIds) && item.aliasMessageIds.length > 0
              ? { aliasMessageIds: item.aliasMessageIds.filter((id) => typeof id === 'string' && id.trim()).slice(-8) }
              : {}),
            ...(typeof item.requestId === 'string' && item.requestId ? { requestId: item.requestId } : {}),
            ...(typeof item.sessionId === 'string' && item.sessionId ? { sessionId: item.sessionId } : {}),
            ...(typeof item.prompt === 'string' && item.prompt ? { prompt: item.prompt.slice(0, 500) } : {}),
            ...(typeof item.cardMessageId === 'string' && item.cardMessageId ? { cardMessageId: item.cardMessageId } : {}),
            ...(typeof item.cotMessageId === 'string' && item.cotMessageId ? { cotMessageId: item.cotMessageId } : {}),
            ...(typeof item.answer === 'string' && item.answer ? { answer: headUnits(item.answer, 1200) } : {}),
            ...(typeof item.thinkingSummary === 'string' && item.thinkingSummary
              ? { thinkingSummary: item.thinkingSummary.slice(0, 600) }
              : {}),
            ...(Number.isFinite(Number(item.startedAt)) ? { startedAt: Number(item.startedAt) } : {}),
            botMessageIds: Array.isArray(item.botMessageIds)
              ? item.botMessageIds.filter((id) => typeof id === 'string' && id.trim()).slice(-20)
              : [],
          }));
        if (cleaned.length > 0) turns.set(convKey, cleaned);
      }
      while (turns.size > MAX_TURN_CONVERSATIONS) {
        turns.delete(turns.keys().next().value);
      }
    }
  } catch (error) {
    // A missing file is the normal first run; anything else is worth a line, never a failure.
    if (error?.code !== 'ENOENT') {
      log?.warn?.('could not read the live card record', { error: String(error?.message ?? error) });
    }
  }

  /** A per-open token: two instances in one process must never share a temp path. */
  const token = instanceToken();
  let closed = false;
  /** @type {string | undefined} The last payload written to disk, so an unchanged tick costs no I/O. */
  let lastPayload;

  /** Persist what is currently live, atomically, one writer at a time. */
  const flush = () => {
    // **Compact, because this is the one file this channel rewrites on a clock.** It is written while
    // a turn streams — once a second, per live card — and only ever read back by `openLiveCards` above,
    // which parses it. Two-space indentation on a record with 40 tool rows and 20 todos measured 12.6 KB
    // against 9.5 KB, a quarter of the payload, for whitespace no reader ever sees; at the answer cap
    // the answer dominates the record and the saving is 6%, but it is never a cost.
    const turnsObj = turns.size > 0 ? Object.fromEntries(turns.entries()) : undefined;
    const payload = `${JSON.stringify({
      version: 1,
      cards: [...cards.values()],
      ...(turnsObj ? { turns: turnsObj } : {}),
    })}\n`;
    if (payload === lastPayload) return chain;
    lastPayload = payload;
    const write = chain.then(async () => {
      await writeAtomically(file, payload, token);
    });
    // The chain carries the write, never the failure: a rejected promise left in it would make every
    // later write skip its body, which is the one way this record could go permanently stale.
    chain = write.catch(() => {});
    return write.catch((error) => {
      log?.warn?.('could not persist the live card record', {
        error: String(error?.message ?? error),
      });
    });
  };

  const schedule = () => {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, WRITE_COALESCE_MS);
    timer.unref?.();
  };

  if (stale > 0) log?.debug?.('dropped stale live card records', { stale });

  return {
    /** Every live card worth adopting, newest first. */
    load: () => [...cards.values()].sort((left, right) => Number(right.at ?? 0) - Number(left.at ?? 0)),
    /** Drain stale CoT handles dropped at boot (> ADOPTABLE_MS) so they can be completed cleanly. */
    takeExpiredCots: () => expiredCots.splice(0),
    /** Recent turn ledger entries per conversation (`conversationKey -> entry[]`), for recall across reloads. */
    loadTurns: () => Object.fromEntries(turns.entries()),
    /** Persist updated turn ledger entries for a conversation. */
    recordTurns(conversationKey, list) {
      if (closed || !conversationKey) return;
      if (!Array.isArray(list) || list.length === 0) {
        if (turns.delete(conversationKey)) schedule();
        return;
      }
      const now = Date.now();
      const serialized = list
        .filter((item) => {
          if (!item || typeof item.userMessageId !== 'string' || !item.userMessageId.trim()) return false;
          const started = Number(item.startedAt);
          if (Number.isFinite(started) && started > 0 && now - started > RECALL_RETENTION_MS) return false;
          return true;
        })
        .slice(-MAX_TURNS_PER_CONVERSATION)
        .map((item) => {
          const aliases = item.aliasMessageIds
            ? [...item.aliasMessageIds].filter((id) => typeof id === 'string' && id.trim()).slice(-8)
            : [];
          return {
            userMessageId: item.userMessageId.trim(),
            ...(aliases.length > 0 ? { aliasMessageIds: aliases } : {}),
            ...(item.requestId ? { requestId: String(item.requestId) } : {}),
            ...(item.sessionId ? { sessionId: String(item.sessionId) } : {}),
            ...(item.prompt ? { prompt: String(item.prompt).slice(0, 500) } : {}),
            ...(item.cardMessageId ? { cardMessageId: String(item.cardMessageId) } : {}),
            ...(item.cotMessageId ? { cotMessageId: String(item.cotMessageId) } : {}),
            ...(item.answer ? { answer: headUnits(String(item.answer), 1200) } : {}),
            ...(item.thinkingSummary ? { thinkingSummary: String(item.thinkingSummary).slice(0, 600) } : {}),
            ...(Number.isFinite(Number(item.startedAt)) ? { startedAt: Number(item.startedAt) } : {}),
            botMessageIds: [...(item.botMessageIds ?? [])]
              .filter((id) => typeof id === 'string' && id.trim())
              .slice(-20),
          };
        });
      if (serialized.length > 0) {
        turns.delete(conversationKey);
        turns.set(conversationKey, serialized);
        while (turns.size > MAX_TURN_CONVERSATIONS) {
          turns.delete(turns.keys().next().value);
        }
      } else {
        turns.delete(conversationKey);
      }
      schedule();
    },
    /** How many cards are currently recorded, for the status snapshot. */
    count: () => cards.size,
    /**
     * Record (or refresh) the card a conversation is streaming into.
     *
     * Called on every card write, so the answer it carries is never more than a write behind what the
     * reader can already see.
     */
    record(entry) {
      // **Refused after dispose.** A `rememberLive` that lands once the plugin has unloaded used to
      // re-arm the coalescing timer, whose write then rewrote this file from a disposed instance — the
      // same-process clobber the store's per-instance temp name exists to prevent.
      if (closed) return;
      if (!entry?.conversationKey || (!entry?.cardId && !(entry?.cotId && entry?.cotMessageId))) return;
      cards.set(entry.conversationKey, entry);
      schedule();
    },
    /** The card is settled: a later instance must not adopt it. */
    forget(conversationKey) {
      if (closed) return;
      if (!conversationKey || !cards.delete(conversationKey)) return;
      schedule();
    },
    /** Write what is buffered and stop. Called on unload; the record is deliberately left behind. */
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
