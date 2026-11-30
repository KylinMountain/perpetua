#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { configuredAdapters } from './adapter.js';
import { employee } from './core/entry.js';
import { configuredGitChecks } from './engineering-check.js';
import { http } from './http.js';
import { integer, required } from './model.js';
import { propose } from './planner.js';
import { configurePlanningWorker } from './planning-worker.js';
import { configureReportDelivery } from './report-delivery.js';
import { Runner } from './runner.js';
import { Store } from './store.js';

const usage = `perpetual COMMAND

  employee start|command|status|audit|events
  project add ID WORKSPACE BUDGET_UNITS
  project pause|resume ID
  goal-start ID PROJECT_ID TITLE CRITERIA
  goal-close ID REASON
  goal-grant ID ADAPTER RESERVATION_LIMIT TTL_SECONDS
  goal-revoke ID
  goal-wake-claim [LEASE_SECONDS]
  goal-wake-submit WAKE_ID CLAIM_TOKEN PLAN_JSON
  portfolio-budget BUDGET_UNITS
  submit SOURCE EVENT_ID TASK_JSON
  plan SOURCE EVENT_ID PLAN_JSON
  propose SOURCE EVENT_ID GOAL_JSON
  show-plan SOURCE EVENT_ID
  authorize-plan SOURCE EVENT_ID TTL_SECONDS
  authorize TASK_ID TTL_SECONDS
  retry TASK_ID NEW_TASK_ID ADAPTER RESERVE_UNITS
  cancel TASK_ID
  reconcile DISPATCH_ID USED_UNITS NOTE
  confirm-usage RECEIPT_JSON
  report-interval SECONDS
  report
  events [AFTER_SEQUENCE]
  run-once
  daemon [HTTP_PORT]

Environment: PERPETUAL_DB, PERPETUAL_API_TOKEN, PERPETUAL_WORKERS, PERPETUAL_PLANNING_CATALOG,
PERPETUAL_GIT_CHECK_PROJECTS,
PERPETUAL_REPORT_WEBHOOK_URL, PERPETUAL_REPORT_WEBHOOK_TOKEN,
PERPETUAL_DSH_BIN, PERPETUAL_CODEX_BIN, PERPETUAL_CLAUDE_BIN, PERPETUAL_ACP_BIN,
PERPETUAL_CODEX_ACP_BIN, PERPETUAL_CLAUDE_ACP_BIN,
PERPETUAL_DSH_BRIDGE_PROJECT, PERPETUAL_DSH_BRIDGE_TOKEN`;

function numberArg(value: string | undefined, field: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid ${field}`);
  return integer(Number(value), field, min, max);
}

function print(value: unknown) { process.stdout.write(JSON.stringify(value) + '\n'); }

async function daemon(store: Store, port: string | undefined): Promise<void> {
  const adapters = configuredAdapters();
  const gitChecks = configuredGitChecks();
  const planningWorker = configurePlanningWorker(store);
  const reportDelivery = configureReportDelivery(store);
  const count = numberArg(process.env.PERPETUAL_WORKERS ?? '1', 'worker count', 1, 16);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let server: ReturnType<typeof http> | undefined;
  try {
    if (port !== undefined) {
      const bridgeProject = process.env.PERPETUAL_DSH_BRIDGE_PROJECT;
      const bridgeToken = process.env.PERPETUAL_DSH_BRIDGE_TOKEN;
      const bridge = bridgeProject !== undefined || bridgeToken !== undefined ? {
        projectId: required(bridgeProject, 'DSH bridge project', 128),
        token: required(bridgeToken, 'DSH bridge token'),
      } : undefined;
      server = http(store, required(process.env.PERPETUAL_API_TOKEN, 'API token'),
        numberArg(port, 'port', 0, 65535), bridge);
      await once(server, 'listening');
      print({kind: 'daemon.listening', address: server.address()});
    } else {
      print({kind: 'daemon.ready', workers: count});
    }
    const workers = Array.from({length: count}, async () => {
      const runner = new Runner(store, adapters, gitChecks);
      try {
        while (!controller.signal.aborted) {
          store.reportIfDue();
          if (!await runner.once(controller.signal)) await sleep(250, undefined, {signal: controller.signal});
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          stop();
          throw error;
        }
      }
    });
    for (const service of [planningWorker, reportDelivery]) {
      if (service) workers.push(service(controller.signal).catch(error => {
        if (controller.signal.aborted) return;
        stop();
        throw error;
      }));
    }
    const results = await Promise.allSettled(workers);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (server?.listening) await new Promise<void>((done, reject) => server!.close(error => error ? reject(error) : done()));
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(usage + '\n');
    return;
  }
  if (command === 'employee') return employee(args);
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
      case 'portfolio-budget':
        store.setPortfolioBudget(numberArg(a, 'budget'));
        break;
      case 'goal-start':
        print({wakeId: store.startGoal(a, b, c, d)});
        break;
      case 'goal-close':
        store.closeGoal(a, b);
        break;
      case 'goal-grant':
        store.grantGoalMandate(a, b, numberArg(c, 'reservation limit'),
          Date.now() + numberArg(d, 'TTL seconds', 1, 31_536_000) * 1000);
        break;
      case 'goal-revoke':
        store.revokeGoalMandate(a);
        break;
      case 'goal-wake-claim':
        print(store.claimPlanningWake(numberArg(a ?? '60', 'lease seconds', 1, 300) * 1000) ?? null);
        break;
      case 'goal-wake-submit':
        print({taskIds: store.submitPlanningWake(numberArg(a, 'wake ID', 1), b,
          JSON.parse(readFileSync(required(c, 'plan JSON path'), 'utf8')))});
        break;
      case 'submit':
        print({taskId: store.submit(a, b, JSON.parse(readFileSync(required(c, 'task JSON path'), 'utf8')))});
        break;
      case 'plan':
        print({taskIds: store.submitPlan(a, b, JSON.parse(readFileSync(required(c, 'plan JSON path'), 'utf8')))});
        break;
      case 'propose': {
        const source = required(a, 'source', 128);
        const event = required(b, 'event ID', 128);
        const input = readFileSync(required(c, 'goal JSON path'), 'utf8');
        const digest = createHash('sha256').update(input).digest('hex');
        const existing = store.previousProposal(source, event, digest);
        if (existing) {
          print({taskIds: existing.map(task => task.id)});
          break;
        }
        const goal = JSON.parse(input);
        store.project(required(goal?.projectId, 'project ID', 128));
        const plan = await propose(goal);
        print({taskIds: store.submitPlan(source, event, plan, digest)});
        break;
      }
      case 'show-plan':
        print(store.plan(required(a, 'source'), required(b, 'event ID')));
        break;
      case 'authorize-plan':
        print({taskIds: store.authorizePlan(required(a, 'source'), required(b, 'event ID'),
          Date.now() + numberArg(c, 'TTL seconds', 1, 31_536_000) * 1000)});
        break;
      case 'authorize':
        store.authorize(required(a, 'task ID'), Date.now() + numberArg(b, 'TTL seconds', 1, 31_536_000) * 1000);
        break;
      case 'retry':
        print({taskId: store.retry(required(a, 'task ID'), required(b, 'new task ID'), c, numberArg(d, 'reservation'))});
        break;
      case 'cancel':
        store.cancel(required(a, 'task ID'));
        break;
      case 'reconcile':
        store.reconcile(required(a, 'dispatch ID'), numberArg(b, 'used units'), required(c, 'explanation'));
        break;
      case 'confirm-usage':
        print(store.confirmUsage(JSON.parse(readFileSync(required(a, 'receipt JSON path'), 'utf8'))));
        break;
      case 'report-interval':
        store.scheduleReports(numberArg(a, 'interval seconds', 0, 2_147_483) * 1000);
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
          print({claimed: await new Runner(store, configuredAdapters(), configuredGitChecks()).once(controller.signal)});
        } finally {
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
        }
        break;
      }
      case 'daemon':
        await daemon(store, a);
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
