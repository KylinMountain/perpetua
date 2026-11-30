import { bridgeRoute, dshBridge } from './bridge.js';
import type { BridgeScope } from './bridge.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { integer } from './model.js';
import type { Store } from './store.js';

function respond(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    'content-type': type + '; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  });
  res.end(body);
}

export function http(store: Store, token: string, port: number, scope?: BridgeScope) {
  if (token.length < 24) throw new Error('PERPETUAL_API_TOKEN must contain at least 24 characters');
  integer(port, 'port', 0, 65535);
  const hash = (value: string) => createHash('sha256').update(value).digest();
  const expected = hash('Bearer ' + token);
  const bridge = scope && dshBridge(store, scope, token);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === bridgeRoute) {
        if (!bridge) return respond(res, 404, 'application/json', '{"error":"DSH bridge disabled"}');
        const {status, body} = await bridge(req, url);
        return respond(res, status, 'application/json', JSON.stringify(body));
      }
      if (req.method !== 'GET') return respond(res, 405, 'text/plain', 'Method not allowed');
      if (!timingSafeEqual(hash(req.headers.authorization ?? ''), expected)) {
        return respond(res, 401, 'text/plain', 'Unauthorized');
      }
      if (url.pathname === '/api/report') return respond(res, 200, 'application/json', JSON.stringify(store.report()));
      if (url.pathname === '/api/events') {
        const after = integer(Number(url.searchParams.get('after') ?? 0), 'event cursor');
        return respond(res, 200, 'application/json', JSON.stringify(store.events(after)));
      }
      return respond(res, 404, 'text/plain', 'Not found');
    } catch {
      return respond(res, 400, 'text/plain', 'Request could not be served');
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return server.listen({host: '127.0.0.1', port});
}
