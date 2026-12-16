/**
 * DeepSeek Harness Desktop WebSocket Mux & Native Session Sync (`src/engines/dsh/desktop-mux.ts`).
 *
 * Connects to the local DeepSeek Harness Desktop daemon (`ws://127.0.0.1:19387/api/remote.mux`)
 * to synchronize live sessions, model catalogs, and streaming events.
 *
 * @module src/engines/dsh/desktop-mux
 */

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isPlaceholderTitle, sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';

const execFileAsync = promisify(execFile);

let sharedDiscoveredAuthority: string | null = null;
let sharedDiscoveredAt = 0;
let sharedDiscoveryPromise: Promise<string | null> | null = null;

const DESKTOP_RECONNECT_BASE_MS = 3_000;
const DESKTOP_RECONNECT_MAX_MS = 60_000;

export const dshDesktopMuxMethods = {
  /**
   * Asynchronously discover the local `127.0.0.1:<port>` authority of a running DeepSeek Harness
   * Desktop Host process (`@deepseek-ai/dsh-desktop-host` launches with `--host 127.0.0.1 --port 0`).
   * Never blocks the Node.js event loop.
   */
  async discoverDesktopAuthority(this: any, force = false): Promise<string> {
    if (this.disposed || this.hasNativeHost() || this.env.DSH_DISABLE_DESKTOP_BRIDGE === '1') {
      return this.desktopAuthority;
    }
    const explicit = this.env.DSH_DESKTOP_AUTHORITY?.trim();
    if (explicit) {
      this.desktopAuthority = explicit;
      return explicit;
    }
    if (!force && this.desktopMuxConnected && this.desktopAuthority) {
      return this.desktopAuthority;
    }
    const now = Date.now();
    if (!force && sharedDiscoveredAuthority && now - sharedDiscoveredAt < 15_000) {
      if (this.desktopAuthority !== sharedDiscoveredAuthority) {
        this.desktopAuthority = sharedDiscoveredAuthority;
        this._cachedDesktopAuthCookie = null;
        this._cachedDesktopAuthCookieExp = 0;
      }
      return this.desktopAuthority;
    }
    if (!force && sharedDiscoveryPromise) {
      const found = await sharedDiscoveryPromise;
      if (found && this.desktopAuthority !== found) {
        this.desktopAuthority = found;
        this._cachedDesktopAuthCookie = null;
        this._cachedDesktopAuthCookieExp = 0;
      }
      return this.desktopAuthority;
    }

    sharedDiscoveryPromise = (async () => {
      try {
        if (process.platform !== 'win32') {
          const { stdout: pidsOut } = await execFileAsync('pgrep', ['-f', 'dsh-desktop-host/lib/index.js'], {
            encoding: 'utf8',
            timeout: 800,
          });
          const pids = String(pidsOut ?? '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => /^\d+$/.test(s));
          for (const pid of pids) {
            try {
              const { stdout: lsofOut } = await execFileAsync(
                'lsof',
                ['-a', '-p', pid, '-iTCP', '-sTCP:LISTEN', '-Fn', '-P', '-n'],
                {
                  encoding: 'utf8',
                  timeout: 800,
                },
              );
              const match = String(lsofOut ?? '').match(/^n(?:127\.0\.0\.1|\*|localhost):(\d+)$/m);
              if (match?.[1]) {
                const found = `127.0.0.1:${match[1]}`;
                sharedDiscoveredAuthority = found;
                sharedDiscoveredAt = Date.now();
                return found;
              }
            } catch {
              // Try next candidate PID
            }
          }
        }
      } catch {
        // Desktop host not running or pgrep/lsof unavailable
      } finally {
        sharedDiscoveredAt = Date.now();
        sharedDiscoveryPromise = null;
      }
      return null;
    })();

    const found = await sharedDiscoveryPromise;
    if (found && this.desktopAuthority !== found) {
      this.desktopAuthority = found;
      this._cachedDesktopAuthCookie = null;
      this._cachedDesktopAuthCookieExp = 0;
    }
    return this.desktopAuthority;
  },

  /**
   * Generate the `dsh-auth-<sha256(authority)>` cookie signed with the secret in `~/.dsh/.credentials.yaml`
   * (`client-connection/browser-session`), matching `@deepseek-ai/dsh-client-connection`.
   *
   * @returns {string | null}
   */
  readDesktopAuthCookie(this: any) {
    if (this.env.DSH_DISABLE_DESKTOP_BRIDGE === '1') return null;
    if (!this.env.DSH_DESKTOP_AUTHORITY && sharedDiscoveredAuthority) {
      this.desktopAuthority = sharedDiscoveredAuthority;
    }
    const authority = this.desktopAuthority;
    const now = Date.now();
    if (
      this._cachedDesktopAuthCookie &&
      this._cachedDesktopAuthCookieExp > now &&
      this._cachedDesktopAuthAuthority === authority
    ) {
      return this._cachedDesktopAuthCookie;
    }
    try {
      const home = this.env.HOME?.trim() || this.env.USERPROFILE?.trim() || homedir();
      const dshHome = this.env.DSH_HOME?.trim() || join(home, '.dsh');
      const credFile = join(dshHome, '.credentials.yaml');
      if (!existsSync(credFile)) return null;
      const text = readFileSync(credFile, 'utf8');
      const match = text.match(
        /client-connection\/browser-session:[\s\S]*?secret:\s*["']?([A-Za-z0-9_-]{20,})["']?/,
      );
      if (!match?.[1]) return null;
      const secret = Buffer.from(match[1], 'base64url');
      if (secret.byteLength !== 32) return null;
      const cookieName = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`;
      const issuedAt = now;
      const expiresAt = issuedAt + 86_400_000;
      const body = Buffer.from(
        JSON.stringify({ version: 1, authority, issuedAt, expiresAt }),
        'utf8',
      ).toString('base64url');
      const sig = createHmac('sha256', secret).update(body).digest('base64url');
      const cookie = `${cookieName}=v1.${body}.${sig}`;
      this._cachedDesktopAuthCookie = cookie;
      this._cachedDesktopAuthCookieExp = now + 300_000;
      this._cachedDesktopAuthAuthority = authority;
      return cookie;
    } catch {
      return null;
    }
  },

  /**
   * Call a unary HTTP RPC endpoint on the running DeepSeek Harness Desktop Host.
   *
   * @param {string} endpoint
   * @param {Record<string, any>} [args]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  async callDesktopRpc(this: any, endpoint, args: any = {}, timeoutMs = 15_000) {
    if (!this.env.DSH_DESKTOP_AUTHORITY && !this.desktopMuxConnected) {
      await this.discoverDesktopAuthority(false);
    }
    let cookie = this.readDesktopAuthCookie();
    if (!cookie) throw new Error('DSH Desktop auth cookie unavailable');
    const doFetch = () =>
      fetch(`http://${this.desktopAuthority}/api/${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: this.desktopAuthority,
          Origin: `http://${this.desktopAuthority}`,
          Cookie: cookie,
        },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method: endpoint,
          payload: { args },
        }),
        signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    let res;
    try {
      res = await doFetch();
    } catch (fetchErr) {
      if (!this.env.DSH_DESKTOP_AUTHORITY) {
        const prevAuth = this.desktopAuthority;
        const nextAuth = await this.discoverDesktopAuthority(true);
        if (nextAuth && nextAuth !== prevAuth) {
          cookie = this.readDesktopAuthCookie();
          if (cookie) res = await doFetch();
        }
      }
      if (!res) throw fetchErr;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.result?.ok) {
      const errMsg = data?.result?.error?.message || `DSH Desktop RPC ${endpoint} failed (${res.status})`;
      const err: any = /** @type {Error & { code?: string }} */ (new Error(errMsg));
      if (data?.result?.error?.code) err.code = data.result.error.code;
      throw err;
    }
    return data.result.value;
  },

  scheduleDesktopReconnect(this: any) {
    if (this.disposed || this.hasNativeHost() || this.desktopReconnectTimer) return;
    if (this.env.DSH_DISABLE_DESKTOP_BRIDGE === '1') return;
    // Back off while Desktop stays away (3s, 6s, 12s … capped at a minute); `onopen` resets the count.
    const attempt = this.desktopReconnectAttempts ?? 0;
    this.desktopReconnectAttempts = attempt + 1;
    const delayMs = Math.min(DESKTOP_RECONNECT_MAX_MS, DESKTOP_RECONNECT_BASE_MS * 2 ** Math.min(attempt, 5));
    this.desktopReconnectTimer = setTimeout(() => {
      this.desktopReconnectTimer = null;
      if (this.disposed) return;
      // After a failed attempt the Desktop host may have restarted on a new port: look it up again
      // instead of dialling the address that just failed.
      if (attempt > 0 && !this.env.DSH_DESKTOP_AUTHORITY) {
        void this.discoverDesktopAuthority(true)
          .catch(() => {})
          .finally(() => {
            if (!this.disposed) this.startDesktopMux();
          });
        return;
      }
      this.startDesktopMux();
    }, delayMs);
    this.desktopReconnectTimer.unref?.();
  },

  startDesktopMux(this: any) {
    if (this.disposed || this.hasNativeHost() || typeof globalThis.WebSocket !== 'function') return;
    if (this.desktopWs || this._startingDesktopMux) return;
    if (!this.env.DSH_DESKTOP_AUTHORITY && !sharedDiscoveredAuthority) {
      this._startingDesktopMux = true;
      void this.discoverDesktopAuthority()
        .catch(() => {})
        .finally(() => {
          this._startingDesktopMux = false;
          if (!this.disposed && !this.desktopWs) {
            this._openDesktopMuxSocket();
          }
        });
      return;
    }
    this._openDesktopMuxSocket();
  },

  _openDesktopMuxSocket(this: any) {
    if (this.disposed || this.hasNativeHost() || typeof globalThis.WebSocket !== 'function') return;
    if (this.desktopWs) return;
    // No login cookie yet (Desktop not signed in): try again later rather than giving up until some
    // unrelated call happens to restart the mux.
    const cookie = this.readDesktopAuthCookie();
    if (!cookie) {
      this.scheduleDesktopReconnect();
      return;
    }

    let ws: any;
    try {
      const WsCtor: any = globalThis.WebSocket;
      ws = new WsCtor(`ws://${this.desktopAuthority}/api/remote.mux`, {
        headers: {
          Host: this.desktopAuthority,
          Origin: `http://${this.desktopAuthority}`,
          Cookie: cookie,
        },
      });
    } catch {
      this.scheduleDesktopReconnect();
      return;
    }

    this.desktopWs = ws;

    ws.onopen = async () => {
      if (this.desktopWs !== ws || this.disposed) return;
      this.desktopMuxConnected = true;
      this.desktopReconnectAttempts = 0;
      try {
        ws.send(JSON.stringify({ type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } }));
        ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'control',
            endpoint: 'session/control',
            payload: { args: {} },
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'workspace',
            endpoint: 'workspace/follow',
            payload: { args: {} },
          }),
        );
        for (const [sid, sub] of this.followedDesktopSessions.entries()) {
          if (sub.openedOnWs === ws) continue;
          sub.openedOnWs = ws;
          ws.send(
            JSON.stringify({
              type: 'open',
              streamId: sub.streamId,
              endpoint: 'session/follow',
              payload: {
                args: {
                  request: {
                    address: { kind: 'session', sessionId: sid },
                    assistantStream: true,
                  },
                },
              },
            }),
          );
        }
      } catch {
        // Socket closed mid-open
      }
      await this.ensureLoaded().catch(() => {});
      if (this.desktopWs !== ws || this.disposed) return;
      for (const sid of this.sessions.keys()) {
        this.knownDesktopSessions.add(sid);
      }
      try {
        void this.fetchModelCatalog().catch(() => {});
        await this.refreshDesktopSessionList({ initial: true });
      } catch {
        // Ignore initial list errors
      }
    };

    ws.onmessage = (ev) => {
      if (this.desktopWs !== ws || this.disposed) return;
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (!msg || msg.type !== 'item') return;
      this.handleDesktopMuxItem(msg.streamId, msg.value);
    };

    const onDisconnect = () => {
      if (this.desktopWs !== ws) return;
      this.desktopWs = null;
      this.desktopMuxConnected = false;
      this.desktopClientId = null;
      this.cancelDesktopHitl?.();
      for (const sub of this.followedDesktopSessions.values()) {
        sub.resolveSnapshot?.();
      }
      this.scheduleDesktopReconnect();
    };
    ws.onerror = onDisconnect;
    ws.onclose = onDisconnect;
  },

  /**
   * Ensure a `session/follow` stream is open on the Desktop mux for `sessionId`.
   *
   * @param {string} sessionId
   * @param {{ isNewDesktopSession?: boolean, cwd?: string }} [options]
   */
  async followDesktopSession(this: any, sessionId, { isNewDesktopSession = false, cwd }: any = {}) {
    if (!sessionId) return;
    const def = this.defaultModel();
    if (cwd) {
      let rec = this.sessions.get(sessionId);
      if (!rec) {
        rec = {
          sessionId,
          acpSessionId: sessionId,
          desktopBacked: true,
          cwd,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messageCount: 0,
          archived: false,
          provider: def.provider,
          model: def.model,
          events: [],
        };
        this.sessions.set(sessionId, rec);
      } else if (!rec.cwd) {
        rec.cwd = cwd;
      }
    }

    const existing = this.followedDesktopSessions.get(sessionId);
    if (existing) {
      if (isNewDesktopSession) existing.isNewDesktopSession = true;
      return existing.snapshotPromise;
    }

    let resolveSnapshot = () => {};
    const snapshotPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_500);
      timer.unref?.();
      resolveSnapshot = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    const streamId = `follow:${sessionId}`;
    const sub: any = { streamId, snapshotPromise, resolveSnapshot, isNewDesktopSession, openedOnWs: null };
    this.followedDesktopSessions.set(sessionId, sub);

    if (this.desktopMuxConnected && this.desktopWs) {
      sub.openedOnWs = this.desktopWs;
      try {
        this.desktopWs.send(
          JSON.stringify({
            type: 'open',
            streamId,
            endpoint: 'session/follow',
            payload: {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  assistantStream: true,
                },
              },
            },
          }),
        );
      } catch {
        resolveSnapshot();
      }
    } else if (!this.desktopWs && !this._startingDesktopMux) {
      this.startDesktopMux();
    }
    return snapshotPromise;
  },

  /**
   * @param {string} sessionId
   * @param {{ cwd?: string, origin?: string, parentSession?: string, isInitialSnapshot?: boolean }} [options]
   */
  onDesktopSessionDiscovered(this: any, sessionId, { cwd, origin, parentSession, isInitialSnapshot = false }: any = {}) {
    if (!sessionId) return;
    if (origin === 'subagent' || parentSession) return;
    const alreadyKnown = this.knownDesktopSessions.has(sessionId) || this.sessions.has(sessionId);
    this.knownDesktopSessions.add(sessionId);
    if ((this.pendingDesktopCreates ?? 0) > 0) {
      this.feishuCreatedSessions.add(sessionId);
    }
    const def = this.defaultModel();

    let rec = this.sessions.get(sessionId);
    if (!rec) {
      rec = {
        sessionId,
        acpSessionId: sessionId,
        desktopBacked: true,
        cwd: cwd || resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env }),
        header: { id: sessionId, cwd, origin, parentSession },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0,
        archived: false,
        provider: def.provider,
        model: def.model,
        events: [],
      };
      this.sessions.set(sessionId, rec);
    } else {
      if (cwd && !rec.cwd) rec.cwd = cwd;
      rec.desktopBacked = true;
      rec.header = { ...(rec.header ?? {}), id: sessionId, cwd: rec.cwd, origin, parentSession };
    }

    if (rec.cwd) {
      this.hostCtx?.get?.('workspaceRegistry')?.attachSession?.(rec.cwd, sessionId);
    }

    if (isInitialSnapshot || alreadyKnown || this.feishuCreatedSessions.has(sessionId)) {
      return;
    }

    // Newly created in DeepSeek Harness Desktop GUI!
    this.emitSessionCreated?.({
      id: sessionId,
      header: {
        cwd: rec.cwd,
        origin,
        parentSession,
      },
    });
    void this.followDesktopSession(sessionId, { isNewDesktopSession: true, cwd: rec.cwd });
  },

  cancelDesktopHitl(this: any, sessionId?: string): boolean {
    const map: Map<string, Set<() => void>> | undefined = this.pendingDesktopHitl;
    if (!map || map.size === 0) return false;
    if (!sessionId) {
      let hadAny = false;
      for (const set of [...map.values()]) {
        for (const fn of [...set]) {
          hadAny = true;
          fn();
        }
      }
      map.clear();
      return hadAny;
    }
    const normKey = String(sessionId).replace(/^session-/, '');
    const set = map.get(normKey);
    if (!set || set.size === 0) return false;
    map.delete(normKey);
    for (const fn of [...set]) {
      fn();
    }
    return true;
  },

  registerDesktopHitl(this: any, rawSessionId: string | undefined, cancelFn: () => void): () => void {
    const normKey = String(rawSessionId ?? '').replace(/^session-/, '');
    if (!normKey) return () => {};
    if (!this.pendingDesktopHitl) {
      this.pendingDesktopHitl = new Map<string, Set<() => void>>();
    }
    let set = this.pendingDesktopHitl.get(normKey);
    if (!set) {
      set = new Set<() => void>();
      this.pendingDesktopHitl.set(normKey, set);
    }
    set.add(cancelFn);
    return () => {
      const cur = this.pendingDesktopHitl?.get(normKey);
      if (!cur) return;
      cur.delete(cancelFn);
      if (cur.size === 0) this.pendingDesktopHitl.delete(normKey);
    };
  },

  handleDesktopMuxItem(this: any, streamId, value) {
    if (!value || typeof value !== 'object') return;

    if (streamId === 'events') {
      if (value.type === 'ready' && value.clientId) {
        this.desktopClientId = value.clientId;
        return;
      }
      if (value.type === 'emit') {
        if (value.event === 'api-session/added') {
          const item = value.args?.[0];
          if (item?.sessionId) {
            this.onDesktopSessionDiscovered(item.sessionId, {
              cwd: item.cwd,
              origin: item.origin,
              parentSession: item.parentSessionId,
              isInitialSnapshot: false,
            });
          }
          return;
        }
        if (value.event === 'api-session/status') {
          const arg0 = value.args?.[0];
          const sid = typeof arg0 === 'string' ? arg0 : arg0?.sessionId;
          const running = typeof arg0 === 'string' ? Boolean(value.args?.[1]) : Boolean(arg0?.running);
          if (sid && running && !this.followedDesktopSessions.has(sid)) {
            const isBrandNew = !this.knownDesktopSessions.has(sid) && !this.sessions.has(sid);
            void this.followDesktopSession(sid, { isNewDesktopSession: isBrandNew });
          }
          return;
        }
        return;
      }
      if (value.type === 'waterfall' && this.desktopClientId && value.eventId) {
        const clientId = this.desktopClientId;
        const eventId = value.eventId;
        if (value.event === 'approval/request' && typeof this.requestApproval === 'function') {
          const req = value.request ?? {};
          const agentSid = req.agent?.id ?? value.agentId;
          const ac = new AbortController();
          let settled = false;
          const sendApprovalOutcome = (outcome: Record<string, any>) => {
            if (settled) return;
            settled = true;
            unregister();
            void this.callDesktopRpc('$events/result', {
              clientId,
              eventId,
              outcome,
            }).catch(() => {});
          };
          const unregister = this.registerDesktopHitl(agentSid, () => {
            ac.abort();
            sendApprovalOutcome({ kind: 'result', value: 'cancelled' });
          });
          void this.requestApproval({
            ...req,
            agent: req.agent ?? { id: agentSid },
            signal: ac.signal,
          })
            .then((decision) => {
              if (ac.signal.aborted || decision === 'cancelled') {
                sendApprovalOutcome({ kind: 'result', value: 'cancelled' });
                return;
              }
              sendApprovalOutcome({ kind: 'result', value: decision || 'allowed-once' });
            })
            .catch(() => {
              if (ac.signal.aborted) {
                sendApprovalOutcome({ kind: 'result', value: 'cancelled' });
              } else {
                sendApprovalOutcome({ kind: 'next' });
              }
            });
          return;
        }
        if (value.event === 'user-questions/request' && typeof this.requestQuestion === 'function') {
          const req = value.request ?? {};
          const rawQuestionSid = req.sessionId || req.agent?.id || value.agentId;
          const questionSid = this.resolvePublicSessionId?.(rawQuestionSid, req.toolCallId) ?? rawQuestionSid;
          const qRec = questionSid ? this.sessions.get(questionSid) : undefined;
          const qCwd = qRec?.cwd || process.cwd();
          const rawQuestions = Array.isArray(req.questions) ? req.questions : [];
          const reviewMeta = this.prepareDshPlanReview?.({
            sessionId: questionSid,
            cwd: qCwd,
            questions: rawQuestions,
          });
          const ac = new AbortController();
          let settled = false;
          const abortedOutcome = {
            kind: 'rejected',
            error: {
              name: 'UserQuestionError',
              code: 'ASK_ABORTED',
              message: 'ask_user_question was aborted before the user answered',
            },
          };
          const sendQuestionOutcome = (outcome: Record<string, any>) => {
            if (settled) return;
            settled = true;
            unregister();
            void this.callDesktopRpc('$events/result', {
              clientId,
              eventId,
              outcome,
            }).catch(() => {});
          };
          const unregister = this.registerDesktopHitl(questionSid, () => {
            ac.abort();
            sendQuestionOutcome(abortedOutcome);
          });
          void this.requestQuestion({
            ...req,
            sessionId: questionSid,
            ...(reviewMeta ? { questions: reviewMeta.questions } : {}),
            ...(reviewMeta?.planFile ? { planFile: reviewMeta.planFile } : {}),
            signal: ac.signal,
          })
            .then((ans) => {
              if (ac.signal.aborted || ans?.cancelled) {
                sendQuestionOutcome(abortedOutcome);
                return;
              }
              if (reviewMeta && typeof this.finalizeDshPlanReviewAnswer === 'function') {
                const finalized = this.finalizeDshPlanReviewAnswer(ans, reviewMeta);
                if (finalized.approved) {
                  if (qRec) qRec.planMode = false;
                  const desktopSid = qRec?.desktopSessionId || rawQuestionSid;
                  if (finalized.extraNote && desktopSid) {
                    void this.callDesktopRpc(
                      'session/prompt',
                      {
                        request: {
                          sessionId: desktopSid,
                          text: `用户批准计划时的补充要求：${finalized.extraNote}`,
                          mode: 'steer',
                        },
                      },
                      5_000,
                    ).catch(() => {});
                  }
                }
                sendQuestionOutcome({ kind: 'result', value: finalized.answer });
                return;
              }
              sendQuestionOutcome({ kind: 'result', value: ans ?? { answers: [] } });
            })
            .catch(() => {
              sendQuestionOutcome(abortedOutcome);
            });
          return;
        }
        void this.callDesktopRpc('$events/result', {
          clientId,
          eventId,
          outcome: { kind: 'next' },
        }).catch(() => {});
        return;
      }
      return;
    }

    if (streamId === 'control') {
      if (value.type === 'baseline' && value.value?.projections && typeof value.value.projections === 'object') {
        for (const [sid, block] of Object.entries(value.value.projections as Record<string, any>)) {
          const rec = this.sessions.get(sid);
          if (!rec) continue;
          const nextTurn = block?.values?.inbox?.['next-turn'];
          if (Array.isArray(nextTurn)) {
            rec.desktopInboxNextTurn = [...nextTurn];
          }
          if (block?.values?.goal !== undefined) {
            rec.desktopGoal = block.values.goal;
          }
          if (Array.isArray(block?.values?.subagentCatalog)) {
            rec.desktopSubagentCatalog = [...block.values.subagentCatalog];
          }
          if (block?.values?.plan !== undefined) {
            rec.planMode = Boolean(block.values.plan?.active ?? block.values.plan);
          }
          if (Array.isArray(block?.values?.todos)) {
            rec.todos = [...block.values.todos];
          }
        }
        return;
      }
      if (value.type === 'projection' && value.sessionId) {
        const sessionId = value.sessionId;
        const rec = this.sessions.get(sessionId);
        if (value.key === 'inbox' && rec) {
          const nextTurn = value.value?.['next-turn'];
          if (Array.isArray(nextTurn)) {
            rec.desktopInboxNextTurn = [...nextTurn];
          }
          return;
        }
        if (value.key === 'subagentCatalog' && rec) {
          rec.desktopSubagentCatalog = Array.isArray(value.value) ? [...value.value] : [];
          return;
        }
        if (value.key === 'plan' && rec) {
          rec.planMode = Boolean(value.value?.active ?? value.value);
          return;
        }
        if (value.key === 'todos' && rec) {
          const todos = Array.isArray(value.value) ? value.value : value.value?.todos;
          if (Array.isArray(todos)) {
            rec.todos = [...todos];
            this.emitSessionEvent?.(
              { id: sessionId, cwd: rec?.cwd || process.cwd() },
              {
                type: 'todo/write',
                seq: value.seq || this.seqCounter++,
                data: { todos: rec.todos },
              },
            );
          }
          return;
        }
        if (value.key === 'goal') {
          const gVal = value.value ?? null;
          if (rec) rec.desktopGoal = gVal;
          this.emitSessionEvent?.(
            { id: sessionId, cwd: rec?.cwd || process.cwd() },
            {
              type: 'goal/change',
              seq: value.seq || this.seqCounter++,
              data: gVal?.goal
                ? { goal: gVal.goal, roundsStarted: gVal.roundsStarted ?? 0 }
                : { operation: 'clear' },
            },
          );
          return;
        }
        if (value.key === 'title') {
          const rawTitle = typeof value.value === 'string' ? value.value : value.value?.title;
          const newTitle = sanitizeModelSessionTitle(rawTitle);
          if (newTitle) {
            if (rec) {
              rec.title = newTitle;
              rec.updatedAt = Date.now();
            }
            this.emitSessionEvent?.(
              { id: sessionId, cwd: rec?.cwd || process.cwd() },
              {
                type: 'session/title',
                seq: value.seq || this.seqCounter++,
                data: { title: newTitle, source: value.value?.source || 'auto' },
              },
            );
          }
        } else if (value.key === 'modelSelection' && rec) {
          const ms = value.value;
          const sel = ms?.next ?? ms?.pending ?? ms?.lastUsed;
          if (sel?.provider) rec.provider = sel.provider;
          if (sel?.model) {
            rec.model = sel.model;
            rec._hasExplicitModel = true;
          }
          if (sel?.reasoningEffort) rec.reasoningEffort = sel.reasoningEffort;
        } else if (value.key === 'agentPreset' && typeof value.value === 'string' && rec) {
          rec.presetId = value.value;
        } else if (value.key === 'contextPressure' && value.value && rec) {
          const pressure = value.value;
          const used = Number(pressure.projectedTokens ?? pressure.surfaceTokens ?? pressure.pressureTokens) || 0;
          if (used > 0) rec.contextUsedTokens = used;
          if (Number(pressure.contextWindow) > 0) rec.contextSize = Number(pressure.contextWindow);
        } else if (value.key === 'turnBoundary' && value.value && rec) {
          const turns = Number(value.value.lastTurn) || 0;
          if (turns > (rec.messageCount ?? 0)) rec.messageCount = turns;
        }
      }
      return;
    }

    if (streamId === 'workspace') {
      const wsReg = this.hostCtx?.get?.('workspaceRegistry');
      wsReg?.loadSync?.();
      const payload = value?.value && typeof value.value === 'object' ? value.value : value;
      const archivedIds = Array.isArray(payload?.archivedSessionIds) ? payload.archivedSessionIds : null;
      const archivedSet = archivedIds ? new Set<any>(archivedIds) : this.readNativeArchivedSet();
      if (archivedIds) {
        for (const sid of archivedIds) {
          if (typeof sid === 'string') {
            wsReg?.markArchived?.(sid);
            const existing = this.sessions.get(sid);
            if (existing) existing.archived = true;
          }
        }
      }
      const isInitial = value.type === 'baseline' || value.type === 'snapshot';
      const items = Array.isArray(payload?.items)
        ? payload.items
        : Array.isArray(payload?.workspaces)
          ? payload.workspaces
          : value.type === 'upsert' && value.workspace
            ? [value.workspace]
            : [];
      for (const ws of items) {
        for (const sid of ws?.sessionIds ?? []) {
          if (archivedSet.has(sid)) continue;
          this.onDesktopSessionDiscovered(sid, { cwd: ws.path, isInitialSnapshot: isInitial });
        }
      }
      return;
    }

    if (typeof streamId === 'string' && streamId.startsWith('job:')) {
      const meta = this.desktopJobStreams?.get(streamId);
      if (!meta) return;
      if (value.type === 'output' && Array.isArray(value.chunks) && value.chunks.length > 0) {
        const delta = value.chunks
          .filter((c: any) => c && c.stream !== 'log' && typeof c.data === 'string' && c.data)
          .map((c: any) => c.data)
          .join('');
        if (delta) {
          const rec = this.sessions.get(meta.sessionId);
          this.emitSessionEvent?.(
            { id: meta.sessionId, cwd: rec?.cwd || process.cwd() },
            {
              type: 'tool/progress',
              seq: this.seqCounter++,
              data: {
                callId: meta.callId,
                name: meta.toolName || 'bash',
                delta,
              },
            },
          );
        }
        return;
      }
      if (value.type === 'status' && value.status && value.status !== 'running') {
        this.desktopJobStreams?.delete(streamId);
        try {
          this.desktopWs?.send(JSON.stringify({ type: 'cancel', streamId }));
        } catch {
          // Ignore
        }
      }
      return;
    }

    if (typeof streamId === 'string' && streamId.startsWith('follow:')) {
      const sessionId = streamId.slice('follow:'.length);
      const sub = this.followedDesktopSessions.get(sessionId);
      const def = this.defaultModel();
      let rec = this.sessions.get(sessionId);
      if (!rec) {
        rec = {
          sessionId,
          acpSessionId: sessionId,
          desktopBacked: true,
          cwd: resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env }),
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messageCount: 0,
          archived: false,
          provider: def.provider,
          model: def.model,
          events: [],
        };
        this.sessions.set(sessionId, rec);
      }

      // `turn/end` waits for the workspace diff so Feishu can render changes before closing the
      // card. Keep every later item behind that terminal event; otherwise Desktop can emit the next
      // `turn/start` immediately and make the reply queue consume the two turn boundaries backwards.
      if (sub?.terminalPending) {
        sub.pendingItems ??= [];
        sub.pendingItems.push(value);
        return;
      }

      if (value.type === 'snapshot') {
        if (value.header?.cwd) rec.cwd = value.header.cwd;
        rec.header = value.header ?? rec.header;
        const projVals = value.projections?.values;
        const rawTitle = projVals?.title;
        const projTitle = sanitizeModelSessionTitle(
          typeof rawTitle === 'string' ? rawTitle : rawTitle?.title,
        );
        if (projTitle) rec.title = projTitle;
        const ms = projVals?.modelSelection;
        const projModel = ms?.next ?? ms?.pending ?? ms?.lastUsed;
        if (projModel?.provider && projModel?.model) {
          rec.provider = projModel.provider;
          rec.model = projModel.model;
          rec._hasExplicitModel = true;
          if (projModel.reasoningEffort) rec.reasoningEffort = projModel.reasoningEffort;
        }
        const pressure = projVals?.contextPressure;
        const snapTokens = Number(pressure?.projectedTokens ?? pressure?.surfaceTokens ?? pressure?.pressureTokens) || 0;
        if (snapTokens > 0) rec.contextUsedTokens = snapTokens;
        if (Number(pressure?.contextWindow) > 0) rec.contextSize = Number(pressure.contextWindow);
        const snapTurns = Number(projVals?.turnBoundary?.lastTurn ?? projVals?.sessionStats?.turns) || 0;
        if (snapTurns > (rec.messageCount ?? 0)) rec.messageCount = snapTurns;
        if (Array.isArray(projVals?.inbox?.['next-turn'])) {
          rec.desktopInboxNextTurn = [...projVals.inbox['next-turn']];
        }
        if (projVals?.goal !== undefined) {
          rec.desktopGoal = projVals.goal;
        }
        if (Array.isArray(projVals?.subagentCatalog)) {
          rec.desktopSubagentCatalog = [...projVals.subagentCatalog];
        }
        if (projVals?.plan !== undefined) {
          rec.planMode = Boolean(projVals.plan?.active ?? projVals.plan);
        }
        if (Array.isArray(projVals?.todos)) {
          rec.todos = [...projVals.todos];
        }
        sub?.resolveSnapshot?.();

        if (sub?.isNewDesktopSession) {
          sub.isNewDesktopSession = false;
          const rawRecords = Array.isArray(value.records) ? value.records : [];
          const records = rawRecords
            .map((r) => (r?.type === 'event' && r?.event ? r.event : r))
            .filter(Boolean);
          let lastStartIdx = -1;
          for (let i = records.length - 1; i >= 0; i--) {
            if (records[i]?.type === 'turn/start') {
              lastStartIdx = i;
              break;
            }
          }
          const latestTurnRecords = lastStartIdx >= 0 ? records.slice(lastStartIdx + 1) : records;
          const hasStartedTurn =
            Boolean(value.assistantStream) ||
            lastStartIdx >= 0 ||
            records.some((r) => r?.type === 'user/message');
          if (hasStartedTurn && !rec.hasEmittedTurnStart) {
            rec.hasEmittedTurnStart = true;
            const sessionObj = { id: sessionId, cwd: rec.cwd, header: rec.header };
            this.emitSessionEvent?.(sessionObj, {
              type: 'turn/start',
              seq: this.seqCounter++,
              data: { engine: 'dsh' },
            });
            if (Array.isArray(value.assistantStream?.frames)) {
              for (const frame of value.assistantStream.frames) {
                this.emitStream?.({ agent: { id: sessionId }, frame });
              }
            }
            for (const pastEvent of latestTurnRecords) {
              if (
                pastEvent?.type === 'tool/call' ||
                pastEvent?.type === 'tool/result' ||
                pastEvent?.type === 'assistant/message' ||
                pastEvent?.type === 'turn/end'
              ) {
                this.emitSessionEvent?.(sessionObj, pastEvent);
              }
            }
            if (projTitle) {
              this.emitSessionEvent?.(sessionObj, {
                type: 'session/title',
                seq: this.seqCounter++,
                data: { title: projTitle, source: 'auto' },
              });
            }
          }
        }
        return;
      }

      if (value.type === 'assistant-stream' && value.frame) {
        if (rec._suppressAutoWakeTurn) return;
        this.emitStream?.({
          agent: { id: sessionId },
          frame: value.frame,
        });
        return;
      }

      if (value.type === 'event' && value.event) {
        const ev = value.event;
        const sessionObj = { id: sessionId, cwd: rec.cwd, header: rec.header };
        const desktopSid = rec.desktopSessionId || sessionId;
        rec.updatedAt = Date.now();
        rec.events = Array.isArray(rec.events) ? rec.events : [];
        rec.events.push(ev);
        if (rec.events.length > 40) rec.events.splice(0, rec.events.length - 40);

        if (ev.type === 'goal/change') {
          rec.desktopGoal = ev.data?.goal
            ? { goal: ev.data.goal, roundsStarted: ev.data.roundsStarted ?? 0 }
            : null;
        }
        if (ev.type === 'plan/mode') {
          rec.planMode = Boolean(ev.data?.active);
        }
        if (ev.type === 'todo/write' && Array.isArray(ev.data?.todos)) {
          rec.todos = [...ev.data.todos];
        }
        if (ev.type === 'deliverables/presented') {
          const activeTurn = this.activeTurns.get(sessionId);
          if (activeTurn?.touchedFiles && Array.isArray(ev.data?.files)) {
            for (const f of ev.data.files) {
              const fPath = typeof f === 'string' ? f : String(f?.path ?? '').trim();
              if (fPath) activeTurn.touchedFiles.add(fPath);
            }
          }
        }
        if (ev.type === 'job/registered' && ev.data?.jobId && ev.data?.toolCall?.callId && this.desktopWsReady && this.desktopWs) {
          const jobId = String(ev.data.jobId);
          const jobStreamId = `job:${sessionId}:${jobId}`;
          this.desktopJobStreams ??= new Map<string, any>();
          if (!this.desktopJobStreams.has(jobStreamId)) {
            this.desktopJobStreams.set(jobStreamId, {
              sessionId,
              jobId,
              callId: String(ev.data.toolCall.callId),
              toolName: String(ev.data.toolCall.name || 'bash'),
            });
            try {
              this.desktopWs.send(
                JSON.stringify({
                  type: 'open',
                  streamId: jobStreamId,
                  endpoint: 'job/follow',
                  payload: { args: { request: { sessionId: desktopSid, jobId } } },
                }),
              );
            } catch {
              this.desktopJobStreams.delete(jobStreamId);
            }
          }
        }

        if (ev.type === 'user/message') {
          const srcKind = ev.data?.source?.kind;
          if (srcKind === 'user') {
            rec._stoppedUntilNextUserPrompt = false;
            rec._suppressAutoWakeTurn = false;
            rec.messageCount = (rec.messageCount ?? 0) + 1;
          } else if (
            rec._stoppedUntilNextUserPrompt &&
            srcKind &&
            !['runtime-context', 'model-selection', 'system-prompt', 'working-directory', 'user-approval', 'plan-mode', 'ptc-mode', 'tool-registry'].includes(srcKind)
          ) {
            rec._suppressAutoWakeTurn = true;
            void this.callDesktopRpc('session/cancel', { request: { sessionId: desktopSid } }, 3_000).catch(() => {});
            return;
          } else {
            rec.messageCount = (rec.messageCount ?? 0) + 1;
          }
        } else if (ev.type === 'model/selection' || ev.type === 'request/context') {
          if (ev.data?.provider) rec.provider = ev.data.provider;
          if (ev.data?.model) rec.model = ev.data.model;
          const total =
            Number(ev.data?.totalTokens ?? 0) ||
            Number(ev.data?.inputTokens ?? 0) + Number(ev.data?.outputTokens ?? 0);
          if (total > 0) rec.contextUsedTokens = total;
          if (Number(ev.data?.contextWindow) > 0) rec.contextSize = Number(ev.data.contextWindow);
        } else if (ev.type === 'turn/start') {
          if (rec._suppressAutoWakeTurn) {
            void this.callDesktopRpc('session/cancel', { request: { sessionId: desktopSid } }, 3_000).catch(() => {});
            return;
          }
          rec.hasEmittedTurnStart = true;
          if (rec.cwd) {
            void this.beginWorkspaceTurn?.(sessionId, rec.cwd);
          }
          this.activeTurns.set(sessionId, {
            turnId: `dsh-turn-${Date.now()}`,
            step: 1,
            attemptId: `dsh-attempt-${Date.now()}-1`,
            fullText: '',
            touchedFiles: new Set<any>(),
          });
        } else if (ev.type === 'tool/call') {
          if (rec._suppressAutoWakeTurn) return;
          const activeTurn = this.activeTurns.get(sessionId);
          const toolName = String(ev.data?.name ?? '').toLowerCase();
          if (activeTurn && /^(bash|run_terminal_cmd|terminal|shell|exec)$/.test(toolName)) {
            activeTurn.hadShellCalls = true;
          }
          if (activeTurn?.touchedFiles && /^(edit|write|delete|multi_edit|notebook_edit|apply_patch)$/.test(toolName)) {
            const args = ev.data?.arguments ?? ev.data?.args ?? {};
            const filePath = String(
              args.path ?? args.file_path ?? args.filePath ?? args.target_file ?? args.notebook_path ?? '',
            ).trim();
            if (filePath) activeTurn.touchedFiles.add(filePath);
          } else if (activeTurn?.touchedFiles && toolName === 'present') {
            const rawArgs = ev.data?.arguments ?? ev.data?.args ?? {};
            const parsedArgs =
              typeof rawArgs === 'string'
                ? (() => {
                    try {
                      return JSON.parse(rawArgs);
                    } catch {
                      return {};
                    }
                  })()
                : rawArgs;
            if (Array.isArray(parsedArgs?.files)) {
              for (const f of parsedArgs.files) {
                const fPath = typeof f === 'string' ? f : String(f?.path ?? '').trim();
                if (fPath) activeTurn.touchedFiles.add(fPath);
              }
            }
          }
        } else if (ev.type === 'workspace/changes' && !this.hasNativeHost()) {
          // In standalone mode, Desktop's raw `workspace/changes` event only carries a `seq`
          // in the Desktop daemon's own store; our `turn/end` handler captures the per-turn diff
          // into `StandaloneWorkspaceChanges` and emits `workspace/changes` with local records.
          return;
        } else if (ev.type === 'session/title' && ev.data?.title) {
          const cleanEvTitle = sanitizeModelSessionTitle(ev.data.title);
          if (cleanEvTitle) rec.title = cleanEvTitle;
        } else if (ev.type === 'agent/inbox/spliced' && ev.data?.target === 'next-turn') {
          const list = Array.isArray(rec.desktopInboxNextTurn) ? [...rec.desktopInboxNextTurn] : [];
          const start = Math.min(Math.max(0, Number(ev.data.start ?? list.length)), list.length);
          // DSH's durable event uses `removedCount` for the splice deletion; `deleteCount` is absent.
          // Reading only `deleteCount` left every consumed message in the mirror, so the card kept
          // showing 「排队 1 条」 after the message had already started.
          const delCount = Math.max(0, Number(ev.data.removedCount ?? ev.data.deleteCount ?? 0));
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : [];
          if (inserted.length > 0) {
            if (inserted.some((m) => m?.source?.kind === 'user')) {
              rec._stoppedUntilNextUserPrompt = false;
              rec._suppressAutoWakeTurn = false;
            } else if (
              rec._stoppedUntilNextUserPrompt &&
              inserted.every((m) => m?.source?.kind && m.source.kind !== 'user')
            ) {
              rec._suppressAutoWakeTurn = true;
              rec.desktopInboxNextTurn = [];
              for (const item of inserted) {
                if (item?.id) {
                  void this.callDesktopRpc(
                    'session/updateQueue',
                    { request: { sessionId: desktopSid, itemId: item.id, action: { kind: 'remove' } } },
                    3_000,
                  ).catch(() => {});
                }
              }
              void this.callDesktopRpc('session/cancel', { request: { sessionId: desktopSid } }, 3_000).catch(() => {});
              return;
            }
          }
          list.splice(start, delCount, ...inserted);
          rec.desktopInboxNextTurn = list;
        } else if (ev.type === 'agent/inbox/spliced' && ev.data?.target === 'next-step') {
          // A `next-step` splice means the running turn took those items out of the next-turn queue.
          const consumed = new Set(
            (Array.isArray(ev.data.inserted) ? ev.data.inserted : [])
              .map((item: any) => item?.id)
              .filter(Boolean),
          );
          if (consumed.size > 0 && Array.isArray(rec.desktopInboxNextTurn)) {
            rec.desktopInboxNextTurn = rec.desktopInboxNextTurn.filter((item: any) => !consumed.has(item?.id));
          }
        } else if (ev.type === 'turn/end') {
          if (this.desktopJobStreams) {
            for (const key of [...this.desktopJobStreams.keys()]) {
              if (key.startsWith(`job:${sessionId}:`)) {
                this.desktopJobStreams.delete(key);
                try {
                  this.desktopWs?.send(JSON.stringify({ type: 'cancel', streamId: key }));
                } catch {
                  // Ignore
                }
              }
            }
          }
          if (rec._suppressAutoWakeTurn) {
            rec._suppressAutoWakeTurn = false;
            this.activeTurns.delete(sessionId);
            return;
          }
          if (ev.data?.reason?.kind === 'aborted' || ev.data?.reason?.kind === 'blocked') {
            rec.desktopInboxNextTurn = [];
          }
          if (ev.data?.reason?.kind === 'blocked') {
            rec.archived = true;
            this.hostCtx?.get?.('workspaceRegistry')?.markArchived?.(sessionId);
          }
          const activeTurn = this.activeTurns.get(sessionId);
          const touchedFiles = activeTurn?.touchedFiles ? [...activeTurn.touchedFiles] : [];
          const hadShellCalls = Boolean(activeTurn?.hadShellCalls);
          this.activeTurns.delete(sessionId);
          void this.persist();
          if (typeof this.captureWorkspaceChanges === 'function' && rec.cwd) {
            const changeSeq = this.seqCounter++;
            if (sub) sub.terminalPending = true;
            let captureTimer: any;
            const capture = Promise.race([
              Promise.resolve().then(() =>
                this.captureWorkspaceChanges(sessionId, rec.cwd, changeSeq, {
                  touchedFiles,
                  hadShellCalls,
                  hadWriteOrShellCalls: Boolean(touchedFiles.length > 0 || hadShellCalls),
                }),
              ),
              new Promise<undefined>((resolve) => {
                captureTimer = setTimeout(resolve, 6_000);
                captureTimer.unref?.();
              }),
            ]).finally(() => {
              if (captureTimer) clearTimeout(captureTimer);
            });
            void capture
              .then((summary) => {
                if (summary && summary.total > 0) {
                  this.emitSessionEvent?.(sessionObj, {
                    type: 'workspace/changes',
                    seq: changeSeq,
                    data: { seq: changeSeq },
                  });
                }
              })
              .catch(() => {})
              .finally(() => {
                this.emitSessionEvent?.(sessionObj, ev);
                if (!sub) return;
                sub.terminalPending = false;
                const pending = Array.isArray(sub.pendingItems) ? sub.pendingItems.splice(0) : [];
                for (const pendingValue of pending) {
                  this.handleDesktopMuxItem(streamId, pendingValue);
                }
              });
            return;
          }
        }

        this.emitSessionEvent?.(sessionObj, ev);
      }
    }
  },

  async refreshDesktopSessionList(this: any, { initial = false } = {}) {
    const ws = this.desktopWs;
    const listed = await this.callDesktopRpc('session/list', { _request: {} }, 5_000);
    if (this.disposed || this.desktopWs !== ws || !this.desktopMuxConnected) return;

    const archivedSet = this.readNativeArchivedSet();
    const def = this.defaultModel();
    for (const item of listed?.items ?? []) {
      const sessionId = item?.sessionId;
      if (!sessionId || item.origin === 'subagent' || item.parentSessionId || item.parentSession) continue;
      this.knownDesktopSessions.add(sessionId);
      const archived = archivedSet.has(sessionId);
      const hasHistory = item.blank === false || (item.blank !== true && !isPlaceholderTitle(item.title));
      const messageCount = typeof item.messageCount === 'number' ? item.messageCount : Number(hasHistory);
      const existing = this.sessions.get(sessionId);
      if (existing) {
        if (initial && archived) existing.archived = true;
        if (messageCount > (existing.messageCount ?? 0)) existing.messageCount = messageCount;
        continue;
      }
      if (!item.cwd) continue;
      this.sessions.set(sessionId, {
        sessionId,
        acpSessionId: sessionId,
        desktopBacked: true,
        external: true,
        cwd: item.cwd,
        title: item.title || '新对话',
        createdAt: item.createdAt || Date.now(),
        updatedAt: item.updatedAt || Date.now(),
        archived,
        provider: def.provider,
        model: def.model,
        messageCount,
        events: [],
      });
    }
  },

  readNativeArchivedSet(this: any) {
    const archivedSet = new Set<any>();
    try {
      const home = this.env.HOME?.trim() || this.env.USERPROFILE?.trim() || homedir();
      const dshHome = this.env.DSH_HOME?.trim() || join(home, '.dsh');
      const wsFile = join(dshHome, 'storages', 'workspace.json');
      if (existsSync(wsFile)) {
        const wsRaw = JSON.parse(readFileSync(wsFile, 'utf8'));
        const lists: any[] = [
          wsRaw?.global?.archivedSessionIds,
          wsRaw?.global?.value?.archivedSessionIds,
          wsRaw?.archivedSessionIds,
        ];
        for (const list of lists) {
          if (Array.isArray(list)) {
            for (const sid of list) {
              if (typeof sid === 'string') archivedSet.add(sid);
            }
          }
        }
        const tableEntries = wsRaw?.tables?.workspaces;
        if (tableEntries && typeof tableEntries === 'object') {
          for (const wrapper of Object.values((tableEntries) as Record<string, any>)) {
            const item = wrapper?.value ?? wrapper;
            if (Array.isArray(item?.archivedSessionIds)) {
              for (const sid of item.archivedSessionIds) {
                if (typeof sid === 'string') archivedSet.add(sid);
              }
            }
          }
        }
      }
    } catch {
      // Ignore
    }
    return archivedSet;
  },


};
