#!/usr/bin/env node
/**
 * Fault-injection baseline: what the channel does while Feishu is refusing it.
 *
 * A chat channel has two kinds of performance. The first is how fast it works when everything is fine
 * (`scripts/perf/bench.mjs`). The second is **what it does when the API stops answering** — and the
 * failure mode that matters there is not an error, it is a *rate*: a retry loop that keeps hammering
 * the endpoint that is refusing it turns a rate limit into a longer rate limit, and a network outage
 * into a stream of doomed requests.
 *
 * So every scenario below drives the real `ReplyManager` at the production cadence with content still
 * arriving, injects one kind of failure through the recording CardKit, and measures attempts per
 * second and time to recovery once the fault clears. Nothing is mocked except Feishu's answers.
 *
 * Run: node scripts/perf/faults.mjs [--json <path>] [--only <substring>]
 */

import { performance } from 'node:perf_hooks';

const argv = process.argv.slice(2);
const ONLY = [];
let JSON_OUT;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--only') ONLY.push(argv[++i]);
  else if (argv[i].startsWith('--only=')) ONLY.push(argv[i].slice(7));
  else if (argv[i] === '--json') JSON_OUT = argv[++i];
}

/** The cadence a live channel pushes at, so a rate here is a rate a deployment would see. */
const CADENCE = { push: 100, heartbeat: 1_000 };
/** How long each fault is held. Long enough for the backoff schedule to reach its ceiling. */
const WINDOW_MS = 1_500;
/** How long a scenario waits for the card to catch up after the fault clears. */
const RECOVERY_CAP_MS = 4_000;

const results = [];
const selected = (name) =>
  ONLY.length === 0 || ONLY.some((needle) => name.toLowerCase().includes(needle.toLowerCase()));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Count every API attempt, including the ones about to be refused.
 *
 * The recording CardKit counts only what it *accepted* (its `callLog` is appended after the refusal
 * check, deliberately — see the harness), so a fault window that measured that would report zero. This
 * wraps the write methods and counts the attempt itself; `callLog` growth stays the signal for "a write
 * actually landed".
 */
function instrument(cardkit, responseDelayMs = 0) {
  const counter = { attempts: 0 };
  for (const method of ['batchUpdate', 'setElement', 'updateCardFull', 'finishStreaming', 'updateStreamingPace', 'deleteElement']) {
    const original = cardkit[method].bind(cardkit);
    cardkit[method] = (...args) => {
      counter.attempts += 1;
      return responseDelayMs ? sleep(responseDelayMs).then(() => original(...args)) : original(...args);
    };
  }
  return counter;
}

/**
 * Hold one fault for {@link WINDOW_MS} while content keeps arriving, then let it go and wait for the
 * card to catch up.
 *
 * @param {object} scenario
 * @param {string} scenario.name
 * @param {(cardkit: object, counter: {attempts: number}) => void} scenario.inject Installed on the
 *   fake every tick, so a fault can flap — and read the attempt counter where the fault has to be a
 *   function of the attempt rather than of the clock.
 * @param {(cardkit: object) => void} scenario.clear
 */
async function runFault({ name, inject, clear, responseDelayMs }) {
  const { createReplies } = await import('../stream/harness.mjs');
  const { replies, cardkit } = createReplies({}, { cadence: CADENCE });
  const counter = instrument(cardkit, responseDelayMs);
  const key = 'feishu:oc_fault';
  replies.ensure({ conversationKey: key, sessionId: 's_fault' });
  await sleep(60);
  const state = replies.active.get(key);
  if (!state?.cardId) throw new Error('the card never opened; the fault suite cannot measure anything');
  // Everything before this point is setup: the card creation is not part of the measurement.
  const attemptsFrom = counter.attempts;
  const landedFrom = cardkit.callLog.length;

  const started = performance.now();
  let tick = 0;
  while (performance.now() - started < WINDOW_MS) {
    inject(cardkit, counter, tick);
    tick += 1;
    replies.appendText(key, '故障期间仍在继续生成的文字。');
    await sleep(25);
  }
  const attempts = counter.attempts - attemptsFrom;
  const perSecond = attempts / (WINDOW_MS / 1000);
  const landed = cardkit.callLog.length - landedFrom;

  // The delay the channel is holding at the moment the fault clears. This is the honest bound on the
  // recovery below: a frame arriving while a backed-off timer is pending waits out *its remainder*, so
  // the observed catch-up is a sample of the schedule, and this is its size.
  const backoffMs = state.pushBackoffMs ?? 0;

  // The fault clears. How long until the card actually catches up? This is the number a reader feels.
  clear(cardkit);
  const beforeRecovery = cardkit.callLog.length;
  replies.appendText(key, '恢复之后的一段文字。');
  const recoveryStarted = performance.now();
  let recoveryMs;
  while (performance.now() - recoveryStarted < RECOVERY_CAP_MS) {
    if (cardkit.callLog.length > beforeRecovery) {
      recoveryMs = performance.now() - recoveryStarted;
      break;
    }
    await sleep(10);
  }
  replies.dispose();
  return { name, attempts, perSecond, landed, backoffMs, recoveryMs: recoveryMs ?? null };
}

const RATE_LIMIT = 'code 99991400 · frequency limit';
const SERVER_ERROR = 'Internal Server Error';
const TIMEOUT = 'ETIMEDOUT';

const limited = {
  name: 'rate limited · 99991400',
  inject: (cardkit) => {
    cardkit.fail.batch = RATE_LIMIT;
    cardkit.fail.element = RATE_LIMIT;
  },
  clear: (cardkit) => {
    cardkit.fail.batch = undefined;
    cardkit.fail.element = undefined;
  },
};
const SCENARIOS = [
  limited,
  {
    ...limited,
    name: 'rate limited · delayed 65 ms response',
    responseDelayMs: 65,
  },
  {
    name: 'server error · 500',
    inject: (cardkit) => {
      cardkit.fail.batch = SERVER_ERROR;
      cardkit.fail.element = SERVER_ERROR;
    },
    clear: (cardkit) => {
      cardkit.fail.batch = undefined;
      cardkit.fail.element = undefined;
    },
  },
  {
    name: 'network timeout · ETIMEDOUT',
    inject: (cardkit) => {
      cardkit.fail.batch = TIMEOUT;
      cardkit.fail.element = TIMEOUT;
    },
    clear: (cardkit) => {
      cardkit.fail.batch = undefined;
      cardkit.fail.element = undefined;
    },
  },
  {
    name: 'disconnected · 连接尚未就绪',
    // The one branch that already had a backoff before this round. It is here to prove the shared
    // schedule kept its behaviour rather than to discover anything.
    inject: (cardkit) => {
      cardkit.fail.batch = 'Feishu 连接尚未就绪';
      cardkit.fail.element = 'Feishu 连接尚未就绪';
    },
    clear: (cardkit) => {
      cardkit.fail.batch = undefined;
      cardkit.fail.element = undefined;
    },
  },
  {
    name: 'flapping · every other write refused',
    // A **write** is the unit here, not a tick: the loop's own clock has nothing to do with when a
    // frame goes out, so `tick % 2` flapped the fault against the wrong thing and the scenario measured
    // whichever phase it happened to land in. This refuses every second *attempt*.
    inject: (cardkit, counter) => {
      const refusal = counter.attempts % 2 === 0 ? RATE_LIMIT : undefined;
      cardkit.fail.batch = refusal;
      cardkit.fail.element = refusal;
    },
    clear: (cardkit) => {
      cardkit.fail.batch = undefined;
      cardkit.fail.element = undefined;
    },
  },
];

console.log('feishu channel fault injection\n');

for (const scenario of SCENARIOS) {
  if (!selected(scenario.name)) continue;
  const measured = await runFault(scenario);
  results.push(measured);
  const recovery =
    measured.recoveryMs === null
      ? `> ${RECOVERY_CAP_MS} ms (never caught up)`
      : `${measured.recoveryMs.toFixed(0)} ms`;
  console.log(
    `  ${measured.perSecond.toFixed(1).padStart(5)} attempts/s   holding ${`${measured.backoffMs} ms`.padStart(8)}   recovered in ${recovery.padStart(9)}   ${measured.name}`,
  );
}

/**
 * The other half of a bad day: not one conversation failing, but twenty arriving at once.
 *
 * A burst is where a channel without a concurrency limit shows it — every conversation's card is two
 * round trips (create the entity, send it), and nothing in this plugin or the vendored SDK bounds how
 * many of those run together. This measures how many are actually in flight, and whether every
 * conversation still ends up with a card.
 */
if (selected('burst')) {
  const { createReplies } = await import('../stream/harness.mjs');
  const CONVERSATIONS = 20;
  const { replies, cardkit } = createReplies();
  let inFlight = 0;
  let peak = 0;
  for (const method of ['createEntity', 'sendByReference']) {
    const original = cardkit[method].bind(cardkit);
    cardkit[method] = async (...args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await original(...args);
      } finally {
        inFlight -= 1;
      }
    };
  }
  const started = performance.now();
  const states = [];
  for (let i = 0; i < CONVERSATIONS; i += 1) {
    states.push(replies.ensure({ conversationKey: `feishu:oc_burst_${i}`, sessionId: `s_burst_${i}` }));
  }
  // The opens are kicked off by `ensure` and land asynchronously; wait for all of them.
  const deadline = Date.now() + 3_000;
  while (states.some((state) => !state.cardId) && Date.now() < deadline) await sleep(10);
  const openedMs = performance.now() - started;
  const opened = states.filter((state) => state.cardId).length;
  replies.dispose();
  const burst = { name: `burst · ${CONVERSATIONS} conversations at once`, conversations: CONVERSATIONS, opened, peakInFlight: peak, openedMs };
  results.push(burst);
  console.log(
    `  ${String(opened).padStart(5)}/${CONVERSATIONS} cards   peak ${peak} calls in flight   all open in ${openedMs.toFixed(0)} ms   ${burst.name}`,
  );
}

if (JSON_OUT) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(JSON_OUT, JSON.stringify({ results }, null, 2));
}
console.log(`\n${results.length} fault scenarios · ${WINDOW_MS} ms of fault each, production cadence`);
