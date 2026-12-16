/**
 * Which repository a session belongs to.
 *
 * A Harness session works inside a directory, and that directory is the single most useful piece of
 * context a Feishu reader does not have. In a chat, every reply looks the same; the moment two
 * workspaces are in play, "what did it just change?" has no answer from the card alone.
 *
 * The runtime has no equivalent because a chatbot has no workspace. This is a DSH-native addition.
 *
 * The lookup is cached and refreshed lazily: `sessionController.list()` is the cheap projection that
 * already carries `cwd` for every visible session, and it is the same call `/resume` makes. A cache
 * miss costs one list, not one per card.
 *
 * The session's **title** comes from a separate read, because the list projection does not carry one —
 * a title lives in the session's own log, which is why the caller passes a resolver.
 *
 * @module src/channels/feishu/bridge/session/workspace
 */

import { basename } from 'node:path';
import { engineOfSession } from '../../../../engines/catalog.js';
import { isPlaceholderTitle } from '../../../../shared/session-title.js';

/** How long a resolved label is trusted before the listing is read again. */
const CACHE_TTL_MS = 30_000;
/** The least time between two listings forced by unknown sessions, so a burst cannot hammer the Host. */
const MISS_REFRESH_MIN_MS = 2_000;

export class SessionWorkspaces {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {import('@deepseek-ai/cordis').Context} options.ctx
   * @param {{debug: Function, warn: Function}} options.log
   * @param {(sessionIds: string[]) => Promise<Map<string, string>>} [options.titles]
   *   Reads session titles in one call, where the host has one.
   * @param {number} [options.ttlMs]
   */
  constructor({ ctx, log, titles, ttlMs = CACHE_TTL_MS }: any) {
    this.ctx = ctx;
    this.log = log;
    /** `(sessionIds) => Promise<Map<sessionId, title>>`, from the Harness. */
    this.titles = titles;
    this.ttlMs = ttlMs;
    this.cache = new Map<any, any>();
    this.fetchedAt = 0;
    this.pending = undefined;
  }

  /**
   * The directory a session works in, or undefined when it cannot be determined.
   *
   * Never throws and never blocks a card: an unknown session simply has no label, which costs a line
   * rather than a reply.
   *
   * @param {string|undefined} sessionId
   * @returns {Promise<{cwd?: string, name?: string} | undefined>}
   */
  async label(sessionId) {
    if (!sessionId) return undefined;
    if (this.stale()) await this.refresh();
    const found = this.cache.get(sessionId);
    if (found) return found;
    // **A miss on a fresh listing is a new session.** Its first card opens seconds after it is created,
    // inside the TTL of a listing that predates it, and a header with no workspace on the first reply
    // is the one a reader actually looks at. One extra read per unknown session, never per card: the
    // miss is remembered so a session the Host genuinely does not list cannot re-read on every frame.
    if (this.cache.has(sessionId) || Date.now() - this.fetchedAt < MISS_REFRESH_MIN_MS) return undefined;
    await this.refresh();
    if (!this.cache.has(sessionId)) this.cache.set(sessionId, undefined);
    return this.cache.get(sessionId);
  }

  /** The short name a card shows, falling back to the full path and then to nothing. */
  async shortName(sessionId) {
    const found = await this.label(sessionId);
    return found?.name ?? found?.cwd;
  }

  /**
   * Both halves of the card's context line: where the work is happening, and what it is about.
   *
   * Resolved together because they are shown together, and because both are needed before the card
   * exists — a header that appears a second later is a header the reader has already scrolled past.
   *
   * @param {string|undefined} sessionId
   * @returns {Promise<{workspace?: string, title?: string, cwd?: string}>}
   */
  async describe(sessionId) {
    if (!sessionId) return {};
    const [found, titles] = await Promise.all([
      this.label(sessionId),
      this.titles
        ? Promise.resolve(this.titles([sessionId])).catch((error) => {
            this.log.debug('could not read a session title', { error: String(error?.message ?? error) });
            return undefined;
          })
        : undefined,
    ]);
    // **The directory travels with the name.** Anything this channel resolves out of the workspace —
    // a picture the answer references — has to be confined to the session's own directory, and the
    // label lookup is where that directory is already known.
    const context: any = {
      workspace: found?.name ?? found?.cwd,
      ...(found?.cwd ? { cwd: found.cwd } : {}),
      ...(found?.engine ? { engine: found.engine } : {}),
    };
    if (titles) {
      const title = String(titles?.get?.(sessionId) ?? titles?.[sessionId] ?? '').trim();
      // The Harness names an untouched session after its own id, and channel-created sessions start
      // with a placeholder. Neither tells the reader what the conversation is about.
      if (title && title !== sessionId && !isPlaceholderTitle(title)) context.title = title.slice(0, 60);
    }
    return context;
  }

  stale() {
    return Date.now() - this.fetchedAt > this.ttlMs;
  }

  /** Re-read the session listing. Concurrent callers share one read. */
  async refresh() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      try {
        const controller = this.ctx.get('sessionController');
        if (!controller) return;
        const { items } = await controller.list({});
        const next = new Map<any, any>();
        for (const item of items ?? []) {
          if (!item?.sessionId) continue;
          const cwd = typeof item.cwd === 'string' && item.cwd ? item.cwd : undefined;
          const fromId = engineOfSession(item.sessionId);
          const listed = typeof item.engine === 'string' ? item.engine.trim().toLowerCase() : '';
          const engine = fromId !== 'dsh' ? fromId : listed || 'dsh';
          next.set(item.sessionId, { ...(cwd ? { cwd, name: basename(cwd) || cwd } : {}), engine });
        }
        this.cache = next;
        this.fetchedAt = Date.now();
      } catch (error) {
        // A workspace label is decoration; failing to read it must never affect a reply.
        this.log.debug('could not read session workspaces', { error: String(error?.message ?? error) });
      } finally {
        this.pending = undefined;
      }
    })();
    return this.pending;
  }

}
