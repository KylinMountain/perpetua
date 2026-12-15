import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Governance } from '../dist/core/governance.js';
import { issueView } from '../dist/core/issue-status.js';
import { Storage } from '../dist/core/storage.js';
import { ticketStatus } from '../dist/core/ticket-board.js';

const key = n => 'PP-' + String(n).padStart(5, '0');
const closed = card => ['done', 'cancelled'].includes(card.status);
const token = 'ticket-history-fixture';

async function fixture(t) {
  const storage = await Storage.open(':memory:');
  const governance = new Governance(storage);
  const delivery = new EngineeringDelivery(storage.db, governance, 'owner', () => undefined);
  const ticket = storage.db.prepare(`INSERT INTO tickets
    (owner_id,key,project_id,seq,department,title,record_kind,record_id,created_at) VALUES (?,?,?,?,?,?,?,?,1000)`);
  const engineering = storage.db.prepare(`INSERT INTO engineering_delivery
    (owner_id,report_id,project_id,project_version,goal,state,finished_at) VALUES (?,?,?,1,?,?,?)`);
  const drafts = [];
  for (let n = 1; n <= 102; n++) {
    const project = n <= 60 ? 'older-only-project' : 'current-project';
    const draft = n % 5 === 0;
    const recordId = 'record-' + n;
    const status = n > 100 ? (n === 101 ? 'queued' : 'blocked') : n % 2 === 0 ? 'cancelled' : 'done';
    ticket.run('owner', key(n), project, n, draft ? 'operations' : 'engineering', (draft ? '稿件 Needle ' : '研发 ') + n,
      draft ? 'draft' : 'engineering', recordId);
    if (draft) drafts.push({ directiveId: recordId, ...issueView(status) });
    else engineering.run('owner', recordId, project, JSON.stringify({ projectId: project, goal: '验收用例' }), status, n > 100 ? null : 1000);
  }
  ticket.run('other', key(105), 'private-other', 105, 'engineering', 'Other owner secret', 'engineering', 'foreign');
  engineering.run('other', 'foreign', 'private-other', JSON.stringify({ projectId: 'private-other', goal: '其他所有者工单' }), 'done', 1000);
  const operations = { drafts: () => drafts, overview: () => ({ drafts }), timeZone: () => 'UTC', signals: () => [] };
  const server = controlServer(governance, { ownerId:'owner', token, delivery, operations,
    workStatus: ticketKey => ticketStatus(storage.db, 'owner', ticketKey, Date.now(), {
      draft: recordId => drafts.find(draft => draft.directiveId === recordId),
    }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); storage.close(); });
  return { base: 'http://127.0.0.1:' + server.address().port, delivery, drafts };
}

test('ticket history filters all retained closed work before bounded tie-safe cursor paging', async t => {
  const { base, delivery, drafts } = await fixture(t);
  const read = (path, auth = true) => fetch(base + path, auth ? { headers: { Authorization: 'Bearer ' + token } } : {});
  const path = '/v1/tickets/history';
  assert.equal((await read(path, false)).status, 401);
  assert.equal((await read(path + '?after=%25')).status, 400);
  assert.equal((await read(path + '?after=bnVsbA')).status, 400);
  assert.equal((await read(path + '?status=in_progress')).status, 400);
  const board = await (await read('/v1/tickets')).json();
  assert.deepEqual(board.cards.filter(card => !closed(card)).map(card => [card.key, card.status]), [[key(102),'blocked'],[key(101),'todo']]);
  assert.deepEqual(board.cards.filter(closed).map(card => card.key), Array.from({ length: 10 }, (_, i) => key(100-i)));
  assert.equal(delivery.board({ drafts }, true).length, 102, 'pruning keeps its untruncated view');
  let after = null;
  const all = [];
  for (let i = 0; i < 5; i++) {
    const page = await (await read(path + (after ? '?after=' + after : ''))).json();
    assert.equal(page.cards.length, 20);
    assert.deepEqual(page.projects.map(item => item.id), ['current-project','older-only-project']);
    all.push(...page.cards.map(card => card.key));
    after = page.nextCursor;
    if (i < 4) assert.ok(after);
  }
  assert.deepEqual(all, Array.from({length:100}, (_, i) => key(100-i)), 'all share one timestamp: keys break page ties');
  assert.equal(after, null);
  const older = await (await read(path + '?projectId=older-only-project')).json();
  assert.equal(older.cards[0].key, key(60));
  assert.ok(older.cards.every(card => card.projectId === 'older-only-project'));
  const filtered = await (await read(path + '?projectId=older-only-project&department=operations&status=cancelled&q=NEEDLE')).json();
  assert.deepEqual(filtered.cards.map(card => card.key), [60,50,40,30,20,10].map(key));
  assert.equal(filtered.nextCursor, null);
  const byKey = await (await read(path + '?status=done&q=pp-00001')).json();
  assert.deepEqual(byKey.cards.map(card => card.key), [key(1)]);
  assert.equal((await (await read(path + '?projectId=private-other')).json()).cards.length, 0);
});

test('exact status reads queued work and older draft tickets without widening owner scope', async t => {
  const { base } = await fixture(t);
  const path = n => base + '/v1/tickets/' + key(n) + '/status';
  const get = n => fetch(path(n), { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await fetch(path(101))).status, 401);
  assert.equal((await get(105)).status, 404);
  assert.equal((await get(999)).status, 404);
  const queued = await (await get(101)).json();
  assert.equal(queued.status, 'todo');
  assert.equal(queued.key, key(101));
  const oldDraft = await (await get(10)).json();
  assert.equal(oldDraft.title, '稿件 Needle 10');
  assert.equal(oldDraft.recordKind, 'draft');
  assert.equal(oldDraft.status, 'cancelled');
});

const playwrightModule = process.env.PERPETUA_PLAYWRIGHT_MODULE;
test('the workbench shows ten closed cards and opens searchable, paginated history', { skip: !playwrightModule }, async t => {
  const { base } = await fixture(t);
  const { chromium } = await import(playwrightModule);
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => { if (response.status() >= 500) pageErrors.push(response.url()); });
  page.setDefaultTimeout(8000);
  await page.goto(base + '/#/tickets');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const recent = page.locator('#ticket-board .board-column.done .board-card');
  await recent.last().waitFor();
  assert.equal(await recent.count(), 10);
  const done = page.locator('#ticket-board .board-column.done');
  assert.match(await done.locator('h2').innerText(), /近期预览.*10/);
  await page.locator('#board-departments').getByRole('button', { name: '实验室', exact: true }).click();
  assert.match(await done.locator('h2').innerText(), /近期预览.*0/);
  assert.match(await done.locator('.board-empty').innerText(), /近期预览.*查看历史/);
  await page.locator('#board-departments').getByRole('button', { name: '全部', exact: true }).click();
  await page.getByRole('link', { name: '查看历史 →' }).click();
  const cards = page.locator('#history-cards .board-card');
  await page.getByText('第 1 页 · 20 条', { exact: true }).waitFor();
  assert.equal(await cards.count(), 20);
  assert.ok((await cards.first().innerText()).includes(key(100)));
  await cards.first().focus();
  assert.equal(await cards.first().evaluate(async card => {
    const refreshed = new Promise(resolve => {
      const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(document.getElementById('history-summary'), { childList:true });
    });
    window.dispatchEvent(new Event('focus'));
    await refreshed;
    return card.isConnected && document.activeElement === card;
  }), true, 'background refresh retains the focused card and its original DOM node');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByText('第 2 页 · 20 条', { exact: true }).waitFor();
  assert.ok((await cards.first().innerText()).includes(key(80)));
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await page.getByText('第 1 页 · 20 条', { exact: true }).waitFor();
  assert.ok((await cards.first().innerText()).includes(key(100)));
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByText('第 2 页 · 20 条', { exact: true }).waitFor();
  const history = page.locator('#history');
  await history.getByLabel('项目', { exact: true }).selectOption('older-only-project');
  await history.getByLabel('部门', { exact: true }).selectOption('operations');
  await history.getByLabel('状态', { exact: true }).selectOption('cancelled');
  await history.getByLabel('搜索', { exact: true }).fill('needle');
  await history.getByRole('button', { name: '筛选', exact: true }).click();
  await page.getByText('第 1 页 · 6 条', { exact: true }).waitFor();
  assert.equal(await cards.count(), 6);
  assert.equal(await page.getByRole('button', { name: '下一页', exact: true }).isEnabled(), false);
  assert.ok((await cards.first().innerText()).includes('已取消'));
  assert.equal(await cards.first().getAttribute('href'), '#/article/record-60');
  assert.deepEqual(pageErrors, []);
});

test('the board prioritizes attention, scopes search and carries it into full history without writes', { skip: !playwrightModule }, async t => {
  const { base, drafts } = await fixture(t);
  Object.assign(drafts.at(-1), issueView('in_review', '重写好了，等你看稿'));
  const { chromium } = await import(playwrightModule);
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const writes = [], errors = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/#/secretary');
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('.sidebar a[href="#/tickets"]').click();
  const board = page.locator('#ticket-board');
  const review = page.getByRole('button', { name: '待确认 1', exact: true });
  const blocked = page.getByRole('button', { name: '受阻 1', exact: true });
  await review.waitFor();
  assert.equal(await page.locator('#board-count').innerText(), '2');
  assert.equal(await board.locator('.board-card').first().getAttribute('href'), '#/article/record-100');
  assert.equal(await board.getByRole('button').count(), 0, 'an unfinished draft cannot be marked published');
  for (const width of [1440, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await board.evaluate(el => el.scrollWidth === el.clientWidth
      && document.documentElement.scrollWidth === document.documentElement.clientWidth), 'no horizontal scrolling at ' + width);
    for (const chip of [review, blocked]) {
      const box = await chip.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 844);
    }
  }
  const filterY = (await blocked.boundingBox()).y;
  await blocked.click();
  assert.equal((await blocked.boundingBox()).y, filterY, 'short results must not stretch the mobile navigation');
  assert.equal(await board.locator('.board-card').count(), 1);
  assert.equal(await board.locator('.board-card').getAttribute('href'), '#/tickets/' + key(102));
  const query = page.getByLabel('搜索看板');
  await query.fill('needle');
  await page.getByRole('button', { name: '清除筛选' }).click();
  assert.equal(await query.inputValue(), '');
  assert.equal(await board.locator('.board-card').count(), 13);
  await query.fill(key(100).toLowerCase());
  assert.equal(await board.locator('.board-card').count(), 1);
  await page.locator('#board-departments').getByRole('button', { name: '内容创作部' }).click();
  await page.locator('#board-project').selectOption('current-project');
  await query.fill('needle 65');
  await page.getByText('看板里没有匹配的工单。').waitFor();
  await page.getByRole('link', { name: '查看历史 →' }).click();
  await page.getByText('第 1 页 · 1 条', { exact: true }).waitFor();
  assert.equal(await page.locator('#history-project').inputValue(), 'current-project');
  assert.equal(await page.locator('#history-department').inputValue(), 'operations');
  assert.equal(await page.locator('#history-query').inputValue(), 'needle 65');
  assert.equal(await page.locator('#history-cards .board-card').getAttribute('href'), '#/article/record-65');
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test('failed board reads never imply empty work or keep publication actions; reconnect drops old records', { skip: !playwrightModule }, async t => {
  const { base, drafts } = await fixture(t);
  Object.assign(drafts.at(-1), issueView('in_review', '在草稿箱，等你群发'), { canConfirmPublication: true });
  const { chromium } = await import(playwrightModule);
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  const writes = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  let fail = true;
  await page.route('**/v1/tickets', route => fail
    ? route.fulfill({ status: 503, json: { error: 'fixture_unavailable' } }) : route.continue());
  const connect = async () => {
    await page.locator('#token').fill(token);
    await page.getByRole('button', { name: '连接', exact: true }).click();
  };
  await page.goto(base + '/#/tickets');
  await connect();
  const warning = page.locator('#board-warning'), refresh = page.getByRole('button', { name: '刷新工单' });
  const confirm = page.getByRole('button', { name: '确认 ' + key(100) + ' 已发表' });
  const card = page.locator('#ticket-board .board-column.in_review .board-card');
  await warning.waitFor();
  assert.match(await warning.innerText(), /未能读取/);
  assert.equal(await page.locator('#board-empty').isVisible(), false);
  fail = false;
  await refresh.click();
  await confirm.waitFor();
  assert.match(await card.innerText(), /在草稿箱/);
  await page.getByLabel('搜索看板').fill(key(100));
  const original = await card.elementHandle();
  await Promise.all([page.waitForResponse('**/v1/tickets'), refresh.click()]);
  await page.locator('#board-refresh:enabled').waitFor();
  assert.ok(await original.evaluate(el => el.isConnected), 'a poll must not replace unchanged links');
  await confirm.click();
  assert.match(await page.locator('#approval-summary').innerText(), /不会发布文章/);
  fail = true;
  await page.locator('#approval button[value="apply"]').click();
  await warning.waitFor();
  assert.match(await warning.innerText(), /刷新失败.*记录/);
  assert.equal(await card.isVisible(), true);
  assert.equal(await confirm.count(), 0);
  assert.equal(await page.locator('#board-count').isVisible(), false);
  await page.locator('.sidebar a[href="#/settings"]').click();
  await page.getByRole('link', { name: '本机连接' }).click();
  await page.getByRole('button', { name: '断开', exact: true }).click();
  await connect();
  await page.locator('.sidebar a[href="#/tickets"]').click();
  await warning.waitFor();
  assert.match(await warning.innerText(), /未能读取/);
  assert.equal(await page.getByLabel('搜索看板').inputValue(), '');
  assert.equal(await page.locator('#ticket-board .board-card').count(), 0);
  assert.deepEqual(writes, []);
});
