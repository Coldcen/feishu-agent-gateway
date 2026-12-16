#!/usr/bin/env node
/**
 * DSH queue checks: the durable `agent/inbox/spliced` contract uses `removedCount`, a consumed
 * `next-step` splice leaves the next-turn queue, the Desktop mirror is transient (never persisted),
 * and an idle/disconnected mirror is not rendered as a queue.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'feishu-dsh-queue-'));

const { DshEngine } = await import('../dist/engines/dsh/index.js');

const quietLog = { info() {}, warn() {}, debug() {}, error() {} };

function makeEngine() {
  return new DshEngine({
    log: quietLog,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      FEISHU_CHANNEL_DIR: root,
      DSH_DISABLE_DESKTOP_BRIDGE: '1',
    },
    getConfig: () => ({ defaultWorkspace: root, approvalMode: 'auto' }),
    emitStream() {},
    emitSessionEvent() {},
  });
}

function sessionRecord(sessionId) {
  return {
    sessionId,
    cwd: root,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messageCount: 1,
    archived: false,
    events: [],
  };
}

function receive(engine, sessionId, data) {
  engine.handleDesktopMuxItem(`follow:${sessionId}`, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', data },
  });
}

{
  const engine = makeEngine();
  const sessionId = 'session-queue';
  engine.desktopMuxConnected = true;
  engine.sessions.set(sessionId, sessionRecord(sessionId));
  engine.followedDesktopSessions.set(sessionId, {});
  // A real turn is what makes a next-turn inbox meaningful.
  engine.activeTurns.set(sessionId, { turnId: 'turn-1', step: 1, attemptId: 'attempt-1' });

  // This is the actual DSH payload from the durable transcript: removal is `removedCount`, not
  // `deleteCount`. The old mirror ignored it, so the message that had just started stayed visible.
  receive(engine, sessionId, {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: 'm1', content: [{ type: 'text', text: '第一条消息' }] }],
  });
  assert.deepEqual(engine.queuedMessages(sessionId).map((row) => row.id), ['m1']);
  receive(engine, sessionId, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  assert.deepEqual(engine.queuedMessages(sessionId), [], 'removedCount dequeues the consumed message');

  // Two genuine follow-ups: insert at the head, in DSH's order, and remove them one at a time.
  receive(engine, sessionId, {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: 'm2', content: [{ type: 'text', text: '第二条' }] }],
  });
  receive(engine, sessionId, {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: 'm3', content: [{ type: 'text', text: '第三条' }] }],
  });
  assert.deepEqual(engine.queuedMessages(sessionId).map((row) => row.id), ['m3', 'm2']);
  receive(engine, sessionId, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  assert.deepEqual(engine.queuedMessages(sessionId).map((row) => row.id), ['m2']);

  // A next-step splice means the running turn took that item out of next-turn.
  receive(engine, sessionId, {
    target: 'next-step',
    inserted: [{ id: 'm2', content: [{ type: 'text', text: '第二条' }] }],
  });
  assert.deepEqual(engine.queuedMessages(sessionId), [], 'a consumed next-step item leaves the queue');

  // A stale mirror is not a queue once the turn is over, nor while the Desktop mux is disconnected.
  engine.sessions.get(sessionId).desktopInboxNextTurn = [{ id: 'stale', content: [{ type: 'text', text: '旧消息' }] }];
  engine.activeTurns.delete(sessionId);
  assert.deepEqual(engine.queuedMessages(sessionId), [], 'no running turn means nothing is waiting behind it');
  engine.activeTurns.set(sessionId, { turnId: 'turn-2', step: 1, attemptId: 'attempt-2' });
  engine.desktopMuxConnected = false;
  assert.deepEqual(engine.queuedMessages(sessionId), [], 'a disconnected Desktop mirror is stale');
  engine.desktopMuxConnected = true;
  assert.deepEqual(engine.queuedMessages(sessionId).map((row) => row.id), ['stale']);

  // Persistence must not carry the transient mirror into the next process.
  engine.sessions.get(sessionId).bgTasks = new Map();
  engine.sessions.get(sessionId).desktopInboxNextTurn = [{ id: 'persist-me', content: [{ type: 'text', text: '旧消息' }] }];
  await engine.persist();
  const saved = JSON.parse(readFileSync(engine.file, 'utf8'));
  assert.equal(saved.sessions[sessionId].bgTasks, undefined);
  assert.equal(saved.sessions[sessionId].desktopInboxNextTurn, undefined, 'the desktop inbox mirror is not persisted');
  engine.dispose();

  // A legacy state file from a previous build may already contain the mirror. Loading it must drop
  // the phantom row instead of showing it forever.
  writeFileSync(
    engine.file,
    JSON.stringify({
      version: 1,
      sessions: {
        [sessionId]: { ...sessionRecord(sessionId), bgTasks: {}, desktopInboxNextTurn: [{ id: 'legacy', content: [] }] },
      },
    }),
  );
  const reloaded = makeEngine();
  await reloaded.ensureLoaded();
  assert.equal(reloaded.sessions.get(sessionId).bgTasks, undefined);
  assert.equal(reloaded.sessions.get(sessionId).desktopInboxNextTurn, undefined, 'a legacy mirror is discarded on load');
  assert.deepEqual(reloaded.queuedMessages(sessionId), []);
  reloaded.dispose();
}

rmSync(root, { recursive: true, force: true });
console.log('dsh queue checks passed');

// --- background jobs: lifecycle events feed the same registry the reply card renders ---
{
  const events = [];
  const engine = makeEngine();
  engine.emitSessionEvent = (_session, event) => events.push(event);
  const sid = 'session-job-test';
  const rec = { sessionId: sid, cwd: root, acpSessionId: 'job-test' };
  engine.sessions.set(sid, rec);

  // registered → a running entry, forwarded as bg_tasks/update.
  engine.handleDshSessionEvent({
    sessionId: sid,
    event: { type: 'job/registered', data: { jobId: 'j1', owner: sid, kind: 'bash', label: 'sleep 60', startedAt: 1000, toolCall: { callId: 'call-1' } } },
  });
  assert.equal(rec.bgTasks.get('j1').state, 'running', 'registration opens a running task');
  assert.equal(rec.bgTasks.get('j1').name, 'sleep 60', 'the label is the name');
  assert.equal(rec.bgTasks.get('j1').spawnedAt, 1000, 'the runtime startedAt anchors the age');
  assert.equal(rec.bgTasks.get('j1').canStop, true, 'jobs are killable');
  let update = events.find((e) => e.type === 'bg_tasks/update');
  assert.ok(update, 'the registry edge reaches the reply layer');
  assert.equal(update.data.tasks[0].id, 'j1');

  // settled completed → terminal state, detail becomes the summary.
  engine.handleDshSessionEvent({
    sessionId: sid,
    event: { type: 'job/settled', data: { jobId: 'j1', status: 'completed', detail: 'exit 0', finishedAt: 61000 } },
  });
  assert.equal(rec.bgTasks.get('j1').state, 'completed');
  assert.equal(rec.bgTasks.get('j1').summary, 'exit 0');

  // killed reads as stopped; failed stays failed; unknown ids are ignored.
  engine.handleDshSessionEvent({ sessionId: sid, event: { type: 'job/registered', data: { jobId: 'j2', kind: 'bash', label: 'tail', toolCall: { callId: 'c2' } } } });
  engine.handleDshSessionEvent({ sessionId: sid, event: { type: 'job/settled', data: { jobId: 'j2', status: 'killed' } } });
  assert.equal(rec.bgTasks.get('j2').state, 'stopped', 'killed reads as stopped');
  engine.handleDshSessionEvent({ sessionId: sid, event: { type: 'job/settled', data: { jobId: 'ghost', status: 'failed' } } });
  assert.equal(rec.bgTasks.size, 2, 'unknown job id ignored');

  // stopBackgroundTask routes to job/kill with the candidate session id spellings.
  const calls = [];
  engine.callDesktopRpc = async (endpoint, args) => {
    calls.push({ endpoint, args });
    if (args.request.sessionId !== 'job-test') throw Object.assign(new Error('lookup-not-found'), { code: 'NOT_FOUND' });
    return {};
  };
  const stopped = await engine.stopBackgroundTask(sid, 'j1');
  assert.equal(stopped.stopped, true, 'the kill lands on the resolved spelling');
  assert.ok(calls.every((c) => c.endpoint === 'job/kill'));
  assert.equal(calls.at(-1).args.request.jobId, 'j1');
  // All spellings not-found → stopped:false, never a throw.
  engine.callDesktopRpc = async () => { throw Object.assign(new Error('lookup-not-found'), { code: 'NOT_FOUND' }); };
  assert.deepEqual(await engine.stopBackgroundTask(sid, 'j1'), { stopped: false });
  engine.dispose();
}
