import { bridgeRoute, dshBridge } from './bridge.js';
import type { BridgeScope } from './bridge.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { integer } from './model.js';
import type { Store } from './store.js';

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Perpetua</title><link rel="stylesheet" href="/style.css"><script src="/dashboard.js" defer></script></head>
<body><main><header><div><h1>Perpetua</h1><p data-i18n="subtitle">Projects and tasks</p></div>
<div class="header-actions"><label><span data-i18n="language">Language</span>
<select id="language"><option value="en" lang="en">English</option><option value="zh-CN" lang="zh-CN">简体中文</option></select>
</label><button id="refresh" data-i18n="refresh" hidden>Refresh</button></div></header>
<form id="connect"><label for="token" data-i18n="token">Access token</label><div><input id="token" type="password" required autocomplete="off"><button data-i18n="connect">Connect</button></div></form>
<p id="message" role="status" aria-live="polite"></p>
<section id="portfolio" hidden><h2 data-i18n="budget">Portfolio budget</h2><p id="exposure"></p></section>
<section id="attention" hidden><h2 data-i18n="attention">Needs attention</h2><ul></ul></section>
<section id="projects" hidden><h2 data-i18n="projects">Projects</h2><ul></ul></section>
<section id="tasks" hidden><h2 data-i18n="tasks">Tasks</h2><div class="scroll"><table>
<thead><tr><th scope="col" data-i18n="task">Task</th><th scope="col" data-i18n="project">Project</th>
<th scope="col" data-i18n="adapter">Backend</th><th scope="col" data-i18n="status">Status</th></tr></thead><tbody></tbody>
</table></div></section></main></body></html>`;

const style = `*{box-sizing:border-box}body{margin:0;background:#f5f5f1;color:#242a25;font:15px system-ui,sans-serif}main{max-width:960px;margin:auto;padding:54px 24px}
header{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center;border-bottom:1px solid #d7ddd4;margin-bottom:28px}
.header-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding-bottom:8px}
.header-actions label{display:flex;align-items:center;gap:6px}.header-actions select{font:inherit;padding:6px;border:1px solid #88998b;border-radius:6px;background:white;color:inherit}
h1{font-size:44px;letter-spacing:-.06em;margin:0;color:#16382b}h2{font-size:18px;margin:0 0 12px}header p{color:#535d55}
form>div{display:flex;gap:8px;margin-top:8px;max-width:480px}input,button{font:inherit;border-radius:6px;padding:10px 12px}input{min-width:0;flex:1;border:1px solid #88998b}
button{cursor:pointer;border:0;background:#234a38;color:#fff}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #2b7b63;outline-offset:3px}
section{border:1px solid #d7ddd4;background:white;border-radius:10px;padding:20px;margin:12px 0}
ul{list-style:none;padding:0;margin:0}li{padding:8px 0;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #e0e5df;overflow-wrap:anywhere}
.scroll{overflow:auto}#message{color:#535d55;min-height:1.3em}`;

const translations = {
  en: {
    subtitle: 'Projects and tasks', language: 'Language', refresh: 'Refresh',
    token: 'Access token', connect: 'Connect', budget: 'Portfolio budget',
    attention: 'Needs attention', projects: 'Projects', tasks: 'Tasks',
    task: 'Task', project: 'Project', adapter: 'Backend', status: 'Status',
    loading: 'Loading…', invalidToken: 'Invalid token', loadFailed: 'Could not load the dashboard',
    paused: 'Paused', noProjects: 'No projects', noTasks: 'No tasks', noLimit: 'No portfolio limit',
    states: {
      proposed: 'Needs approval', queued: 'Queued', running: 'Running', completed: 'Completed',
      blocked: 'Blocked', cancelled: 'Cancelled', unknown: 'Needs reconciliation', failed: 'Failed',
    },
  },
  'zh-CN': {
    subtitle: '项目与任务', language: '语言', refresh: '刷新',
    token: '访问令牌', connect: '连接', budget: '组合预算',
    attention: '待处理', projects: '项目', tasks: '任务',
    task: '任务', project: '项目', adapter: '执行器', status: '状态',
    loading: '正在读取…', invalidToken: '令牌无效', loadFailed: '读取仪表盘失败',
    paused: '已暂停', noProjects: '暂无项目', noTasks: '暂无任务', noLimit: '未设组合上限',
    states: {
      proposed: '待批准', queued: '已排队', running: '运行中', completed: '已完成',
      blocked: '已阻塞', cancelled: '已取消', unknown: '待核对', failed: '失败',
    },
  },
};

const script = `const translations = ${JSON.stringify(translations)};
const form = document.querySelector('#connect');
const tokenInput = document.querySelector('#token');
const message = document.querySelector('#message');
const languageSelect = document.querySelector('#language');
const languageKey = 'perpetua.dashboard.language';
let token = '';
let report;
let messageKey;
let labels;

function preferredLanguage() {
  try {
    const stored = localStorage.getItem(languageKey);
    if (stored === 'en' || stored === 'zh-CN') return stored;
  } catch {}
  return /^zh(?:-|$)/i.test(navigator.language) ? 'zh-CN' : 'en';
}

function setLanguage(language) {
  labels = translations[language];
  document.documentElement.lang = language;
  languageSelect.value = language;
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = labels[node.dataset.i18n];
  }
  setMessage(messageKey);
  if (report) renderReport(report);
}

function setMessage(key) {
  messageKey = key;
  message.textContent = key ? labels[key] : '';
}

function element(name, value) {
  const node = document.createElement(name);
  node.textContent = value;
  return node;
}

function renderReport(data) {
  const projects = document.querySelector('#projects ul');
  projects.replaceChildren(...data.projects.map(project => element('li',
    project.id + ' · ' + project.committedUnits + ' / ' + project.limitUnits +
    (project.paused ? ' · ' + labels.paused : ''))));
  if (!data.projects.length) projects.append(element('li', labels.noProjects));
  const attention = document.querySelector('#attention ul');
  attention.replaceChildren(...data.attention.map(item => element('li',
    item.projectId + ' · ' + (labels.states[item.status] ?? item.status) + ' · ' + item.count)));
  document.querySelector('#attention').hidden = !data.attention.length;
  document.querySelector('#exposure').textContent = data.portfolio.committedUnits + ' / ' +
    (data.portfolio.limitUnits ?? labels.noLimit);
  const tbody = document.querySelector('tbody');
  tbody.replaceChildren(...data.tasks.map(task => {
    const row = document.createElement('tr');
    const state = labels.states[task.status] ?? task.status;
    row.append(...[task.id, task.projectId, task.adapter, state].map(value => element('td', value)));
    return row;
  }));
  if (!data.tasks.length) {
    const row = document.createElement('tr');
    const cell = element('td', labels.noTasks);
    cell.colSpan = 4;
    row.append(cell);
    tbody.append(row);
  }
  for (const id of ['portfolio', 'projects', 'tasks', 'refresh']) {
    document.querySelector('#' + id).hidden = false;
  }
}

async function refresh() {
  setMessage('loading');
  try {
    const response = await fetch('/api/report', {headers: {Authorization: 'Bearer ' + token}});
    if (!response.ok) {
      setMessage(response.status === 401 ? 'invalidToken' : 'loadFailed');
      form.hidden = false;
      return;
    }
    report = await response.json();
    renderReport(report);
    setMessage();
    tokenInput.value = '';
    form.hidden = true;
  } catch {
    setMessage('loadFailed');
    form.hidden = false;
  }
}
setLanguage(preferredLanguage());
languageSelect.addEventListener('change', () => {
  const language = languageSelect.value;
  try { localStorage.setItem(languageKey, language); } catch {}
  setLanguage(language);
});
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
