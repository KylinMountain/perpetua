import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const playwright = process.env.PERPETUA_PLAYWRIGHT_MODULE;

test('the secretary shows a single blocked queue explanation without calling it active work', { skip: !playwright }, async t => {
  const storage = await Storage.open(':memory:');
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token: 'fixture-reliability' });
  const { chromium } = await import(playwright);
  server.listen(0, '127.0.0.1');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); storage.close(); });
  await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const now = Date.now();
  const pending = [
    { id: 'fixture-old', state: 'thinking', origin: 'owner', text: '帮我确认公众号的这一稿。', createdAt: now, actions: [] },
    { id: 'fixture-next', state: 'thinking', origin: 'owner', text: '另一个项目今天推进到哪了？', createdAt: now + 1, actions: [] },
  ];
  const output = process.env.PERPETUA_SCREENSHOT_DIR;
  if (output) await mkdir(output, { recursive: true });
  for (const width of [1440, 390]) {
    let mode = 'working', offline = false, posts = 0;
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.route('**/v1/status', route => offline ? route.abort() : route.fulfill({
      json: { projects: [], runtime: { state: mode === 'answered' ? 'ready' : 'degraded', degraded: [] } },
    }));
    await page.route('**/v1/secretary/messages', route => {
      if (route.request().method() !== 'GET') posts++;
      if (offline) return route.abort();
      return route.fulfill({ json: { waiting: mode === 'blocked' ? '还没确认上一轮的结果，不会重发。' : null,
        activeMessageIds: mode === 'working' ? ['fixture-old'] : [],
        messages: mode !== 'answered' ? pending : pending.map(msg => ({ ...msg, state: 'answered', answeredAt: now + 3, reply: '回复已恢复。' })) } });
    });
    await page.goto('http://127.0.0.1:' + server.address().port + '/#/secretary');
    await page.locator('#token').fill('fixture-reliability');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByText('秘书正在想…', { exact: true }).waitFor();
    assert.equal(await page.locator('#secretary-feed .typing').count(), 1);
    assert.equal(await page.getByText('已收到 · 暂在排队').count(), 1);
    mode = 'blocked';
    await page.getByText('部分后台任务受阻').waitFor();
    await page.getByText('秘书队列在等待').waitFor();
    assert.equal(await page.getByText('还没确认上一轮的结果，不会重发。', { exact: true }).count(), 1);
    assert.equal(await page.locator('#secretary-feed .typing').count(), 0);
    assert.equal(await page.getByText('已收到 · 暂在排队').count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.ok((await page.locator('.owner-message').first().boundingBox()).height < 80, 'a short chat message must not grow to fill the column');
    if (output) await page.screenshot({ path: join(output, 'secretary-blocked-' + width + '.png'), fullPage: true });

    offline = true;
    await page.getByRole('button', { name: '刷新状态' }).click();
    await page.getByText('运行状态未更新', { exact: true }).waitFor();
    await page.getByText('暂时读不到秘书状态', { exact: true }).waitFor();
    offline = false; mode = 'answered';
    await page.getByRole('button', { name: '刷新状态' }).click();
    await page.getByText('后台在线', { exact: true }).waitFor();
    await page.locator('#secretary-recovery').waitFor({ state: 'hidden' });
    assert.equal(posts, 0, 'checking status must never submit or retry a message');
    await page.close();
  }
});
