import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

export function serveOwnerDashboard(path: string, response: ServerResponse): boolean {
  const resource = path === '/' ? ['text/html', 'index.html'] : path === '/owner.css' ? ['text/css', 'app.css']
    : path === '/roundtable.css' ? ['text/css','roundtable.css']
    : path === '/roundtable.js' ? ['text/javascript','roundtable.js']
    : path === '/owner.js' ? ['text/javascript', 'app.js'] : undefined;
  if (!resource) return false;
  const content = readFileSync(new URL('../../web/owner/' + resource[1], import.meta.url));
  response.writeHead(200, { 'Content-Type': `${resource[0]}; charset=utf-8`, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
  response.end(content);
  return true;
}
