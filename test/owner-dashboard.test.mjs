import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';
import { IdeaExploration } from '../dist/business/lab/idea-exploration.js';

// Run with PERPETUA_PLAYWRIGHT_MODULE=playwright and optionally PERPETUA_BROWSER_EXECUTABLE
// and PERPETUA_SCREENSHOT_DIR after building. The browser tooling is development-only.
const playwrightModule = process.env.PERPETUA_PLAYWRIGHT_MODULE;
test('workbench controls have unique DOM targets and preserve legacy employee links without a primary employee tab', async () => {
  const html = await readFile(new URL('../web/owner/index.html',import.meta.url),'utf8');
  const source = await readFile(new URL('../web/owner/app.js',import.meta.url),'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match=>match[1]);
  assert.equal(new Set(ids).size,ids.length,'duplicate IDs would route Owner actions to the wrong control');
  for (const [,id] of source.matchAll(/\b(?:byId|bindForm)\('([^']+)'/g)) assert.ok(ids.includes(id),'missing control: ' + id);
  const sidebar = html.match(/<nav class="sidebar"[\s\S]*?<\/nav>/)[0];
  assert.equal(sidebar.includes('href="#/employees"'),false);
  assert.ok(html.includes('href="#/settings/team"'));
  assert.ok(html.includes('id="employees"'),'old employee links retain a real route');
});
test('the Owner dashboard counts a still-running DSH writer but leaves the reviewer idle during upload', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const token = 'fixture-work-now';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(8_000);
  await page.route('**/v1/employees', route => route.fulfill({ json: { employees: [
    { id: 'fixture-writer', name: '测试执笔', status: 'active', department: 'operations' },
    { id: 'fixture-reviewer', name: '测试审稿', status: 'active', department: 'operations' },
    { id: 'fixture-engineer', name: '测试研发', status: 'active', department: 'engineering' },
  ], jobs: [
    // 等额度 is Todo on the ticket board, so its engineer is idle here too.
    { id: 'waiting-quota', employeeId: 'fixture-engineer', state: 'awaiting_resource',
      issueStatus: { status: 'todo', statusLabel: 'Todo', statusNote: '等额度' } },
  ], drafts: [] } }));
  await page.route('**/v1/operations', route => route.fulfill({ json: {
    drafts: [
      { directiveId: 'still-writing', status: 'in_progress', turnRunning: true },
      { directiveId: 'uploading', status: 'in_progress', statusNote: '上传草稿箱' },
    ],
    jobs: [
      { draftId: 'still-writing', state: 'blocked', stage: 'write', leadEmployeeId: 'fixture-writer' },
      { draftId: 'uploading', state: 'complete', stage: 'review', reviewerEmployeeId: 'fixture-reviewer' },
    ],
  } }));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('#team-now [data-employee="fixture-writer"].working').getByText('写稿').waitFor();
  await page.locator('#team-now [data-employee="fixture-reviewer"]').getByText('空闲').waitFor();
  await page.locator('#running').getByText('内容创作部 · 测试执笔').waitFor();
  assert.equal(await page.locator('#running').getByText('内容创作部 · 测试审稿').count(), 0);
  // A job waiting for quota is Todo on the board; 公司此刻 and 进行中 must agree and show its engineer idle.
  await page.locator('#team-now [data-employee="fixture-engineer"]').getByText('空闲').waitFor();
  assert.equal(await page.locator('#running').getByText('研发部 · 测试研发').count(), 0);
});
test('desktop v2 renders every route and preserves the local Owner approval flows', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  const kernel = new Governance(storage);
  const token = 'fixture-desktop-v2-control';
  const config = { ownerId: 'owner', token, exploration: new IdeaExploration(storage.db,kernel) };
  const server = controlServer(kernel, config);
  const out = process.env.PERPETUA_SCREENSHOT_DIR;
  if (out) await mkdir(out, { recursive: true });
  t.after(() => storage.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const settingsUrl = base + 'v1/workspace-settings';
  const hasDiscovery = (await fetch(settingsUrl, { headers: auth })).ok;
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error));
  const requests = [];
  page.on('request', request => requests.push(new URL(request.url())));
  const hits = path => requests.filter(url => url.pathname === path);
  await page.goto(base);
  await page.locator('#token').fill('invalid-fixture');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('status').getByText('控制令牌无效。').waitFor();
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('#secretary').waitFor();
  assert.equal(hits('/v1/project-discovery').length, 0);
  assert.equal(hits('/v1/wechat/reach').at(-1).search, '?recent=1');
  assert.equal(await page.locator('#ops-count').textContent(), '1');
  for (const width of [1440, 1200]) {
    await page.setViewportSize({ width, height: 940 });
    for (const [route, title, empty] of [
      ['secretary', '秘书', '暂无简报或待决定事项。'], ['dev', '研发部', '暂无项目。'],
      ['ops', '内容创作部', '暂无已发布内容的数据。'], ['lab', '实验室', '暂无想法。'],
      ['settings', '设置', hasDiscovery ? '还没有添加文件夹。点「添加文件夹」选一个放代码的文件夹。' : '项目来源接口尚未接入。'],
    ]) {
      await page.locator('.sidebar a[href="#/' + route + '"]').click();
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      await page.locator('#' + route).getByText(empty, { exact: true }).waitFor();
      assert.equal(await page.locator('.route:visible').count(), 1);
      if (out) await page.screenshot({ path: out + '/' + route + '-' + width + '.png', fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1199, height: 940 });
  await page.locator('.sidebar a[href="#/ops"]').click();
  await page.locator('#ops').waitFor();
  const sidebar = await page.locator('#ops aside').boundingBox();
  const content = await page.locator('#ops .primary').boundingBox();
  assert.ok(sidebar.y >= content.y + content.height);
  await page.getByRole('link', { name: /抖音/ }).click();
  await page.getByRole('heading', { name: '抖音流水线' }).waitFor();
  assert.equal(hits('/v1/project-discovery').length, 1);
  await page.route('**/v1/wechat/reach*', route => route.fulfill({ json: { reports: new URL(route.request().url()).searchParams.get('after') === '0' ? [{
    sequence: 1, projectId: 'garden', accountId: 'official', articleId: '123_1', publishedOn: '2026-12-01',
    report: { windowDays: 3, target: { title: '测试文章', readUsers: 0 }, medianReadUsers: null, differenceReadUsers: null,
      gaps: ['insufficient_known_baseline'] },
  }] : [] } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('link', { name: /公众号/ }).click();
  await page.getByText('3 天阅读人数 0 · 同类基线 不知道 · 差值 不知道').waitFor();
  const nextReach = page.waitForResponse(response => response.url().includes('/v1/wechat/reach?after=1'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await nextReach;
  await page.getByText('3 天阅读人数 0 · 同类基线 不知道 · 差值 不知道').waitFor();
  assert.equal(hits('/v1/project-discovery').length, 1);
  await page.unroute('**/v1/wechat/reach*');
  await page.locator('.sidebar a[href="#/lab"]').click();
  await page.locator('#idea').fill('本地测试想法');
  await page.getByRole('button', { name: '记下' }).click();
  await page.getByRole('heading', { name: '本地测试想法' }).waitFor();
  await page.route('**/v1/ideas', route => route.fulfill({ status: 503, json: { error: 'fixture_unavailable' } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: '重试刷新' }).waitFor();
  await page.getByRole('heading', { name: '本地测试想法' }).waitFor();
  await page.unroute('**/v1/ideas');
  await page.getByRole('button', { name: '重试刷新' }).click();
  await page.getByRole('button', { name: '重试刷新' }).waitFor({ state: 'hidden' });
  for (const command of [
    { type: 'CreateProject', payload: { title: '测试项目', workspace: '/fixture' } },
    { type: 'ActivateCharter', expectedVersion: 1, payload: { purpose: 'Test the workbench', reportIntervalMs: 5_000 } },
  ]) {
    assert.equal(kernel.command('owner', { version: 1, commandId: command.type, projectId: 'garden', ...command }).verdict, 'allow');
  }
  const workspace = "/fixture with ' quote";
  const lastActiveAt = Date.now();
  const sessions = [{ tool: 'claude', sessionId: "my'id", lastActiveAt }];
  const discovered = { title: '测试项目', registeredProjectId: 'garden', workspace, sources: [], sessions,
    continuation: { ...sessions[0], mode: 'resume' } };
  const settings = { roots: ['/fixture'], sessionReuseMaxAgeMs: 604800000 };
  if (hasDiscovery) {
    config.discover = async () => ({
      workspaces: [{ ...discovered, workspace: '/fixture', git: null, lastActiveAt }], unavailable: [], missingRoots: [], sessionsOutsideRoots: 0,
    });
    const saved = await fetch(settingsUrl, { method: 'POST', headers: auth, body: JSON.stringify({ ...settings, expectedVersion: 0 }) });
    assert.equal(saved.status, 200);
  } else {
    let current = { ...settings, version: 1 };
    await page.route('**/v1/project-discovery', route => route.fulfill({ json: { projects: [discovered], missingRoots: [] } }));
    await page.route('**/v1/workspace-settings', async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        assert.deepEqual(body, { expectedVersion: 1, roots: ['/fixture', '/new'], sessionReuseMaxAgeMs: 604800000 });
        current = { ...current, roots: body.roots, version: 2 };
      }
      await route.fulfill({ json: current });
    });
  }
  await page.clock.setFixedTime(new Date(Date.now() + 6 * 60_000));
  const currentProjects = page.waitForResponse(response => response.url().endsWith('/v1/status'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await currentProjects;
  await page.locator('.sidebar a[href="#/dev"]').click();
  await page.getByRole('button', { name: '续接会话' }).click();
  assert.equal(hits('/v1/project-discovery').length, 2);
  const expectedPath = hasDiscovery ? '/fixture' : "/fixture with '\\'' quote";
  assert.equal(await page.locator('#command').inputValue(), "cd -- '" + expectedPath + "' && claude --resume 'my'\\''id'");
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('.sidebar a[href="#/secretary"]').click();
  // Project actions come from the secretary conversation. Submit one through the API the secretary uses.
  const pending = await page.evaluate(async credential => (await fetch('/v1/owner-messages', {
    method: 'POST', headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: crypto.randomUUID(), threadId: 'secretary', text: '暂停测试项目', projectCandidates: ['garden'], intent: { type: 'PauseProject' } }),
  })).json(), token);
  assert.equal(pending.message.state, 'awaiting_confirmation');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: '查看并确认' }).click();
  await page.getByRole('dialog', { name: '确认动作' }).waitFor();
  assert.equal(kernel.status('owner')[0].state, 'active');
  if (out) await page.screenshot({ path: out + '/secretary-confirmation.png', fullPage: true });
  await page.getByRole('button', { name: '返回', exact: true }).click();
  assert.equal(kernel.status('owner')[0].state, 'active');
  await page.getByRole('button', { name: '查看并确认' }).click();
  await page.getByRole('button', { name: '确认执行' }).click();
  await page.getByText('已执行你确认的动作。', { exact: false }).waitFor();
  assert.ok(hits('/v1/owner-messages').some(url => url.searchParams.has('ids')));
  assert.equal(hits('/v1/owner-messages').filter(url => url.searchParams.has('recent')).length, 1);
  assert.equal(kernel.status('owner')[0].state, 'paused');
  const createdAt = Date.now();
  assert.equal(kernel.reportFromDepartment('owner', { projectId: 'garden', department: 'engineering',
    reportId: 'web-decision', factKey: 'next-step', causationId: 'web-cycle', createdAt,
    kind: 'decision', urgency: 'now', summary: '决定下一步', evidenceRefs: [],
    decision: { options: [
      { id: 'repair', label: '先修复', cost: '一天', consequence: '完成修复' },
      { id: 'review', label: '先核查', cost: '半天', consequence: '确认原因' },
    ], recommendedOptionId: 'repair', expiresAt: createdAt + 900_000, safeDefault: 'defer' },
  }).status, 'recorded');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  // The options are read, not clicked: the Owner tells the secretary, who records the choice.
  await page.locator('.report-options li', { hasText: '先修复 · 部门推荐' }).waitFor();
  assert.equal(await page.locator('.report-options button').count(), 0);
  if (out) await page.screenshot({ path: out + '/secretary-p6.2-decision.png', fullPage: true });
  assert.equal(kernel.command('owner', { version: 1, commandId: 'web-choose', projectId: 'garden', type: 'RecordProjectDirective',
    expectedVersion: kernel.status('owner')[0].version, payload: { kind: 'choose', sourceReportId: 'web-decision', payload: { optionId: 'repair' } } }).verdict, 'allow');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('heading', { name: '指令回执 · 测试项目' }).waitFor();
  await page.locator('.report-options li', { hasText: '先修复 · 部门推荐' }).waitFor({ state: 'hidden' });
  await page.getByText('已决定', { exact: true }).waitFor();
  assert.ok(hits('/v1/secretary/feed').length > 1);
  assert.ok(hits('/v1/secretary/feed').every(url => url.search === '?recent=1'));
  assert.deepEqual(kernel.projectDirectives('owner', 'garden')[0].payload, { optionId: 'repair' });
  if (out) await page.screenshot({ path: out + '/secretary-p6.2-receipt.png', fullPage: true });
  await page.locator('.sidebar a[href="#/settings"]').click();
  await page.locator('#source-list').getByRole('heading', { name: '/fixture', exact: true }).waitFor();
  // Without a folder chooser on this server the page asks for the path instead; the choice applies at once.
  await page.getByRole('button', { name: '添加文件夹' }).click();
  await page.locator('#root-path').fill('/new');
  await page.locator('#root-manual').getByRole('button', { name: '添加', exact: true }).click();
  await page.locator('#source-list').getByRole('heading', { name: '/new', exact: true }).waitFor();
  await page.locator('.settings-tabs a[href="#/settings/attention"]').click();
  await page.locator('#morning-time').fill('08:10');
  await page.locator('#evening-time').fill('19:20');
  await page.getByRole('button', { name: '保存汇报设置' }).click();
  await page.getByRole('button', { name: '确认执行' }).click();
  await page.locator('#attention').getByRole('heading', { name: '下次汇报' }).waitFor();
  assert.equal(kernel.secretaryFeed('owner', 0).schedule.morningMinute, 490);
  assert.equal(kernel.secretaryFeed('owner', 0).schedule.eveningMinute, 1160);
  await page.locator('.settings-tabs a[href="#/settings/channels"]').click();
  await page.locator('#wechat-account').fill('official');
  await page.locator('#wechat-secret').fill('fixture-wechat-token');
  await page.getByRole('button', { name: '保存并授权读取' }).click();
  assert.equal(await page.locator('#wechat-secret').inputValue(), '');
  await page.getByRole('button', { name: '确认执行' }).click();
  await page.getByRole('status').getByText('已执行确认的动作。').waitFor();
  const projectCommand = (type, payload) => {
    const expectedVersion = kernel.status('owner')[0].version;
    const result = kernel.command('owner', { version: 1, type, projectId: 'garden', commandId: 'web-' + expectedVersion,
      expectedVersion, payload });
    assert.equal(result.verdict, 'allow', result.reason);
  };
  const expiresAt = Date.now() + 60_000;
  projectCommand('ResumeProject', {});
  projectCommand('SetGoal', { goalId: 'publication', title: '发布计划', baseline: '无', target: '核对内容',
    criteria: { kind: 'fixtureValue', expected: 'test' }, reviewIntervalMs: 1_000 });
  projectCommand('SetBudget', { units: 2 });
  projectCommand('GrantLocalNode', { maxSlots: 1, expiresAt });
  for (const publicationId of ['send-test', 'reject-test']) {
    projectCommand('ProposeFixturePublication', { publicationId, goalId: 'publication', revisionId: publicationId,
      content: '<b>预览 ' + publicationId + '</b>', channelId: 'fixture-web', expiresAt,
      windows: [{ metricVersion: 'fixture.receipts.v1', windowMs: 100, dueAfterMs: 40, retryAfterMs: 80 }] });
  }
  const preview = base + 'v1/projects/garden/publications/send-test/preview';
  assert.equal((await fetch(preview)).status, 401);
  assert.equal((await fetch(preview.replace('/garden/', '/other/'), { headers: auth })).status, 404);
  await page.locator('.sidebar a[href="#/secretary"]').click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const pendingApproval = page.locator('#secretary-feed .decision').filter({ hasText: 'send-test' });
  // Approval is asked and answered through the secretary; the card only says so and has nothing to click.
  await pendingApproval.getByText(/跟秘书说「批准」或「打回」/).waitFor();
  assert.equal(await pendingApproval.getByRole('button').count(), 0);
  assert.equal(kernel.status('owner')[0].publications.find(item => item.id === 'send-test').state, 'proposed');
  const publicationCommand = (type, publicationId, payload) => {
    const expectedVersion = kernel.status('owner')[0].version;
    assert.equal(kernel.command('owner', { version: 1, type, projectId: 'garden', commandId: 'secretary-' + publicationId,
      expectedVersion, payload: { publicationId, ...payload } }).verdict, 'allow');
  };
  const { digest } = await (await fetch(preview, { headers: auth })).json();
  publicationCommand('ApproveFixturePublication', 'send-test', { digest });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await pendingApproval.waitFor({ state: 'hidden' });
  assert.equal(kernel.status('owner')[0].publications.find(item => item.id === 'send-test').state, 'authorized');
  assert.equal((await fetch(preview, { headers: auth })).status, 404);
  await page.locator('.sidebar a[href="#/ops"]').click();
  const pendingRejection = page.locator('#fixture-pending .decision').filter({ hasText: 'reject-test' });
  await pendingRejection.getByText(/跟秘书说/).waitFor();
  assert.equal(await pendingRejection.getByRole('button').count(), 0);
  assert.equal(kernel.status('owner')[0].publications.find(item => item.id === 'reject-test').state, 'proposed');
  publicationCommand('CancelFixturePublication', 'reject-test', {});
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await pendingRejection.waitFor({ state: 'hidden' });
  assert.equal(kernel.status('owner')[0].publications.find(item => item.id === 'reject-test').state, 'cancelled');
  const secretaryWorkspace = await mkdtemp(join(tmpdir(), 'perpetua-desktop-secretary-'));
  t.after(() => rm(secretaryWorkspace, { recursive: true, force: true }));
  const reply = Promise.withResolvers();
  config.secretary = new SecretaryAgent(storage.db, kernel, config.ownerId, {
    workspace: secretaryWorkspace,
    agent: () => ({ kind: 'dsh', bin: '/fixture/dsh' }),
    turn: async () => {
      await reply.promise;
      await writeFile(join(secretaryWorkspace, 'memory.md'), '# 记忆\n\n桌面秘书测试记忆');
      // The agent records the idea itself with its ./perpetua tool; nothing waits for a click.
      await new Promise((resolve, reject) => execFile(join(secretaryWorkspace, 'perpetua'), ['idea', '桌面秘书测试想法'],
        { cwd: secretaryWorkspace }, error => error ? reject(error) : resolve()));
      return { sessionId: 'fixture', text: '记下了。' };
    },
  });
  await page.locator('.sidebar a[href="#/secretary"]').click();
  await page.locator('#secretary-text').fill('记一个桌面秘书测试想法');
  await page.locator('#secretary-form').getByRole('button', { name: '发送' }).click();
  await page.getByText('已收到 · 暂在排队', { exact: true }).waitFor();
  const answering = config.secretary.answerNext();
  try {
    await page.getByText('秘书正在想…', { exact: true }).waitFor();
  } finally {
    reply.resolve();
    assert.equal(await answering, true);
  }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const action = page.locator('.relay').filter({ hasText: '记下想法' });
  await action.getByText('✓ 已交出', { exact: true }).waitFor();
  assert.equal(await action.locator('button:not(.relay-head)').count(), 0);
  assert.equal(kernel.ideas('owner').some(idea => idea.text === '桌面秘书测试想法'), true);
  await page.getByRole('button', { name: '展开今天、进行中和通知' }).click();
  await page.locator('#secretary-memory').filter({ hasText: /^桌面秘书测试记忆$/ }).waitFor();
  await page.getByRole('button', { name: '收起今天、进行中和通知' }).click();
  await page.locator('.sidebar a[href="#/settings"]').click();
  assert.equal(await page.locator('#disconnect').isVisible(), false, 'settings open on the first tab');
  await page.locator('.settings-tabs a[href="#/settings/connection"]').click();
  await page.getByRole('button', { name: '断开' }).click();
  await page.locator('#connect').waitFor();
  assert.equal(await page.locator('#root-path').inputValue(), '');
  assert.equal(await page.locator('#secretary-feed').textContent(), '');
  assert.equal(await page.locator('#secretary-memory').textContent(), '');
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.deepEqual(errors, []);
});

test('Owner manages the default team in Settings, sees a named employee work and preserves delivery review', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const { EngineeringDelivery } = await import('../dist/business/engineering/engineering-delivery.js');
  const { EngineeringPatrol } = await import('../dist/business/engineering/engineering.js');
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const g = new Governance(storage);
  const owner = 'owner';
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-roster-ui-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  g.command(owner, { version: 1, projectId: 'demo', type: 'CreateProject', commandId: 'create',
    payload: { title: '导出工具', workspace: directory } });
  const delivery = new EngineeringDelivery(storage.db,g,owner,(kind = 'codex') => ({ kind, bin: 'fixture' }), undefined,
    async (_agent,workspace,_prompt,_signal,_record,turn) => { turn.started(); await writeFile(join(workspace,'result.txt'),'已提交导出修复'); return '已提交导出修复'; });
  assert.equal(g.command(owner,{version:1,projectId:'demo',type:'ActivateCharter',commandId:'activate',expectedVersion:1,
    payload:{purpose:'交付可靠的导出工具',reportIntervalMs:60000}}).verdict,'allow');
  const patrol = new EngineeringPatrol(storage.db,g,owner,{ discover: async () => [], delivery });
  const { Operations } = await import('../dist/business/editorial/operations.js');
  const operations = new Operations(storage.db,g,owner,{});
  const editor = delivery.team.save({ name:'阿禾', department:'operations', instructions:'',runtime:null });
  g.command(owner,{ version:1,projectId:'content',type:'CreateProject',commandId:'create-content',
    payload:{ title:'技术文章',workspace:join(directory,'content') } });
  storage.db.exec("UPDATE projects SET state='active' WHERE id='content'; INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','content','operations')");
  const token = 'fixture-desktop-team-control';
  const server = controlServer(g,{ ownerId: owner, token, delivery, operations });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  assert.equal(await page.locator('.sidebar a[href="#/employees"]').count(),0);
  await page.locator('.sidebar a[href="#/settings"]').click();
  await page.locator('.settings-tabs a[href="#/settings/team"]').click();
  const engineer = delivery.team.resolveRecipient({role:'engineer'}).employeeId;
  assert.equal(delivery.team.overview().teams.length,4);
  await page.locator('#settings-team-list .member-row').filter({has:page.locator('a[href="#/employees/' + engineer + '"]')}).getByRole('button',{name:'编辑档案'}).click();
  await page.getByLabel('姓名').fill('小林');
  await page.locator('#employee-profile-instructions summary').click();
  await page.getByLabel('工作指令').fill('先复现问题');
  await page.getByRole('button',{name:'保存成员档案'}).click();
  await page.locator('#settings-team-list').getByRole('link',{name:'小林',exact:true}).click();
  await page.locator('#employee-title').getByText('小林',{exact:true}).waitFor();
  // Work is given through the secretary; the employee page has no dispatch form.
  assert.equal(await page.getByRole('button',{name:'授权并派单'}).count(),0);
  const dispatched = await delivery.dispatch({ projectId:'demo', employeeId:engineer, goal:'修复导出', session:{mode:'new',tool:'codex'}, workspace:'auto',
    operationId:'dispatch-export', editorial:{ employeeId:editor, projectId:'content' } });
  assert.equal(dispatched.status,'queued');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#employee-jobs').getByText(/Todo/).waitFor();
  const job = delivery.team.overview().jobs[0];
  await delivery.next();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const card = page.locator('#employee-jobs');
  // The review is the Owner's words to the secretary; the job card only says it is waiting for them.
  await card.getByText(/In Review/).waitFor();
  assert.equal(await card.getByRole('button',{name:/验收通过|退回修改/}).count(),0);
  assert.deepEqual(delivery.revise({ reportId:job.id, note:'请补充示例' }), { status:'queued', reportId:job.id, attempt:2 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await card.getByText(/等待续办 · Codex/).waitFor();
  await delivery.next();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await card.getByText('历次交付（1）').click();
  await card.getByText('第 1 次 · Codex').waitFor();
  await card.getByText(/In Review/).waitFor();
  assert.equal(delivery.close({ reportId:job.id }),true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#employee-jobs').getByText(/Done · 执行工具 Codex/).waitFor();
  await operations.writeChosenDrafts();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await card.getByRole('link',{name:'阿禾'}).click();
  await page.locator('#employee-jobs').getByText('工程复盘 · 修复导出').waitFor();
});

test('lab keeps capture idempotent and archives an expired exploration without a form', {skip:!playwrightModule},async t => {
  const {chromium} = await import(playwrightModule);
  const {EngineeringDelivery} = await import('../dist/business/engineering/engineering-delivery.js');
  const storage = await Storage.open(':memory:'); t.after(()=>storage.close());
  const g = new Governance(storage), owner = 'owner';
  const delivery = new EngineeringDelivery(storage.db,g,owner,()=>({kind:'codex',bin:'fixture'}));
  let now=Date.now();
  const exploration = new IdeaExploration(storage.db,g,{now:()=>now});
  const token = 'fixture-lab-workbench';
  const server = controlServer(g,{ownerId:owner,token,delivery,exploration}); server.listen(0,'127.0.0.1');
  await once(server,'listening'); t.after(()=>new Promise(resolve=>server.close(resolve)));
  const browser = await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE}); t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:940}}); page.setDefaultTimeout(8000);
  const errors = []; page.on('pageerror',error=>errors.push(error));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.locator('#token').fill(token); await page.locator('#connect button').click();
  await page.locator('.sidebar a[href="#/lab"]').click();
  await page.locator('#lab-access').getByText(/还没有授权的实验室项目/).waitFor();
  const captures = []; let loseReply = true;
  await page.route('**/v1/lab/capture',async route => {
    captures.push(route.request().postDataJSON());
    const reply = await route.fetch();
    if (loseReply) { loseReply = false; await route.fulfill({status:503,json:{error:'fixture_reply_lost'}}); }
    else await route.fulfill({response:reply});
  });
  await page.locator('#idea').fill('先记下：验证本地导出的可行性');
  await page.locator('#idea-form button').click();
  await page.locator('#notice').getByText('fixture_reply_lost').waitFor();
  await page.locator('#idea-form button').click();
  await page.locator('#ideas').getByRole('heading',{name:'先记下：验证本地导出的可行性'}).waitFor();
  assert.equal(captures.length,2); assert.equal(captures[0].messageId,captures[1].messageId);
  assert.equal(exploration.list(owner).length,1);
  const ideaId = exploration.list(owner)[0].id;
  assert.equal(exploration.detail(owner,ideaId).explorations.length,0,'capture alone never authorizes research');
  const command = (type,payload) => {
    const version = g.status(owner).find(project=>project.id==='lab')?.version;
    const result = g.command(owner,{version:1,projectId:'lab',commandId:'lab-'+type,type,payload,...(version ? {expectedVersion:version} : {})});
    assert.equal(result.verdict,'allow',result.reason);
  };
  command('CreateProject',{title:'实验室授权项目',workspace:'/fixture-lab'});
  command('ActivateCharter',{purpose:'在固定预算内研究不确定性',reportIntervalMs:60000});
  command('SetBudget',{units:20});
  command('RecordProjectDirective',{kind:'handover',payload:{department:'lab'}});
  assert.equal(exploration.configure(owner,{projectId:'lab',weeklyUnits:10,maxConcurrent:1}).status,'configured');
  const initial = exploration.detail(owner,ideaId);
  assert.equal(exploration.start(owner,{requestId:'browser-lab-expire',ideaId,expectedVersion:initial.version,projectId:'lab',
    question:'Can local export work?',criteria:'Check a supplied local sample',deadline:now+60_000,reviewAt:now+30_000}).status,'accepted');
  now+=120_000; await exploration.tick();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await page.locator('#ideas a[href="#/lab/' + ideaId + '"]').click();
  await page.getByRole('button',{name:'关闭探索',exact:true}).waitFor();
  assert.equal(await page.locator('#lab-detail form').count(),0);
  assert.equal(await page.getByText('自己填表',{exact:true}).count(),0);
  await page.locator('#lab-detail summary').getByText('执行记录 · 1 轮',{exact:true}).waitFor();
  const snapshot = exploration.detail(owner,ideaId);
  const request = page.waitForRequest(item=>item.url().endsWith('/v1/lab/decide'));
  await page.getByRole('button',{name:'关闭探索',exact:true}).click();
  assert.equal((await request).postDataJSON().expectedVersion,snapshot.version);
  await page.locator('#lab-detail').getByText('没有形成研究结论。原材料和执行记录已保留。',{exact:true}).waitFor();
  assert.equal(exploration.detail(owner,ideaId).phase,'closed');
  await page.locator('.sidebar a[href="#/lab"]').click();
  await page.locator('#ideas summary').getByText('已收尾 · 1',{exact:true}).waitFor();
  assert.equal(await page.locator('#ideas .lab-done').evaluate(details=>details.open),false);
  assert.deepEqual(errors,[]);
});

test('the project directory form preserves the displayed directory version',
  {skip:!playwrightModule},async t=>{
  const {chromium}=await import(playwrightModule);
  const {WorkspaceRegistry}=await import('../dist/core/workspace-registry.js');
  const {EngineeringDelivery}=await import('../dist/business/engineering/engineering-delivery.js');
  const root=await mkdtemp(join(tmpdir(),'perpetua-workspace-ui-')),repo=join(root,'code');await mkdir(repo);
  const storage=await Storage.open(':memory:'),g=new Governance(storage);
  const delivery=new EngineeringDelivery(storage.db,g,'owner',()=>undefined);delivery.team.initializeDefaults();
  for(const [index,command] of [
    {type:'CreateProject',payload:{title:'目录与会话测试项目',workspace:repo}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'Inspect saved work safely.',reportIntervalMs:60_000}},
  ].entries()) assert.equal(g.command('owner',{version:1,commandId:'workspace-ui-'+index,projectId:'workspace-ui',...command}).verdict,'allow');
  const registry=new WorkspaceRegistry(storage.db,'owner',{dataDirectory:join(root,'data')});
  const token='workspace-ui-fixture',server=controlServer(g,{ownerId:'owner',token,delivery,workspaces:registry});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));storage.close();await rm(root,{recursive:true,force:true});});
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:940}});page.setDefaultTimeout(8000);
  const errors=[],writes=[];page.on('pageerror',error=>errors.push(error));
  page.on('request',request=>{if(request.method()==='POST')writes.push({url:new URL(request.url()).pathname,body:request.postDataJSON()});});
  // Code projects keep their repository; only research and content projects offer a directory change.
  const codeRecord=registry.overview({projectId:'workspace-ui'}).workspaces.find(item=>item.kind==='project');
  if(codeRecord) assert.equal(registry.configureProject({projectId:'workspace-ui',kind:'research',path:repo,expectedVersion:codeRecord.version}).status,'ready');
  else assert.equal(registry.configureProject({projectId:'workspace-ui',kind:'research',path:repo,expectedVersion:0}).status,'ready');
  await page.goto('http://127.0.0.1:'+server.address().port+'/');
  await page.locator('#token').fill(token);await page.locator('#connect button').click();
  await page.locator('.sidebar a[href="#/settings"]').click();
  await page.locator('.settings-tabs a[href="#/settings/lab"]').click();
  assert.equal(await page.locator('#project-workspace-form').isHidden(),true,'a project needs no directory setup until the Owner asks to change it');
  await page.locator('#lab-workspace-list').getByRole('button',{name:'换文件夹'}).first().click();
  await page.locator('#project-workspace-current').getByText('现在用的：'+repo,{exact:true}).waitFor();
  const original=registry.overview({projectId:'workspace-ui'}).workspaces.find(item=>item.kind==='project');
  assert.equal(registry.configureProject({projectId:'workspace-ui',kind:'content',path:repo,expectedVersion:original.version}).status,'ready');
  await page.locator('#project-workspace-path').fill(join(root,'moved-code'));
  const staleResponse=page.waitForResponse(item=>item.url().endsWith('/workspace/migrate'));
  await page.locator('#project-workspace-submit').click();assert.equal((await staleResponse).status(),409);
  assert.equal(writes.at(-1).body.expectedVersion,original.version,'submit does not silently replace the version the Owner read');
  await page.locator('#notice').getByText('项目目录设置已变化，请读取当前设置后再操作。',{exact:true}).waitFor();
  const reload=page.waitForResponse(item=>item.url().endsWith('/v1/workspaces'));
  await page.locator('#project-workspace-reload').click();await reload;
  await page.waitForFunction(()=>document.getElementById('project-workspace-purpose').value==='content');
  await page.locator('#project-workspace-path').fill(join(root,'moved-code'));
  const moved=page.waitForResponse(item=>item.url().endsWith('/workspace/migrate') && item.status()===200);
  await page.locator('#project-workspace-submit').click();await moved;
  assert.equal(writes.at(-1).body.expectedVersion,original.version+1);
  assert.equal(writes.at(-1).body.mode,'copy');
  assert.equal(writes.some(item=>/dispatch|continue|resume|review/.test(item.url)),false,'inspection and reconciliation never issue business execution commands');
  assert.deepEqual(errors,[]);
});

test('the secretary page shows a lab researcher busy while the research attempt is live', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const token = 'fixture-team-now-research';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const employees = [{ id: 'lab-1', name: '小研', department: 'lab', status: 'active' },
    { id: 'lab-2', name: '小探', department: 'lab', status: 'active' }];
  await page.route('**/v1/employees', route => route.fulfill({ json: { employees, jobs: [], drafts: [] } }));
  let attemptState = 'running';
  await page.route('**/v1/lab', route => route.fulfill({ json: { policies: [], ideas: [
    { id: 'idea-1', text: '研究如何在本机部署 Qwen4 35B', state: 'proposed', employeeId: 'lab-1', attemptState, status: attemptState ? 'in_progress' : 'backlog', phase: 'research' }] } }));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  const row = page.locator('#team-now .team-now-row[data-department="lab"]');
  await row.locator('.team-now-mate.working[data-employee="lab-1"]').getByText(/^研究 · 研究如何在本机部署/).waitFor();
  assert.equal(await row.locator('.team-now-mate[data-employee="lab-2"]').getByText('空闲').count(), 1);
  await row.getByText('1 人在做').waitFor();
  attemptState = null;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await row.getByText('都空闲').waitFor();
});

test('cancelled drafts are history, not retryable operations work', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const token = 'cancelled-draft-fixture';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  server.listen(0, '127.0.0.1');
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(8000);
  const overview = {
    drafts: [
      { directiveId: 'cancelled-write', state: 'failed', status: 'cancelled', detail: 'Cancelled writing fixture' },
      { directiveId: 'cancelled-review', reportId: 'fixture-topic', optionId: 'chosen', state: 'written', status: 'cancelled', detail: 'Cancelled review fixture' },
      { directiveId: 'real-blocker', state: 'written', status: 'blocked', detail: 'Real blocker fixture' },
    ],
    jobs: [
      { draftId: 'cancelled-write', title: 'Cancelled writing fixture', stage: 'write', state: 'blocked', reason: 'cancelled', cancellationState: 'cancelled' },
      { draftId: 'cancelled-review', title: 'Cancelled review fixture', stage: 'review', state: 'blocked', reason: 'cancelled', cancellationState: 'cancelled' },
      { draftId: 'real-blocker', title: 'Real blocker fixture', stage: 'review', state: 'blocked', reason: 'fixture_error', cancellationState: 'none' },
      { draftId: 'unknown', title: 'Unknown exit fixture', stage: 'review', state: 'blocked', reason: 'cancellation_pending', cancellationState: 'unknown' },
      { draftId: 'draining', title: 'Stopping fixture', stage: 'review', state: 'blocked', reason: 'cancellation_pending', cancellationState: 'draining' },
    ],
    publications: [{ draftId: 'cancelled-review', phase: 'held' }],
  };
  await page.route('**/v1/operations', route => route.fulfill({ json: overview }));
  await page.route('**/v1/topic-rounds', route => route.fulfill({json:{rounds:[{reportId:'fixture-topic',chosenOptionId:'chosen',
    projectId:'wechat',factKey:'wechat-topics-2026-12-09',state:'answered',evidenceRefs:[],decision:{options:[{id:'chosen',label:'Chosen cancelled topic'}]}}]}}));
  let releaseLifecycle;
  const gate = new Promise(resolve => { releaseLifecycle=resolve; });
  await page.route('**/v1/operations/drafts/*/lifecycle', async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    if (id === 'old-draft') {
      await gate;
      return route.fulfill({json:{draft:{directiveId:id,status:'cancelled',state:'failed',detail:'Old cancelled draft'},job:{state:'blocked',cancellationState:'cancelled'},review:null,publication:null}});
    }
    return route.fulfill({json:{draft:overview.drafts.find(d=>d.directiveId===id) ?? {directiveId:id},
      job:overview.jobs.find(j=>j.draftId===id),publication:overview.publications.find(p=>p.draftId===id)}});
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('a[href="#/ops"]').first().click();
  await page.locator('#ops-work').getByText('Real blocker fixture', { exact: true }).waitFor();
  assert.equal(await page.locator('#ops-work').getByText(/Cancelled .* fixture/).count(), 0);
  assert.equal(await page.locator('#ops-work .ops-work-row').filter({hasText:'Real blocker fixture'}).getByRole('button',{name:'检查后重试'}).count(), 1);
  assert.equal(await page.locator('#ops-work .ops-work-row').filter({hasText:'Stopping fixture'}).getByRole('button',{name:'检查后重试'}).count(), 0);
  for (const title of ['Cancelled writing fixture','Cancelled review fixture']) {
    const card=page.locator('#ops-drafts .draft-tile').filter({hasText:title});
    assert.equal(await card.getByText('已取消', {exact:true}).count(),1);
    assert.equal(await card.getByText(/卡在/).count(),0);
    assert.equal(await card.locator('.draft-steps').count(),0);
  }
  const cancelled = page.locator('#ops-drafts .draft-tile').filter({hasText:'Cancelled review fixture'});
  await cancelled.click();
  await page.locator('#article-pipeline').getByText('已取消',{exact:true}).waitFor();
  assert.equal(await page.locator('#article-chips button').count(),0);
  for (const title of ['Stopping fixture', 'Unknown exit fixture']) {
    await page.locator('#article-back').click();
    await page.locator('#ops-work').getByText(title,{exact:true}).click();
    await page.locator('#article-pipeline').getByText('取消中 · 等待确认已停止',{exact:true}).waitFor();
    assert.equal(await page.locator('#article-chips button').count(),0);
  }
  await page.locator('#article-back').click();
  await page.locator('#ops-work').getByText('Real blocker fixture',{exact:true}).click();
  await page.locator('#article-chips').getByRole('button',{name:'重新审一遍'}).waitFor();

  await page.evaluate(() => {location.hash='#/topics/fixture-topic';});
  await page.locator('#topic-days').getByText('已取消',{exact:true}).waitFor();
  const candidate = page.locator('.topic-draft', {hasText:'Cancelled review fixture'});
  await candidate.getByText('已取消',{exact:true}).waitFor();
  assert.equal(await candidate.getByText(/卡在/).count(),0);
  assert.equal(await candidate.locator('.draft-steps').count(),0);

  await page.evaluate(() => {location.hash='#/article/old-draft';});
  await page.locator('#article-pipeline').getByText('正在核实稿件状态…',{exact:true}).waitFor();
  assert.equal(await page.locator('#article-form').isVisible(),false);
  assert.equal(await page.locator('#article-chips button').count(),0);
  releaseLifecycle();
  await page.locator('#article-pipeline').getByText('已取消',{exact:true}).waitFor();
  await page.locator('#article-title').getByText('Old cancelled draft',{exact:true}).waitFor();
  assert.equal(await page.locator('#article-form').isVisible(),false);
});

test('a blocked article uses the saved markdown heading, never its provider error code as the title', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  const token = 'fixture-article-heading';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); storage.close(); });
  const p = await browser.newPage();
  await p.route('**/v1/operations/drafts/fixture/lifecycle', route => route.fulfill({ json: {
    draft: { directiveId: 'fixture', state: 'failed', status: 'blocked', detail: 'image_unscreenable' },
    job: { stage: 'write', state: 'blocked', reason: 'DSH 图片输入被拒', ticketKey: 'WW-00009' },
  } }));
  await p.route('**/v1/operations/drafts/fixture/article', route => route.fulfill({ json: {
    text: '# 正文里的真实标题\n\n保留好的稿件。', name: 'final.md', layout: '<p>排版</p>',
  } }));
  await p.goto('http://127.0.0.1:' + server.address().port + '/#/article/fixture');
  await p.locator('#token').fill(token); await p.getByRole('button', { name: '连接', exact: true }).click();
  await p.locator('#article-title').getByText('正文里的真实标题').waitFor();
  assert.doesNotMatch(await p.locator('#article-title').textContent(), /image_unscreenable/);
  await p.locator('#article-pipeline').getByText('DSH 图片输入被拒').waitFor();
});


test('a verified stopped article shows its source and really retries the same writing job', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  const token = 'fixture-article-retry';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); storage.close(); });
  const p = await browser.newPage();
  p.setDefaultTimeout(8000);
  let writer = 'unknown';
  const posted = [];
  await p.route('**/v1/operations', route => route.fulfill({json:{drafts:[],jobs:[
    {draftId:'bare',stage:'write',state:'blocked',reason:'writer_ended_without_verified_package',title:'按两条材料比较工作流'},
  ]}}));
  await p.route('**/v1/operations/drafts/bare/lifecycle', route => route.fulfill({ json: {
    draft: { directiveId: 'bare', state: 'failed', status: 'blocked', detail: 'writer_ended_without_verified_package' },
    job: { stage: 'write', state: writer === 'queued' ? 'pending' : 'blocked', reason: 'writer_ended_without_verified_package', ticketKey: 'WW-00015' },
    source: { title: '按两条材料比较工作流', urls: ['https://example.test/read-first', 'javascript:alert(1)'] },
    ...(writer === 'stopped' ? { stoppedWriteUpdatedAt: 500 } : {}),
  } }));
  await p.route('**/v1/operations/drafts/bare/article', route => route.fulfill({ status:404, json:{error:'draft_text_not_found'} }));
  await p.route('**/v1/operations/retry-draft', route => {
    posted.push(route.request().postDataJSON());
    writer = 'queued';
    return route.fulfill({ json:{ok:true,stage:'write'} });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  await p.goto(base + '/#/ops');
  await p.locator('#token').fill(token); await p.getByRole('button', { name: '连接', exact: true }).click();
  const work = p.locator('#ops-work');
  await work.getByRole('link',{name:'打开稿单重试'}).waitFor();
  assert.equal(await work.getByRole('button',{name:'重试这张稿单'}).count(),0,'the stale list cannot mutate a draft');
  await work.getByRole('link',{name:'打开稿单重试'}).click();
  assert.equal(posted.length,0,'opening the fresh detail view is not a retry');
  await p.locator('#article-title').getByText('按两条材料比较工作流').waitFor();
  await p.locator('#article-pipeline').getByText('写稿已结束，未交付可核实的完整稿件。已有文件保留。').waitFor();
  assert.equal(await p.getByRole('button',{name:'重试这张稿单'}).count(),0,'not allowed without known exit evidence');
  assert.equal(posted.length,0);
  writer='stopped';
  await p.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await p.getByRole('button',{name:'重试这张稿单'}).waitFor();
  assert.match(await p.locator('#article-title').textContent(), /WW-00015.*按两条材料比较工作流/);
  assert.equal(await p.locator('#article-sources a').count(),1,'untrusted non-HTTP links never become actions');
  assert.equal(await p.locator('#article-sources a').getAttribute('href'),'https://example.test/read-first');
  await p.getByRole('button',{name:'重试这张稿单'}).click();
  await p.locator('#article-text').getByText('写稿已排队，还没有正文。').waitFor();
  assert.deepEqual(posted,[{ draftId:'bare',expectedStoppedWriteUpdatedAt:500 }]);
  assert.equal(await p.getByRole('button',{name:'重试这张稿单'}).count(),0);
});

test('article page exposes three channel drafts and posts only after explicit confirmation', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  const token = 'fixture-channel-drafts';
  const server = controlServer(new Governance(storage), { ownerId:'owner', token });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const browser = await chromium.launch({ executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); storage.close(); });
  const page=await browser.newPage({viewport:{width:390,height:736}});
  const calls = [], digest='ab'.repeat(32);
  const receipts = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/v1/operations', route => route.fulfill({json:{
    drafts:[{directiveId:'fixture',reportId:'chosen-round',optionId:'chosen',state:'written',detail:'完整文章标题'}],
    jobs:[{draftId:'fixture',stage:'write',state:'running'}],
  }}));
  await page.route('**/v1/topic-rounds', route => route.fulfill({json:{rounds:[{
    reportId:'chosen-round',chosenOptionId:'chosen',projectId:'wechat',factKey:'wechat-topics-2026-12-11',
    state:'answered',evidenceRefs:[],decision:{options:[{id:'chosen',label:'已选栏目'}]},
  }]}}));
  await page.route('**/v1/operations/drafts/fixture/lifecycle', route => route.fulfill({json:{
    draft:{directiveId:'fixture',state:'written',detail:'完整文章标题'},
    job:{stage:'review',state:'complete',revision:0,ticketKey:'WW-00019'},
    channelDraftsConfigured:true,channelDrafts:receipts,
  }}));
  await page.route('**/v1/operations/drafts/fixture/article', route => route.fulfill({json:{
    name:'final.md',text:'# 完整文章标题\n\n这一版正文',layout:null,images:{},
  }}));
  await page.route('**/v1/operations/drafts/fixture/channel-drafts**', async route => {
    if (route.request().method()==='GET') return route.fulfill({json:{title:'小红书短标题',revision:0,digest}});
    const body = route.request().postDataJSON();
    calls.push(body);
    receipts.push({platform:body.platform,revision:0,state:'saved',url:'https://creator.xiaohongshu.com/publish/publish?draftId=123'});
    await route.fulfill({json:{state:'saved'}});
  });
  await page.goto('http://127.0.0.1:'+server.address().port+'/#/topics/chosen-round');
  await page.locator('#token').fill(token);
  await page.getByRole('button',{name:'连接',exact:true}).click();
  const chip=page.locator('#topic-days').getByText('写稿中',{exact:true});
  try { await chip.waitFor({timeout:4000}); } catch (error) {
    assert.deepEqual(errors,[],'rendering a selected topic with a live draft must not throw');
    assert.doesNotMatch(await page.locator('#notice').textContent(), /draftId is not defined/);
    throw error;
  }
  assert.deepEqual(calls,[]);
  await page.locator('.topic-draft').filter({hasText:'完整文章标题'}).click();
  await page.getByRole('button',{name:'存到掘金草稿'}).waitFor();
  await page.getByRole('button',{name:'存到知乎草稿'}).waitFor();
  const xhs=page.getByRole('button',{name:'存到小红书长文草稿'});
  await xhs.click();
  const approve=page.getByRole('dialog',{name:'确认动作'});
  await approve.getByText(/小红书短标题.*不会公开发布/).waitFor();
  assert.deepEqual(calls,[]);
  await approve.getByRole('button',{name:'返回'}).click();
  assert.deepEqual(calls,[]);
  await xhs.click();
  await approve.getByRole('button',{name:'确认执行'}).click();
  const link=page.getByRole('link',{name:'小红书长文 · 第 1 版已存草稿'});
  await link.waitFor();
  assert.deepEqual(calls,[{platform:'xiaohongshu',digest,revision:0}]);
  assert.match(await link.getAttribute('href'),/^https:\/\/creator\.xiaohongshu\.com\//);
  assert.deepEqual(errors,[]);
});

test('draft rewrite is explicitly confirmed and earlier native attempts are folded under the same article', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  const token = 'fixture-draft-rewrite';
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); storage.close(); });
  const page = await browser.newPage({ viewport: { width: 390, height: 736 } });
  const writes = [];
  const errors = [];
  let queued = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/v1/operations/drafts/fresh/lifecycle', route => route.fulfill({ json: {
    draft: { directiveId: 'fresh', state: 'written' },
    source: { title: '原材料案例', urls: ['https://example.test/source'] },
    job: { stage: queued ? 'write' : 'review', state: queued ? 'pending' : 'complete', revision: queued ? 4 : 3, ticketKey: 'WW-00042' },
    sessions: [
      { backend: 'dsh', state: 'available', startedAt: 3, attempts: [4], nativeSessionId: 'new-session' },
      { backend: 'dsh', state: 'available', startedAt: 2, attempts: [3], nativeSessionId: 'old-session', reason: 'context_or_backend_changed' },
    ],
  }}));
  await page.route('**/v1/operations/drafts/fresh/article', route => route.fulfill({ status: 404, json: { error: 'draft_text_not_found' } }));
  await page.route('**/v1/tickets/WW-00042/trash', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {status:'ready',title:'原材料案例',files:3,confirmation:'preview-token'} });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { status:'archived',key:'WW-00042',recoverable:true } });
  });
  await page.route('**/v1/operations/rewrite-draft', route => {
    writes.push(route.request().postDataJSON());
    queued = true;
    return route.fulfill({ json: { ok: true, draftId: 'fresh', revision: 4 } });
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/#/article/fresh');
  await page.locator('#token').fill(token);
  await page.getByRole('button', {name: '连接', exact: true}).click();
  const button = page.getByRole('button', {name: '从原材料重写'});
  await button.waitFor();
  const sessions = page.locator('#article-sessions');
  try { await sessions.getByText('会话 ID new-session').waitFor({timeout: 3000}); } catch (error) { assert.deepEqual(errors.map(String), [], 'page errors'); throw error; }
  assert.equal(await sessions.getByText('会话 ID old-session').isVisible(), false);
  await sessions.getByText('历史尝试（1）').click();
  await sessions.getByText('会话 ID old-session').waitFor({timeout: 3000});
  const confirm = page.getByRole('dialog', {name: '确认动作'});
  await page.getByRole('button', {name: '删除稿单和本地产物', exact: true}).click();
  await confirm.getByText(/3 个本地文件.*不删除任何平台/).waitFor();
  assert.deepEqual(writes, []);
  await confirm.getByRole('button', {name: '返回'}).click();
  assert.deepEqual(writes, []);
  await button.click();
  await confirm.getByText(/不参考现稿或旧审稿报告/).waitFor();
  assert.deepEqual(writes, []);
  await confirm.getByRole('button', {name: '返回'}).click();
  assert.deepEqual(writes, []);
  await button.click();
  await confirm.getByRole('button', {name: '确认执行'}).click();
  await button.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, [{ draftId: 'fresh', expectedRevision: 3 }]);
  assert.deepEqual(errors, []);
});
