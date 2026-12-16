/**
 * DSH-only ACP extension methods (`src/engines/dsh/acp-ext.ts`).
 *
 * DeepSeek Harness exposes stop, steer, plan, goal, compact and rewind through a Cordis bridge patch as
 * `dsh/*` notifications answered by `rpcId`. None of this is standard ACP, so it lives with the DSH
 * engine and is mixed into `AcpClient` the same way the server-request handlers are.
 *
 * @module src/engines/dsh/acp-ext
 */

import { AcpClient } from '../acp/client.js';

const dshAcpMethods = {
  /**
   * Stop all running activity for a DSH ACP session via the injected Cordis bridge patch:
   * pauses any active goal, clears queued inbox messages, kills owned background jobs,
   * cancels subagent descendants, and aborts the active turn.
   */
  async dshStop(this: any, { sessionId, signal }: any, timeoutMs = 4_000) {
    if (!this.isAlive() || !sessionId) return { ok: false };
    this.cancelPendingServerRequests(sessionId);
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ ok: false });
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        resolve({ ok: false });
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              resolve({ ok: false, timedOut: true });
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/stop' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/stop',
          params: { rpcId: id, sessionId },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },

  /**
   * Clear the post-stop wakeup guard on a DSH ACP session right before admitting a new user turn.
   */
  dshClearStop(this: any, { sessionId }: any) {
    if (!this.isAlive() || !sessionId) return;
    this.trySendJson({ jsonrpc: '2.0', method: 'dsh/clear_stop', params: { sessionId } });
  },

  /**
   * Synchronize Feishu's approvalMode (`auto` -> `danger-full-access`, otherwise `workspace-write`)
   * into live DSH ACP sessions so Seatbelt/sandbox confinement matches the user's chosen policy.
   */
  dshSetPermission(this: any, { sessionId, sandboxMode }: { sessionId?: string; sandboxMode: string }) {
    if (!this.isAlive() || !sandboxMode) return;
    this.trySendJson({
      jsonrpc: '2.0',
      method: 'dsh/permission',
      params: { ...(sessionId ? { sessionId } : {}), sandboxMode },
    });
  },

  /**
   * Inject a real-time steering user message (`agent.steer(...)`) into a running DSH ACP turn
   * so it takes effect at the very next step boundary instead of waiting behind the whole turn.
   */
  async dshSteer(this: any, { sessionId, text, signal }: any, timeoutMs = 4_000) {
    if (!this.isAlive() || !sessionId || !text) return { steered: false };
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ steered: false });
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(new Error(`ACP (${this.name}) dsh/steer cancelled before acknowledgement`));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`ACP (${this.name}) dsh/steer timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/steer' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/steer',
          params: { rpcId: id, sessionId, text },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },

  /**
   * Query or toggle `@deepseek-ai/dsh-plan-mode` (`get` | `set`) inside the DSH ACP subprocess.
   */
  async dshPlan(this: any, { sessionId, op = 'get', active, signal }: any, timeoutMs = 5_000) {
    if (!this.isAlive() || !sessionId) return { plan: null };
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`ACP (${this.name}) request "dsh/plan" aborted`));
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(new Error(`ACP (${this.name}) request "dsh/plan" aborted`));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`ACP (${this.name}) request "dsh/plan" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/plan' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/plan',
          params: {
            rpcId: id,
            sessionId,
            op,
            ...(typeof active === 'boolean' ? { active } : {}),
          },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },

  /**
   * Query or mutate (`get` | `pause` | `resume`) the persisted session goal inside the DSH ACP subprocess.
   */
  async dshGoal(this: any, { sessionId, op = 'get', ref, signal }: any, timeoutMs = 5_000) {
    if (!this.isAlive() || !sessionId) return { goal: null };
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`ACP (${this.name}) request "dsh/goal" aborted`));
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(new Error(`ACP (${this.name}) request "dsh/goal" aborted`));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`ACP (${this.name}) request "dsh/goal" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/goal' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/goal',
          params: {
            rpcId: id,
            sessionId,
            op,
            ...(ref ? { ref } : {}),
          },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },

  /**
   * Invoke DSH native `ctx.root.get('compaction').compactNow(agent, signal)` inside the `dsh --profile acp`
   * subprocess via the injected Cordis bridge patch. Sent as a JSON-RPC notification carrying `rpcId` in
   * `params` so `@agentclientprotocol/sdk` does not reject it as an unknown request method, while the
   * bridge writes back a standard JSON-RPC response `{ jsonrpc: "2.0", id: rpcId, result | error }`.
   *
   * @param {{ sessionId: string, signal?: AbortSignal }} options
   * @param {number} [timeoutMs]
   */
  async dshCompact(this: any, { sessionId, signal }: any, timeoutMs = 180_000) {
    await this.ensureReady();
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`ACP (${this.name}) request "dsh/compact" aborted`));
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(new Error(`ACP (${this.name}) request "dsh/compact" aborted`));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`ACP (${this.name}) request "dsh/compact" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/compact' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/compact',
          params: { rpcId: id, sessionId },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },

  /**
   * @param {{ sessionId: string, steps?: number, targetTurnIndex?: number, signal?: AbortSignal }} params
   * @param {number} [timeoutMs]
   */
  async dshRewind(this: any, { sessionId, steps = 1, targetTurnIndex, signal }: any, timeoutMs = 30_000) {
    await this.ensureReady();
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`ACP (${this.name}) request "dsh/rewind" aborted`));
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(new Error(`ACP (${this.name}) request "dsh/rewind" aborted`));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`ACP (${this.name}) request "dsh/rewind" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup, method: 'dsh/rewind' });
      try {
        this.sendJson({
          jsonrpc: '2.0',
          method: 'dsh/rewind',
          params: {
            rpcId: id,
            sessionId,
            steps,
            ...(typeof targetTurnIndex === 'number' ? { targetTurnIndex } : {}),
          },
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  },
};

Object.assign(AcpClient.prototype, dshAcpMethods);
