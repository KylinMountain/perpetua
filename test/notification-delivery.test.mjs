import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { NotificationDeliveries, NotificationDeliveryError } from '../dist/core/notification-delivery.js';
import { createSystemNotify } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';

const execute = promisify(execFile);
const initialTime = Date.parse('2026-12-03T01:00:00Z');
const payload = { title: '需要处理', body: '新的项目进展' };

async function setup(t, disk = false) {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-notification-'));
  const path = disk ? join(directory, 'employee.sqlite') : ':memory:';
  let storage = await Storage.open(path);
  t.after(async () => { storage?.close(); await rm(directory, { recursive: true, force: true }); });
  const clock = { value: initialTime };
  const queue = (notify = async () => {}, options = {}, ownerId = 'owner') => new NotificationDeliveries(storage.db, ownerId,
    { notify, now: () => clock.value, ...options });
  const add = (kind = 'immediate') => Number(storage.db.prepare(`INSERT INTO secretary_feed(owner_id,kind,created_at,body)
    VALUES ('owner',?,?,'[]') RETURNING sequence`).get(kind, clock.value).sequence);
  return {
    path, clock, queue, add, get storage() { return storage; },
    async restart() { storage.close(); storage = undefined; storage = await Storage.open(path); },
    close() { storage.close(); storage = undefined; },
    async reopen() { storage = await Storage.open(path); },
  };
}

test('feed capture and cursor movement commit together and are idempotent', async t => {
  const fixture = await setup(t);
  const { queue, add, storage } = fixture;
  const old = add();
  const deliveries = queue();
  assert.deepEqual(deliveries.capture(), { initialized: true, captured: 0 });
  assert.deepEqual(deliveries.list(), [], 'installation does not replay all historical reports');
  const next = add();
  storage.db.exec(`CREATE TRIGGER reject_capture BEFORE INSERT ON secretary_notification_deliveries
    BEGIN SELECT RAISE(ABORT,'injected capture failure'); END`);
  assert.throws(() => deliveries.capture(), /injected capture failure/);
  assert.equal(storage.db.prepare('SELECT last_immediate_sequence FROM secretary_notifications').get().last_immediate_sequence, old);
  storage.db.exec('DROP TRIGGER reject_capture');
  assert.deepEqual(deliveries.capture(), { initialized: false, captured: 1 });
  assert.equal(storage.db.prepare('SELECT last_immediate_sequence FROM secretary_notifications').get().last_immediate_sequence, next);
  assert.deepEqual(deliveries.capture(), { initialized: false, captured: 0 });
  assert.deepEqual(deliveries.list().map(row => [row.feedSequence, row.state]), [[next, 'pending']]);
});

test('failed delivery survives a disk restart after the feed cursor advances and is retried once due', async t => {
  const fixture = await setup(t, true);
  const { clock, queue, add } = fixture;
  const failed = queue(async () => { throw new Error('desktop bus unavailable'); });
  failed.capture();
  const sequence = add();
  failed.capture();
  assert.equal(await failed.send(sequence, payload), true);
  const pending = failed.list()[0];
  assert.deepEqual([pending.state, pending.attempts, pending.nextAttemptAt, pending.lastError],
    ['pending', 1, initialTime + 30_000, 'desktop bus unavailable']);
  assert.equal(fixture.storage.db.prepare('SELECT last_immediate_sequence FROM secretary_notifications').get().last_immediate_sequence, sequence);
  await fixture.restart();
  const accepted = [];
  const restarted = queue(async (title, body) => { accepted.push([title, body]); });
  restarted.capture();
  assert.deepEqual(restarted.ready(), []);
  clock.value += 30_000;
  assert.equal(restarted.ready()[0].feedSequence, sequence);
  assert.equal(await restarted.send(sequence, { title: 'changed', body: 'changed' }), true);
  assert.deepEqual(accepted, [[payload.title, payload.body]], 'a retry preserves its original payload');
  assert.equal(await restarted.send(sequence, payload), false);
  assert.deepEqual([restarted.list()[0].state, restarted.list()[0].attempts, restarted.list()[0].acceptedAt],
    ['accepted', 2, clock.value]);
  assert.deepEqual(restarted.attempts(sequence).map(row => [row.attempt, row.state, row.error]),
    [[1, 'failed', 'desktop bus unavailable'], [2, 'accepted', null]]);
});

test('automatic attempts stop after finite backoff and an explicit retry is idempotent and owner scoped', async t => {
  const { queue, add, clock } = await setup(t);
  let failing = true;
  const deliveries = queue(async () => { if (failing) throw new Error('unavailable'); });
  deliveries.capture();
  const sequence = add();
  deliveries.capture();
  for (const delay of [30_000, 120_000, 600_000]) {
    assert.equal(await deliveries.send(sequence, payload), true);
    assert.equal(deliveries.list()[0].nextAttemptAt, clock.value + delay);
    assert.deepEqual(deliveries.ready(), []);
    clock.value += delay;
  }
  await deliveries.send(sequence, payload);
  assert.deepEqual([deliveries.list()[0].state, deliveries.list()[0].attempts, deliveries.list()[0].nextAttemptAt], ['failed', 4, null]);
  clock.value += 86_400_000;
  assert.deepEqual(deliveries.ready(), []);
  assert.deepEqual(queue(undefined, {}, 'another-owner').list(), []);
  assert.equal(queue(undefined, {}, 'another-owner').retry(sequence), undefined);
  const retry = deliveries.retry(sequence);
  assert.equal(retry.state, 'pending');
  assert.deepEqual(deliveries.retry(sequence), retry, 'repeated clicks do not reset history or create duplicate work');
  failing = false;
  await deliveries.send(sequence, payload);
  assert.deepEqual([deliveries.list()[0].state, deliveries.list()[0].attempts, deliveries.list()[0].cycleAttempts], ['accepted', 5, 1]);
  assert.equal(deliveries.retry(sequence), undefined, 'an accepted notification is not replayed');
  assert.equal(deliveries.attempts(sequence).length, 5);
});

test('two workers cannot send the same queued notification concurrently', async t => {
  const { queue, add } = await setup(t);
  let release;
  let entered;
  let calls = 0;
  const running = new Promise(resolve => { entered = resolve; });
  const transport = async () => { calls++; entered(); await new Promise(resolve => { release = resolve; }); };
  const first = queue(transport);
  const second = queue(transport);
  first.capture();
  const sequence = add();
  first.capture();
  const sending = first.send(sequence, payload);
  await running;
  assert.equal(await second.send(sequence, payload), false);
  assert.equal(second.retry(sequence), undefined, 'a live attempt cannot be retried by another caller');
  release();
  assert.equal(await sending, true);
  assert.equal(calls, 1);
  assert.equal(first.attempts(sequence).length, 1);
});

test('a real process interruption leaves unknown receipt state rather than blindly replaying after restart', async t => {
  const fixture = await setup(t, true);
  const { queue, add, clock, path } = fixture;
  const initial = queue();
  initial.capture();
  const sequence = add();
  initial.capture();
  fixture.close();
  await execute(process.execPath, ['--input-type=module', '-e', `
    import { Storage } from './dist/core/storage.js';
    import { NotificationDeliveries } from './dist/core/notification-delivery.js';
    const storage = await Storage.open(process.argv[1]);
    const deliveries = new NotificationDeliveries(storage.db, 'owner', {
      now: () => Number(process.argv[3]), notify: async () => { process.exit(0); }
    });
    await deliveries.send(Number(process.argv[2]), { title: 'queued', body: 'queued' });
  `, path, String(sequence), String(clock.value)]);
  await fixture.reopen();
  let calls = 0;
  const restarted = queue(async () => { calls++; });
  assert.equal(restarted.list()[0].state, 'sending');
  assert.equal(restarted.recover(), false, 'a live lease is not stolen');
  clock.value += 30_000;
  assert.equal(restarted.recover(), true);
  assert.equal(restarted.list()[0].state, 'unknown');
  assert.equal(restarted.list()[0].lastError, 'notification_attempt_interrupted');
  assert.equal(restarted.attempts(sequence)[0].state, 'unknown');
  assert.deepEqual(restarted.ready(), []);
  assert.equal(calls, 0);
  assert.equal(restarted.retry(sequence).state, 'pending');
  await restarted.send(sequence, payload);
  assert.equal(calls, 1);
  assert.deepEqual(restarted.attempts(sequence).map(row => row.state), ['unknown', 'accepted']);
});

test('a transport that never returns is bounded and retains an unknown result', async t => {
  const { queue, add } = await setup(t);
  const deliveries = queue(async () => new Promise(() => {}), { timeoutMs: 5 });
  deliveries.capture();
  const sequence = add();
  deliveries.capture();
  assert.equal(await deliveries.send(sequence, payload), true);
  assert.deepEqual([deliveries.list()[0].state, deliveries.list()[0].nextAttemptAt, deliveries.list()[0].lastError],
    ['unknown', null, 'notification_transport_timeout']);
  assert.deepEqual(deliveries.ready(), []);
});

test('OS command errors and unsupported platforms are not reported as accepted', async () => {
  const commands = [];
  const execute = (bin, args, done) => { commands.push([bin, args]); done(null); };
  await assert.rejects(createSystemNotify({ platform: 'win32', execute })('title', 'body'),
    error => error instanceof NotificationDeliveryError && error.outcome === 'permanent' && /unsupported/.test(error.message));
  assert.equal(commands.length, 0);
  await createSystemNotify({ platform: 'darwin', execute })('title', 'body');
  assert.equal(commands[0][0], 'osascript');
  assert.deepEqual(commands[0][1].slice(-2), ['title', 'body']);
  await assert.rejects(createSystemNotify({ platform: 'linux', execute: (bin, args, done) => {
    assert.equal(bin, 'notify-send');
    assert.deepEqual(args, ['--', 'title', 'private body']);
    done(Object.assign(new Error('spawn failed with private body'), { code: 'ENOENT' }));
  } })('title', 'private body'), error => error.outcome === 'retryable' && /ENOENT/.test(error.message) && !/private body/.test(error.message));
  await assert.rejects(createSystemNotify({ platform: 'linux', execute: (_bin, _args, done) => {
    done(Object.assign(new Error('terminated'), { killed: true, signal: 'SIGTERM' }));
  } })('title', 'body'), error => error.outcome === 'unknown');
});

test('permanent notification errors do not burn through automatic retries', async t => {
  const { queue, add } = await setup(t);
  const deliveries = queue(createSystemNotify({ platform: 'win32' }));
  deliveries.capture();
  const sequence = add();
  deliveries.capture();
  await deliveries.send(sequence, payload);
  assert.deepEqual([deliveries.list()[0].state, deliveries.list()[0].attempts, deliveries.list()[0].nextAttemptAt], ['failed', 1, null]);
  assert.match(deliveries.list()[0].lastError, /unsupported/);
});

test('an old unresolved notification remains visible ahead of fifty newer successful deliveries', async t => {
  const { queue, add } = await setup(t);
  const deliveries = queue(async (_title, body) => {
    if (body === 'old failure') throw new NotificationDeliveryError('permanent', 'channel rejected');
  });
  deliveries.capture();
  const old = add();
  deliveries.capture();
  await deliveries.send(old, { title: 'Earlier issue', body: 'old failure' });
  let latest;
  for (let index = 0; index < 50; index++) {
    latest = add();
    deliveries.capture();
    await deliveries.send(latest, { title: 'Later progress', body: String(index) });
  }
  const visible = deliveries.list();
  assert.equal(visible.length, 50);
  assert.deepEqual([visible[0].feedSequence, visible[0].state], [old, 'failed']);
  assert.equal(visible[1].feedSequence, latest);
  assert.equal(deliveries.list(1)[0].feedSequence, old);
});
