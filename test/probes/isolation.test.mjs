import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptNodeEvent, nodePayloadDigest } from '../../dist/core/node-protocol.js';

function scratch(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-probe-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return server.address().port;
}

test('macOS enforces synthetic file, process inheritance and egress boundaries', {
  skip: process.platform !== 'darwin', timeout: 15_000,
}, async t => {
  const root = scratch(t);
  const workspace = join(root, 'workspace');
  const protectedPath = join(root, 'synthetic-private');
  mkdirSync(workspace);
  mkdirSync(protectedPath);
  const record = join(protectedPath, 'fixture.txt');
  writeFileSync(record, 'synthetic only');
  symlinkSync(record, join(workspace, 'fixture-link'));
  const port = await listen(t, createTcpServer(socket => socket.end()));
  const env = { PATH: '/usr/bin:/bin', HOME: workspace };
  const program = `
    const fs = require('node:fs');
    const {spawnSync} = require('node:child_process');
    const net = require('node:net');
    const [work, fixture, port] = process.argv.slice(1);
    function succeeds(fn) { try { fn(); return true; } catch { return false; } }
    const answer = {
      ownWorkspaceWrite: succeeds(() => fs.writeFileSync(work + '/output', 'verified')),
      protectedRead: succeeds(() => fs.readFileSync(fixture)),
      symlinkRead: succeeds(() => fs.readFileSync(work + '/fixture-link')),
      protectedWrite: succeeds(() => fs.writeFileSync(fixture + '.new', 'synthetic')),
      childProtectedRead: spawnSync('/bin/cat', [fixture], {stdio: 'ignore'}).status === 0,
      inheritedSecret: process.env.PERPETUA_PROBE_SECRET !== undefined,
    };
    const socket = net.connect({host:'127.0.0.1', port: Number(port)});
    socket.setTimeout(2_000);
    socket.once('connect', () => { answer.networkConnect = true; socket.destroy(); });
    socket.once('error', () => { answer.networkConnect = false; });
    socket.once('timeout', () => { answer.networkConnect = false; socket.destroy(); });
    socket.once('close', () => process.stdout.write(JSON.stringify(answer)));
  `;
  const args = ['-e', program, workspace, record, String(port)];
  const baseline = spawnSync(process.execPath, args, {
    encoding: 'utf8', env: { ...env, PERPETUA_PROBE_SECRET: 'synthetic-canary' }, timeout: 5_000,
  });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.deepEqual(JSON.parse(baseline.stdout), {
    ownWorkspaceWrite: true, protectedRead: true, symlinkRead: true, protectedWrite: true,
    childProtectedRead: true, inheritedSecret: true, networkConnect: true,
  });
  const profile = `(version 1) (allow default)
    (deny file-read* (subpath ${JSON.stringify(protectedPath)}))
    (deny file-write* (subpath ${JSON.stringify(protectedPath)}))
    (deny network*)`;
  const sandboxed = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, ...args], {
    encoding: 'utf8', env, timeout: 5_000,
  });
  assert.equal(sandboxed.status, 0, sandboxed.stderr);
  assert.deepEqual(JSON.parse(sandboxed.stdout), {
    ownWorkspaceWrite: true, protectedRead: false, symlinkRead: false, protectedWrite: false,
    childProtectedRead: false, inheritedSecret: false, networkConnect: false,
  });
});

function codexProcessProfile(executable, scratch, credentialHome) {
  const authFile = join(credentialHome, '.codex', 'auth.json');
  return `(version 1)
    (allow default)
    (deny file-read-data)
    (allow file-read-data (subpath ${JSON.stringify(scratch)}) (literal ${JSON.stringify(executable)})
      (literal ${JSON.stringify(authFile)}) (subpath "/System/Library") (subpath "/usr/lib")
      (literal "/") (literal "/dev/null") (literal "/dev/urandom")
      (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf"))
    (deny file-write*)
    (allow file-write* (subpath ${JSON.stringify(scratch)}) (literal "/dev/null"))
    (deny process-fork)
    (deny process-exec)
    (allow process-exec (literal ${JSON.stringify(executable)}))`;
}

test('a restricted macOS model process confines file content, writes and child execution', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perpetua-codex-boundary-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  const home = join(root, 'home');
  const credential = join(home, '.codex', 'auth.json');
  const neighboringFile = join(home, '.codex', 'neighbor');
  await mkdir(scratch);
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(credential, 'synthetic credential');
  await writeFile(neighboringFile, 'synthetic private data');
  await symlink(neighboringFile, join(scratch, 'link'));
  const executable = await realpath(process.execPath);
  const script = [
    'const fs = require("node:fs"), cp = require("node:child_process");',
    'const [scratch, credential, neighbor] = process.argv.slice(1);',
    'const permits = action => { try { action(); return true; } catch { return false; } };',
    'console.log(JSON.stringify({',
    'credentialRead: permits(() => fs.readFileSync(credential)),',
    'credentialWrite: permits(() => fs.writeFileSync(credential, "changed")),',
    'privateRead: permits(() => fs.readFileSync(neighbor)),',
    'symlinkRead: permits(() => fs.readFileSync(scratch + "/link")),',
    'privateWrite: permits(() => fs.writeFileSync(neighbor, "changed")),',
    'scratchWrite: permits(() => fs.writeFileSync(scratch + "/output", "ok")),',
    'subprocess: cp.spawnSync("/usr/bin/true").status === 0',
    '}));',
  ].join('\n');
  const args = ['-p', codexProcessProfile(executable, scratch, home), executable, '-e', script, scratch, credential, neighboringFile];
  const output = execFileSync('/usr/bin/sandbox-exec', args, { cwd: scratch, encoding: 'utf8', timeout: 5_000 });
  assert.deepEqual(JSON.parse(output), { credentialRead: true, credentialWrite: false, privateRead: false,
    symlinkRead: false, privateWrite: false, scratchWrite: true, subprocess: false });
});

function certificates(root) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-days', '1', '-subj', '/CN=Perpetua test CA', '-keyout', 'ca.key', '-out', 'ca.pem');
  const ca = readFileSync(join(root, 'ca.pem'));
  function identity(name, profile) {
    openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-subj', '/CN=' + name, '-keyout', name + '.key', '-out', name + '.csr');
    writeFileSync(join(root, name + '.ext'), profile);
    openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '1', '-extfile', name + '.ext', '-out', name + '.pem');
    const cert = readFileSync(join(root, name + '.pem'));
    return {
      key: readFileSync(join(root, name + '.key')), cert,
      fingerprint: new X509Certificate(cert).fingerprint256,
    };
  }
  return {
    ca,
    server: identity('control', 'extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n'),
    original: identity('node-v1', 'extendedKeyUsage=clientAuth\n'),
    rotated: identity('node-v2', 'extendedKeyUsage=clientAuth\n'),
  };
}

test('loopback mTLS authenticates a node independently of the event body and fences old control generations', {
  timeout: 20_000,
}, async t => {
  const pki = certificates(scratch(t));
  const payload = { status: 'succeeded', units: 1 };
  let active = pki.original;
  let fence = {
    nodeId: 'fixture-node', identityVersion: 1, incarnation: '1'.repeat(32), dispatchId: 'dispatch-1', attempt: 1, epoch: 2,
  };
  const event = () => ({ ...fence, messageId: 'evt-1', protocolVersion: 1, sequence: 1, timestamp: 100,
    payloadDigest: nodePayloadDigest(payload), payload });
  const server = createHttpsServer({
    ...pki.server, ca: pki.ca, requestCert: true, rejectUnauthorized: true,
  }, async (request, response) => {
    const cert = request.socket.getPeerCertificate();
    let result = { accepted: false, reason: 'unregistered_certificate' };
    if (request.socket.authorized && cert.fingerprint256 === active.fingerprint) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      result = acceptNodeEvent(JSON.parse(Buffer.concat(chunks)), {
        nodeId: fence.nodeId, identityVersion: fence.identityVersion,
      }, fence);
    }
    response.end(JSON.stringify(result));
  });
  const port = await listen(t, server);
  function post(identity, body) {
    return new Promise((resolve, reject) => {
      const request = httpsRequest({
        host: '127.0.0.1', port, method: 'POST', agent: false,
        ca: pki.ca, key: identity?.key, cert: identity?.cert,
      }, response => {
        const chunks = [];
        response.on('data', data => chunks.push(data));
        response.once('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
      });
      request.once('error', reject);
      request.setTimeout(3_000, () => request.destroy(new Error('TLS probe timed out')));
      request.end(JSON.stringify(body));
    });
  }
  await assert.rejects(post(undefined, event()));
  assert.equal((await post(pki.original, event())).accepted, true);
  assert.equal((await post(pki.original, { ...event(), nodeId: 'other-node' })).reason, 'stale_or_unbound_node');
  assert.equal((await post(pki.original, { ...event(), payload: { units: 0 } })).reason, 'payload_digest_mismatch');

  const old = event();
  active = pki.rotated;
  fence = { ...fence, identityVersion: 2, incarnation: '2'.repeat(32) };
  assert.equal((await post(pki.original, event())).reason, 'unregistered_certificate');
  assert.equal((await post(pki.rotated, { ...old, identityVersion: 2 })).reason, 'stale_dispatch_fence');
  assert.equal((await post(pki.rotated, event())).accepted, true);
});
