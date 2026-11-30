import { bridgeRoute, dshBridge } from './bridge.js';
import type { BridgeScope } from './bridge.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { integer } from './model.js';
import type { Store } from './store.js';

const page = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Perpetual</title><link rel="stylesheet" href="/style.css"><script src="/dashboard.js" defer></script></head>
<body><main><header><div><h1>Perpetual</h1><p>项目与任务</p></div><button id="refresh" hidden>刷新</button></header>
<form id="connect"><label for="token">访问令牌</label><div><input id="token" type="password" required autocomplete="off"><button>连接</button></div></form>
<p id="message" role="status" aria-live="polite"></p>
<section id="portfolio" hidden><h2>组合预算</h2><p id="exposure"></p></section>
<section id="attention" hidden><h2>待处理</h2><ul></ul></section>
<section id="projects" hidden><h2>项目</h2><ul></ul></section>
<section id="tasks" hidden><h2>任务</h2><div class="scroll"><table>
<thead><tr><th scope="col">任务</th><th scope="col">项目</th><th scope="col">执行器</th><th scope="col">状态</th></tr></thead><tbody></tbody>
</table></div></section></main></body></html>`;

const style = `*{box-sizing:border-box}body{margin:0;background:#f5f5f1;color:#242a25;font:15px system-ui,sans-serif}main{max-width:960px;margin:auto;padding:54px 24px}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #d7ddd4;margin-bottom:28px}
h1{font-size:44px;letter-spacing:-.06em;margin:0;color:#16382b}h2{font-size:18px;margin:0 0 12px}header p{color:#535d55}
form>div{display:flex;gap:8px;margin-top:8px;max-width:480px}input,button{font:inherit;border-radius:6px;padding:10px 12px}input{min-width:0;flex:1;border:1px solid #88998b}
button{cursor:pointer;border:0;background:#234a38;color:#fff}button:focus-visible,input:focus-visible{outline:3px solid #2b7b63;outline-offset:3px}
section{border:1px solid #d7ddd4;background:white;border-radius:10px;padding:20px;margin:12px 0}
ul{list-style:none;padding:0;margin:0}li{padding:8px 0;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #e0e5df;overflow-wrap:anywhere}
.scroll{overflow:auto}#message{color:#535d55;min-height:1.3em}`;

const script = `const form = document.querySelector('#connect');
const tokenInput = document.querySelector('#token');
const message = document.querySelector('#message');
let token = '';
function element(name, value) {
  const node = document.createElement(name);
  node.textContent = value;
  return node;
}
async function refresh() {
  message.textContent = '正在读取…';
  try {
    const response = await fetch('/api/report', {headers: {Authorization: 'Bearer ' + token}});
    if (!response.ok) throw new Error(response.status === 401 ? '令牌无效' : '读取失败');
    const data = await response.json();
    const projects = document.querySelector('#projects ul');
    projects.replaceChildren(...data.projects.map(p => element('li', p.id + ' · ' + p.committedUnits + ' / ' + p.limitUnits + (p.paused ? ' · 已暂停' : ''))));
    if (!data.projects.length) projects.append(element('li', '暂无项目'));
    const labels = {proposed: '待批准', blocked: '已阻塞', unknown: '待核对', failed: '失败'};
    const attention = document.querySelector('#attention ul');
    attention.replaceChildren(...data.attention.map(item => element('li', item.projectId + ' · ' + labels[item.status] + ' · ' + item.count)));
    document.querySelector('#attention').hidden = !data.attention.length;
    document.querySelector('#exposure').textContent = data.portfolio.committedUnits + ' / ' + (data.portfolio.limitUnits ?? '未设组合上限');
    const tbody = document.querySelector('tbody');
    tbody.replaceChildren(...data.tasks.map(t => {
      const tr = document.createElement('tr');
      tr.append(...[t.id, t.projectId, t.adapter, t.status].map(v => element('td', v)));
      return tr;
    }));
    if (!data.tasks.length) {
      const tr = document.createElement('tr');
      const td = element('td', '暂无任务');
      td.colSpan = 4;
      tr.append(td);
      tbody.append(tr);
    }
    for (const id of ['portfolio','projects','tasks','refresh']) document.querySelector('#' + id).hidden = false;
    message.textContent = '';
    tokenInput.value = '';
    form.hidden = true;
  } catch (error) {
    message.textContent = error.message || '读取失败';
    form.hidden = false;
  }
}
form.addEventListener('submit', event => { event.preventDefault(); token = tokenInput.value; refresh(); });
document.querySelector('#refresh').addEventListener('click', refresh);`;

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
      if (req.url === '/') return respond(res, 200, 'text/html', page);
      if (req.url === '/style.css') return respond(res, 200, 'text/css', style);
      if (req.url === '/dashboard.js') return respond(res, 200, 'text/javascript', script);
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
