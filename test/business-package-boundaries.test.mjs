import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { jsonObject } from '../dist/core/model-json.js';
import { Operations } from '../dist/business/editorial/index.js';
import { IdeaExploration } from '../dist/business/lab/index.js';
import { EngineeringDelivery } from '../dist/business/engineering/index.js';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const business = join(src, 'business');
const roots = ['editorial', 'engineering', 'lab'];
const ownerOf = path => roots.find(name => path.startsWith(join(business, name) + sep));
const sharedProtocolFiles = new Set(['execution-protocol.ts', 'pika-message-store.ts', 'agent-session-runner.ts',
  'resource-budget.ts', 'workspace-registry.ts', 'notification-delivery.ts']);

async function files(dir) {
  const listed = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(listed.map(item => item.isDirectory() ? files(join(dir, item.name)) :
    item.isFile() && item.name.endsWith('.ts') ? [join(dir, item.name)] : []))).flat();
}

test('business packages have private manifests and public entrypoints in the single app build', async () => {
  assert.deepEqual((await readdir(business)).sort(), roots);
  for (const name of roots) {
    const manifest = JSON.parse(await readFile(join(business, name, 'package.json'), 'utf8'));
    assert.equal(manifest.name, '@perpetua/' + name);
    assert.equal(manifest.private, true);
    assert.deepEqual(manifest.exports, { '.': './index.ts' });
  }
  for (const exported of [Operations, IdeaExploration, EngineeringDelivery]) assert.equal(typeof exported, 'function');
  assert.deepEqual(jsonObject('prefix {"evidence":true} suffix'), { evidence: true });
});

test('business packages do not import each other; app code can only import their public entrypoints', async () => {
  const invalid = [];
  for (const file of await files(src)) {
    const imported = ts.preProcessFile(await readFile(file, 'utf8'), true, true).importedFiles;
    for (const { fileName } of imported) {
      // Production uses relative imports so the compiled bundle does not need to install its source workspaces.
      if (!fileName.startsWith('.')) {
        if (fileName.startsWith('@perpetua/')) invalid.push([file, fileName]);
        continue;
      }
      const target = resolve(dirname(file), fileName);
      const destination = ownerOf(target);
      if (!destination || ownerOf(file) === destination) continue;
      if (ownerOf(file) || sharedProtocolFiles.has(file.slice(file.lastIndexOf(sep) + 1)) ||
          target !== join(business, destination, 'index.js')) invalid.push([file, fileName]);
    }
  }
  assert.deepEqual(invalid, []);
});
