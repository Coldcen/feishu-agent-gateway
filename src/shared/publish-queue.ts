/**
 * One publisher at a time, and two ways for a caller to wait for it.
 *
 * The Feishu `/` panel is **application-level**: one publish converges the whole app's command list
 * (create / update / delete), so two runs that interleave their list→converge each delete what the
 * other just created. Serializing them is therefore the contract — but a caller also has to say
 * *which* run it wants:
 *
 *  - **Join** (`{ join: true }`, the default) — share the run already in flight. Correct when the
 *    caller wants the list that run is publishing: the boot-time publish and a settings-driven one
 *    are the same question, and asking Feishu twice for it is pure cost.
 *
 *  - **Queue** (`{ join: false }`) — wait for the run in flight, then start a fresh one. Correct when
 *    the caller has just **changed** what the list should be. `/skills hide` writes a rule and then
 *    asks for a republish; a run that started before that write computed its list without the rule,
 *    and handing back that older result is how the card could say 「已重新发布」 while the panel still
 *    held the very rows the command had just hidden.
 *
 * The chain never carries a rejection: a run that fails is the *caller's* to report, and a rejected
 * promise left in the chain would make every later publish skip its body. `pending` returns to zero
 * when a run settles either way, so the next caller starts a real run instead of joining a dead one.
 *
 * @param {(input: any) => Promise<any>} publish The run: one convergence of the command list.
 * @returns {(input?: any, options?: {join?: boolean}) => Promise<any>} A promise for this caller's
 *   result — the joined run's, or its own.
 */
export function createPublisher(publish) {
  /** The tail of the chain: the result of the last run, or a promise for the one in flight. */
  let last = Promise.resolve(undefined);
  /** Runs queued or in flight. Zero means there is nothing to join. */
  let pending = 0;

  return (input, { join = true }: any = {}) => {
    // Joining is only honest while something is actually running: with nothing in flight this call
    // *is* the run, and returning the idle tail would answer "nothing happened" to a real request.
    if (join && pending > 0) return last;
    const started = last.then(() => publish(input));
    pending += 1;
    last = started.then(
      (result) => {
        pending -= 1;
        return result;
      },
      () => {
        pending -= 1;
        return undefined;
      },
    );
    return started;
  };
}