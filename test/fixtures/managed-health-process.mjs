import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const directory = process.argv[2];
const loaded = new Map();
const server = createServer((request, response) => {
  const key = /^\/v1\/managed-health\/([a-f0-9]{64})$/.exec(request.url)?.[1];
  const current = key && loaded.get(key);
  response.statusCode = current?.healthy ? 200 : 503;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(current ?? { healthy: false }));
});
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
process.on('message', async ({ key, healthy, restoreDirectory }) => {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid test service key');
  const { content, deploymentId, releaseId, operationId } = JSON.parse(await readFile(join(restoreDirectory ?? directory, key), 'utf8'));
  const releaseDigest = createHash('sha256').update(content).digest('hex');
  loaded.set(key, { healthy, serviceKey: key, deploymentId, releaseId, operationId, releaseDigest });
  process.send({ loaded: deploymentId });
});
