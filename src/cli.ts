#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { configuredAdapters } from './adapter.js';
import { integer, required } from './model.js';
import { Runner } from './runner.js';
import { Store } from './store.js';

const usage = `perpetual COMMAND

  project add ID WORKSPACE BUDGET_UNITS
  project pause|resume ID
  submit SOURCE EVENT_ID TASK_JSON
  authorize TASK_ID TTL_SECONDS
  cancel TASK_ID
  reconcile DISPATCH_ID USED_UNITS NOTE
  report
  events [AFTER_SEQUENCE]
  run-once
  daemon

Environment: PERPETUAL_DB, PERPETUAL_WORKERS`;

function numberArg(value: string | undefined, field: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid ${field}`);
  return integer(Number(value), field, min, max);
}

function print(value: unknown) { process.stdout.write(JSON.stringify(value) + '\n'); }

async function daemon(store: Store): Promise<void> {
  const adapters = configuredAdapters();
  const count = numberArg(process.env.PERPETUAL_WORKERS ?? '1', 'worker count', 1, 16);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    print({kind: 'daemon.ready', workers: count});
    const workers = Array.from({length: count}, async () => {
      const runner = new Runner(store, adapters);
      try {
        while (!controller.signal.aborted) {
          if (!await runner.once(controller.signal)) await sleep(250, undefined, {signal: controller.signal});
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          stop();
          throw error;
        }
      }
    });
    const results = await Promise.allSettled(workers);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(usage + '\n');
    return;
  }
  const path = resolve(process.env.PERPETUAL_DB ?? join(homedir(), '.perpetual', 'state.sqlite'));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const store = new Store(path);
  try {
    const [a, b, c, d] = args;
    switch (command) {
      case 'project':
        if (a === 'add') store.addProject(required(b, 'ID'), required(c, 'workspace'), numberArg(d, 'budget'));
        else if (a === 'pause' || a === 'resume') store.setProjectPause(required(b, 'ID'), a === 'pause');
        else throw new Error('Expected project add, pause or resume');
        break;
      case 'submit':
        print({taskId: store.submit(a, b, JSON.parse(readFileSync(required(c, 'task JSON path'), 'utf8')))});
        break;
      case 'authorize':
        store.authorize(required(a, 'task ID'), Date.now() + numberArg(b, 'TTL seconds', 1, 31_536_000) * 1000);
        break;
      case 'cancel':
        store.cancel(required(a, 'task ID'));
        break;
      case 'reconcile':
        store.reconcile(required(a, 'dispatch ID'), numberArg(b, 'used units'), required(c, 'explanation'));
        break;
      case 'report':
        print(store.report());
        break;
      case 'events':
        print(store.events(numberArg(a ?? '0', 'event cursor')));
        break;
      case 'run-once': {
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          print({claimed: await new Runner(store, configuredAdapters()).once(controller.signal)});
        } finally {
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
        }
        break;
      }
      case 'daemon':
        if (a !== undefined) throw new Error('Usage: perpetual daemon');
        await daemon(store);
        break;
      default:
        throw new Error('Unknown command. Run perpetual --help.');
    }
  } finally {
    store.close();
  }
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
});
