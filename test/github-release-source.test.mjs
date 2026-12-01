import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observeGitHubReleases } from '../dist/core/github-release-observer.js';
import { Governance } from '../dist/core/governance.js';
import { fixturePlanner } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';

const interval = 300_000;
const firstTime = Date.UTC(2026, 0, 1);
const signal = new AbortController().signal;
const config = { sourceId: 'releases', repository: 'Sample/Project', intervalMs: interval, maxAgeMs: 86_400_000 };
const nextPage = '<https://untrusted.fixture/next>; rel="next"';
const release = (id, other = {}) => ({ id, tag_name: `v${id}`, draft: false, prerelease: false,
  published_at: new Date(firstTime - 60_000 + id).toISOString(), body: 'Untrusted release notes', ...other });
const reply = (items, headers = {}) => Response.json(items, { headers });

function ownerCommands(kernel) {
  let commands = 0;
  return (projectId, type, payload, expected = 'allow') => {
    const project = kernel.status('owner').find(row => row.id === projectId);
    const result = kernel.command('owner', { projectId, version: 1, type, commandId: `release-test-${++commands}`, payload,
      ...(project ? { expectedVersion: project.version } : {}) });
    assert.equal(result.verdict, expected, result.reason);
    return result;
  };
}

function activate(send, project) {
  send(project, 'CreateProject', { title: project, workspace: '/fixture' });
  send(project, 'ActivateCharter', { purpose: 'Track public releases', reportIntervalMs: interval });
}

test('public release polls checkpoint, resume with ETag, and catch up from the authorized project only', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'perpetua-github-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'employee.sqlite');
  let storage = await Storage.open(path);
  t.after(() => storage.close());
  let now = firstTime;
  const clock = { now: () => now };
  let kernel = new Governance(storage, clock);
  const send = ownerCommands(kernel);
  activate(send, 'garden');
  activate(send, 'studio');
  assert.throws(() => send('garden', 'ConfigureGitHubReleaseSource', { ...config, repository: 'Sample/..' }), /pattern/);
  send('garden', 'ConfigureGitHubReleaseSource', config);
  send('studio', 'ConfigureGitHubReleaseSource', config, 'deny');
  send('studio', 'GrantFixtureSource', { sourceId: config.sourceId, maxAgeMs: 1000 }, 'deny');
  assert.equal(kernel.dshSourceStatus('owner', config.sourceId, 'garden'), undefined);
  assert.deepEqual(kernel.ingestSourceEvent('owner', config.sourceId, {
    eventId: 'forged', schemaVersion: 1, sequence: 1, observedAt: now, text: 'Forged GitHub data', evidenceDigest: 'a'.repeat(64),
  }), { state: 'denied', reason: 'source_not_granted' });
  const requests = [];
  const poll = fetcher => observeGitHubReleases(kernel, 'owner', signal, (url, options) => {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/sample/project/releases');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    requests.push([url.searchParams.get('page'), new Headers(options.headers).get('If-None-Match')]);
    return fetcher(url);
  }, clock.now);
  assert.equal(await poll(() => reply([release(10), release(11, { draft: true, published_at: null })], {
    ETag: 'W/"old"', Link: nextPage,
  })), true);
  assert.equal(kernel.sources('owner')[0].cursor, 1);
  assert.equal(kernel.sources('owner')[0].nextPollAt, now + interval);
  send('garden', 'ConfigureGitHubReleaseSource', { ...config, maxAgeMs: config.maxAgeMs * 2 });
  assert.equal(kernel.sources('owner')[0].nextPollAt, now + interval);
  assert.equal(await poll(() => assert.fail('poll must wait for its schedule')), false);
  storage.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  now += interval;
  assert.equal(await poll(() => new Response(null, { status: 304 })), true);
  now += interval;
  assert.equal(await poll(url => url.searchParams.get('page') === '1'
    ? reply([release(12)], { ETag: 'W/"new"', Link: nextPage }) : reply([release(11), release(10)])), true);
  assert.deepEqual(requests, [['1', null], ['1', 'W/"old"'], ['1', 'W/"old"'], ['2', null]]);
  const readings = kernel.observations('owner', 0);
  assert.deepEqual(readings.map(row => [row.projectId, row.sourceSequence, JSON.parse(row.text).id]),
    [['garden', 1, 10], ['garden', 2, 11], ['garden', 3, 12]]);
  assert.ok(readings.every(row => !row.text.includes('Untrusted release notes') && row.quality === 'fresh'));
  assert.equal(kernel.sources('owner')[0].cursor, 3);
  assert.equal(kernel.sources('owner')[0].health, 'healthy');
  assert.equal(kernel.events('owner', 0).filter(row => row.type === 'observation.received').length, 3);
  assert.deepEqual(kernel.sources('other-owner'), []);
});

test('a bounded release history gap fences old plans and rebaseline ingests atomically', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = firstTime;
  const clock = { now: () => now };
  const kernel = new Governance(storage, clock);
  const send = ownerCommands(kernel);
  activate(send, 'garden');
  send('garden', 'SetGoal', { goalId: 'goal', title: 'Check a release', baseline: 'No check', target: 'Checked',
    criteria: { kind: 'fixtureValue', expected: 'checked' }, reviewIntervalMs: interval });
  send('garden', 'SetBudget', { units: 1 });
  send('garden', 'GrantMandate', { goalId: 'goal', action: 'fixture.write', maxUnits: 1, expiresAt: now + 2 * interval });
  send('garden', 'ConfigureGitHubReleaseSource', config);
  const poll = fetcher => observeGitHubReleases(kernel, 'owner', signal, fetcher, clock.now);
  assert.equal(await poll(() => reply([release(10)])), true);
  const planning = kernel.claimPlanning();
  assert.equal(planning.observations.length, 1);
  assert.equal(kernel.submitPlanning(planning, await fixturePlanner(planning)), true);
  now += interval;
  const pages = [];
  assert.equal(await poll(url => {
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    return reply([release(20 + page)], { Link: nextPage });
  }), true);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(kernel.sources('owner')[0].cursor, 1);
  assert.equal(kernel.sources('owner')[0].health, 'gap');
  assert.equal(kernel.observations('owner', 0)[0].quality, 'stale');
  assert.equal(kernel.status('owner')[0].tasks[0].dispatchState, 'cancelled');
  assert.equal(kernel.status('owner')[0].committedUnits, 0);

  send('garden', 'RebaselineGitHubReleaseSource', { sourceId: config.sourceId });
  storage.db.exec(`CREATE TEMP TRIGGER reject_release_observation BEFORE INSERT ON fixture_source_observations
    BEGIN SELECT RAISE(ABORT, 'simulated failure before wakeup'); END`);
  await assert.rejects(poll(() => reply([release(25)])), /simulated failure/);
  assert.equal(kernel.sources('owner')[0].cursor, 1);
  assert.equal(kernel.sources('owner')[0].health, 'gap');
  storage.db.exec('DROP TRIGGER reject_release_observation');
  kernel.recover();
  assert.equal(await poll(() => reply([release(25)], { Link: nextPage })), true);
  assert.deepEqual(kernel.observations('owner', 0).map(row => [row.eventId, row.quality]),
    [['gh-release-10', 'stale'], ['gh-release-25', 'fresh']]);
  assert.equal(kernel.sources('owner')[0].cursor, 2);
  assert.equal(kernel.sources('owner')[0].health, 'healthy');
  assert.deepEqual(kernel.events('owner', 0).find(event => event.type === 'source.gap_resolved').payload,
    { cursor: 2, rebaselined: true });
});

test('GitHub limits pause the queue and revocation aborts an in-flight poll', { timeout: 4_000 }, async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = firstTime;
  const clock = { now: () => now };
  const kernel = new Governance(storage, clock);
  const send = ownerCommands(kernel);
  activate(send, 'garden');
  activate(send, 'studio');
  send('garden', 'ConfigureGitHubReleaseSource', config);
  send('studio', 'ConfigureGitHubReleaseSource', { ...config, sourceId: 'studio-releases', repository: 'sample/studio' });
  const poll = fetcher => observeGitHubReleases(kernel, 'owner', signal, fetcher, clock.now);
  const retryAt = now + 2 * interval;
  assert.equal(await poll(() => new Response(null, { status: 429, headers: { 'Retry-After': '600' } })), true);
  assert.equal(kernel.sources('owner')[0].health, 'rate_limited');
  now = retryAt - 1;
  kernel.recover();
  assert.equal(await poll(() => assert.fail('rate limit applies to both sources')), false);
  now = retryAt;
  const entered = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const pending = poll((url, { signal }) => {
    assert.equal(url.pathname, '/repos/sample/studio/releases');
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted.resolve();
      reject(signal.reason);
    }, { once: true }));
  });
  await entered.promise;
  assert.equal(await poll(() => assert.fail('polls are serialized')), false);
  send('studio', 'RevokeGitHubReleaseSource', { sourceId: 'studio-releases' });
  await aborted.promise;
  assert.equal(await pending, true);
  assert.equal(kernel.sources('owner')[1].health, 'revoked');
  assert.equal(kernel.sources('owner')[1].cursor, 0);
  assert.deepEqual(kernel.observations('owner', 0), []);
});
