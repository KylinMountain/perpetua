import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const playwrightModule = process.env.PERPETUA_PLAYWRIGHT_MODULE;
test('the secretary page shows the stored name without renaming the role or route', { skip: !playwrightModule }, async t => {
  const { chromium } = await import(playwrightModule);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const governance = new Governance(storage);
  const delivery = new EngineeringDelivery(storage.db, governance, 'owner', () => undefined);
  const token = 'fixture-secretary-display-name';
  const server = controlServer(governance, { ownerId: 'owner', token, delivery });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + server.address().port + '/#/secretary';
  const connect = async () => {
    await page.locator('#token').fill(token);
    await page.getByRole('button', { name: '连接', exact: true }).click();
  };
  await page.goto(url);
  await connect();
  await page.getByRole('heading', { name: 'Pika', exact: true }).waitFor();
  assert.equal(await page.locator('.sidebar a[href="#/secretary"]').getAttribute('aria-current'), 'page');
  const secretary = delivery.team.resolveRecipient({ role: 'secretary' }).employee;
  assert.equal(secretary.role, 'secretary');
  assert.equal(delivery.team.save({ id: secretary.id, expectedVersion: secretary.version, role: 'secretary',
    department: 'secretary', name: '阿宁', instructions: secretary.instructions, runtime: secretary.runtime }), secretary.id);
  delivery.team.initializeDefaults();
  await page.reload();
  await connect();
  await page.getByRole('heading', { name: '阿宁', exact: true }).waitFor();
  assert.equal(await page.locator('.sidebar a[href="#/secretary"]').getAttribute('aria-current'), 'page');
  assert.deepEqual(errors, []);
});
