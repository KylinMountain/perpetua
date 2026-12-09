import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const playwrightModule = process.env.PERPETUA_PLAYWRIGHT_MODULE;

test('employee editor retains per-member drafts; opening or rebasing never silently discards or overwrites', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const owner = 'owner';
  const token = 'employee-editor-fixture';
  const governance = new Governance(storage);
  const delivery = new EngineeringDelivery(storage.db, governance, owner, () => undefined);
  const alice = delivery.team.save({ name: '甲员工', department: 'engineering', role: 'engineer',
    instructions: '甲原指令', runtime: null });
  const bob = delivery.team.save({ name: '乙员工', department: 'engineering', role: 'engineer',
    instructions: '乙原指令', runtime: null });
  const server = controlServer(governance, { ownerId: owner, token, delivery });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1050, height: 850 } });
  page.setDefaultTimeout(8000);
  const url = 'http://127.0.0.1:' + server.address().port + '/#/settings/team';
  const connect = async () => {
    await page.locator('#token').fill(token);
    await page.locator('#connect button').click();
    await page.locator('#settings-team-list').getByRole('link', { name: '甲员工', exact: true }).waitFor();
  };
  await page.goto(url);
  await connect();

  const row = id => page.locator('#settings-team-list .member-row').filter({ has: page.locator('a[href="#/employees/' + id + '"]') });
  const edit = id => row(id).getByRole('button', { name: '编辑档案' });
  const modal = page.getByRole('dialog', { name: /^编辑 / });
  const name = modal.getByLabel('姓名');
  await edit(alice).focus();
  await page.keyboard.press('Enter');
  await modal.waitFor();
  assert.equal(await name.evaluate(field => field === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await modal.evaluate(dialog => dialog.contains(document.activeElement)), true, 'focus is trapped in the modal');
  assert.ok((await modal.boundingBox()).width <= 442, 'the basic form stays compact');
  assert.equal(await modal.getByLabel('工作指令').isVisible(), false, 'instructions start folded');
  assert.equal(await modal.getByRole('heading', {name: '有来源的成员经验'}).count(), 0);
  assert.equal(await modal.getByRole('button', { name: '停用新收单' }).count(), 0);
  await name.fill('甲未保存');
  // Even a re-entrant Open command for the same row cannot reset the active form.
  await edit(alice).evaluate(button => button.click());
  assert.equal(await name.inputValue(), '甲未保存');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await edit(alice).evaluate(button => button === document.activeElement), true);
  await edit(bob).click();
  assert.equal(await name.inputValue(), '乙员工');
  await name.fill('乙未保存');
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await edit(alice).click();
  assert.equal(await name.inputValue(), '甲未保存');
  assert.equal(delivery.team.employee(alice).name, '甲员工', 'drafts are never implicitly written');

  // Simulate another window saving before this window has refreshed.
  const remote = delivery.team.employee(alice);
  assert.equal(delivery.team.save({ id: alice, expectedVersion: remote.version, department: remote.department,
    role: remote.role, roles: remote.roles, runtime: remote.runtime, name: '甲远端更新', instructions: '远端独立更新' }), alice);
  const conflict = page.waitForResponse(response => response.url().endsWith('/v1/employees') && response.request().method() === 'POST');
  await modal.getByRole('button', { name: '保存成员档案' }).click();
  assert.equal((await conflict).status(), 409);
  await modal.getByText(/档案已有更新，改动仍保留/).waitFor();
  assert.equal(await name.inputValue(), '甲未保存');
  await modal.getByRole('button', { name: '按最新版本继续编辑' }).click();
  assert.equal(await name.inputValue(), '甲未保存');
  await modal.locator('#employee-profile-instructions summary').click();
  assert.equal(await modal.getByLabel('工作指令').inputValue(), '远端独立更新', 'unmodified fields must use the new snapshot');
  await modal.getByRole('button', { name: '保存成员档案' }).click();
  await modal.waitFor({ state: 'hidden' });
  await row(alice).getByRole('link', { name: '甲未保存' }).waitFor();
  assert.equal(await edit(alice).evaluate(button => button === document.activeElement), true);
  assert.deepEqual([delivery.team.employee(alice).name, delivery.team.employee(alice).instructions],
    ['甲未保存', '远端独立更新']);

  await edit(bob).click();
  assert.equal(await name.inputValue(), '乙未保存');
  await modal.getByRole('button', { name: '放弃改动' }).click();
  await edit(bob).click();
  assert.equal(await name.inputValue(), '乙员工');
  await page.keyboard.press('Escape');
  await row(bob).getByRole('button', { name: '成员管理' }).click();
  await page.getByRole('heading', { name: '有来源的成员经验' }).waitFor();
  await page.getByRole('button', { name: '停用新收单' }).waitFor();
  assert.equal(await modal.isVisible(), false);

  await page.reload();
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  await row(alice).getByRole('link', { name: '甲未保存' }).waitFor();
  await edit(alice).click();
  assert.equal(await name.inputValue(), '甲未保存');
});
