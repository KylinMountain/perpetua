import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { Adapter, AdapterName, Result } from './model.js';
import { checkNewEvidence, verify } from './adapter.js';
import { Store } from './store.js';

export class Runner {
  private readonly owner = randomUUID();

  constructor(private readonly store: Store, private readonly adapters: ReadonlyMap<AdapterName, Adapter>) {}

  async once(shutdown: AbortSignal): Promise<boolean> {
    if (shutdown.aborted) return false;
    const dispatch = this.store.claim(this.owner, [...this.adapters.keys()]);
    if (!dispatch) return false;
    const cancel = new AbortController();
    const current = AbortSignal.any([shutdown, cancel.signal]);
    const timeout = setTimeout(() => cancel.abort(), dispatch.timeoutMs);
    const interval = setInterval(() => {
      try {
        if (this.store.observe(dispatch) !== 'owned') cancel.abort();
      } catch {
        cancel.abort();
      }
    }, 250);
    try {
      const task = this.store.task(dispatch.taskId);
      let result: Result;
      let proof: Awaited<ReturnType<typeof verify>> | undefined;
      const workspaceValid = await realpath(dispatch.workspace).catch(() => null) === dispatch.workspace;
      const newEvidence = workspaceValid && await checkNewEvidence(task, dispatch).then(() => true, () => false);
      if (!workspaceValid) {
        result = {status: 'failed', usedUnits: 0, detail: 'Project workspace no longer resolves to the approved path'};
      } else if (!newEvidence) {
        result = {status: 'failed', usedUnits: 0, detail: 'Evidence path already exists or its parent is unsafe or missing'};
      } else if (current.aborted || this.store.observe(dispatch) !== 'owned') {
        result = {status: 'cancelled', usedUnits: 0, detail: 'Cancelled before launch'};
      } else {
        try {
          result = await this.adapters.get(dispatch.adapter)!.execute(
            task, dispatch, current, id => this.store.recordSession(dispatch, id));
        } catch {
          result = {status: 'unknown', detail: 'Adapter threw before returning a verified terminal state'};
        }
        if (result.status === 'succeeded') {
          try {
            proof = await verify(task, dispatch);
          } catch {
            result = { ...result, status: 'failed', detail: 'Evidence could not be read safely' };
          }
        }
      }
      this.store.finish(dispatch, result, proof);
    } finally {
      clearTimeout(timeout);
      clearInterval(interval);
    }
    return true;
  }
}
