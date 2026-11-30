import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { required } from './model.js';
import { propose } from './planner.js';
import type { Store } from './store.js';

export function configurePlanningWorker(store: Store, env = process.env) {
  const file = env.PERPETUAL_PLANNING_CATALOG;
  if (!file) return undefined;
  required(env.PERPETUAL_PLANNER_URL, 'PERPETUAL_PLANNER_URL');
  required(env.PERPETUAL_PLANNER_MODEL, 'PERPETUAL_PLANNER_MODEL');
  const input: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Expected a planning catalog keyed by goal ID');
  }
  const catalog = new Map<string, unknown[][]>();
  for (const [id, rounds] of Object.entries(input)) {
    required(id, 'goal ID', 128);
    if (!Array.isArray(rounds) || rounds.some(round => !Array.isArray(round) || !round.length || round.length > 20)) {
      throw new Error('Each goal needs an array of rounds with 1–20 artifacts each');
    }
    catalog.set(id, rounds);
  }
  const availableRounds = Object.fromEntries([...catalog].map(([id, rounds]) => [id, rounds.length]));
  return async (signal: AbortSignal): Promise<void> => {
    while (!signal.aborted) {
      const wake = store.claimPlanningWake(75_000, availableRounds);
      if (!wake) {
        await sleep(1_000, undefined, {signal});
        continue;
      }
      try {
        const plan = await propose({
          projectId: wake.projectId, goal: wake.title, brief: wake.criteria,
          previousOutcome: wake.previousOutcome ? JSON.parse(wake.previousOutcome) : undefined,
          artifacts: catalog.get(wake.goalId)![wake.round],
        }, env, signal);
        signal.throwIfAborted();
        store.submitPlanningWake(wake.id, wake.claimToken, plan, true);
      } catch {
        if (!signal.aborted) {
          store.recordPlanningFailure(wake.id, wake.claimToken);
          process.stderr.write(`Planning wake ${wake.id} could not produce a proposal\n`);
        }
      }
    }
  };
}
