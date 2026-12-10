import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { ticketStatus } from '../dist/core/ticket-board.js';

const playwright = process.env.PERPETUA_PLAYWRIGHT_MODULE;

test('a ticket in the secretary conversation can be checked and refreshed without adding a turn', { skip: !playwright }, async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const token = 'pika-v2-web-fixture', ownerId = 'owner', key = 'PP-00001';
  storage.db.prepare(`INSERT INTO tickets
    (owner_id,key,project_id,seq,department,title,record_kind,record_id,created_at)
    VALUES (?,?, 'fixture-project',1,'engineering','发布前检查','engineering','fixture-job',1000)`).run(ownerId, key);
  storage.db.prepare(`INSERT INTO engineering_delivery
    (owner_id,report_id,project_id,project_version,goal,state)
    VALUES (?, 'fixture-job', 'fixture-project',1,?,'awaiting_resource')`)
    .run(ownerId, JSON.stringify({ projectId: 'fixture-project', goal: '发布前检查' }));
  const now = Date.now();
  const messages = [
    { id:'accepted', origin:'owner', text:'帮我跑一次发布前检查。', state:'answered', createdAt:now, answeredAt:now+1,
      reply:`已登记工单 \`${key}\`，还没开始。`, actions:[] },
    { id:'pending', origin:'owner', text:'其他进展呢？', state:'thinking', createdAt:now+2, actions:[] },
  ];
  const secretary = {
    chatState: () => ({ messages, waiting:'上一轮的结果还没确认。', activeMessageIds:[] }),
    session: () => null,
    memory: async () => '',
    notificationDeliveries: () => [],
  };
  const server = controlServer(new Governance(storage), { ownerId, token, secretary,
    workStatus: ticketKey => ticketStatus(storage.db, ownerId, ticketKey, now, {}) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { chromium } = await import(playwright);
  const browser = await chromium.launch({ executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{ width:390, height:844 } });
  page.setDefaultTimeout(8000);
  let reads = 0;
  const writes = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/v1/')) return;
    if (request.method() !== 'GET') writes.push([request.method(), path]);
    if (path === '/v1/tickets/' + key + '/status') reads++;
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/#/secretary';
  await page.goto(url);
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name:'连接', exact:true }).click();
  await page.getByText('秘书队列在等待', { exact:true }).waitFor();
  await page.locator('#secretary-text').fill('我正在写的下一条消息');
  assert.equal(await page.getByRole('link', { name:key }).getAttribute('href'), '#/tickets/' + key);
  await page.getByRole('button', { name:'查工单 ' + key + ' 的进展' }).click();
  const status = page.getByRole('dialog');
  await status.getByRole('heading', { name:key + ' · 发布前检查' }).waitFor();
  await status.getByText('Todo · 等额度', { exact:true }).waitFor();
  storage.db.prepare("UPDATE engineering_delivery SET state='blocked' WHERE report_id='fixture-job'").run();
  await status.getByRole('button', { name:'刷新进展' }).click();
  await status.getByText('Blocked', { exact:true }).waitFor();
  await status.getByRole('button', { name:'关闭' }).click();
  assert.equal(page.url(), url);
  assert.equal(await page.locator('#secretary-text').inputValue(), '我正在写的下一条消息');
  await page.getByText('秘书队列在等待', { exact:true }).waitFor();
  assert.equal(reads, 2);
  assert.deepEqual(writes, [], 'reading status must not retry the secretary or dispatch another job');
});
