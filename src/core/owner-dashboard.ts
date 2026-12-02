import type { ServerResponse } from 'node:http';

const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Perpetua · Owner 工作台</title><link rel="stylesheet" href="/owner.css"><script src="/owner.js" defer></script></head>
<body><header class="mast"><div><strong>Perpetua</strong><span>Owner 工作台</span></div>
<div class="actions" id="session" hidden><button id="refresh" class="secondary">刷新</button><button id="disconnect" class="secondary">断开</button></div></header>
<main>
  <form id="connect" class="panel login" method="post"><h1>连接本机 Employee</h1>
  <label for="token">控制令牌</label><div class="actions"><input id="token" type="password" required autocomplete="off" spellcheck="false"><button>连接</button></div></form>
  <p id="notice" role="status" aria-live="polite"></p>
  <div id="workspace" hidden>
    <section aria-labelledby="overview-title" class="overview"><h1 id="overview-title">经营概览</h1><dl id="totals"></dl></section>
    <div class="layout"><nav class="panel" aria-label="项目"><h2>项目</h2><div id="projects"></div></nav>
    <div class="column"><section class="panel" aria-labelledby="inbox-title"><h2 id="inbox-title">收件箱</h2><div id="inbox"></div></section>
    <section class="panel" aria-labelledby="discovery-title"><div class="heading"><h2 id="discovery-title">本机项目发现</h2>
    <button id="discover" class="secondary">扫描 Codex / Claude Code / DSH</button></div>
    <p class="muted">读取本机会话记录中的目录、会话编号、时间和会话标题（Codex 的标题是首条消息开头），不读取其余对话内容。导入后项目处于草稿状态，确认章程后才会开始工作。</p>
    <form id="workspace-settings" class="settings" method="post" hidden><h3>项目根目录与会话规则</h3>
    <label>项目根目录（每行一个绝对路径，留空则按会话记录发现）<textarea id="roots" rows="3" spellcheck="false"></textarea></label>
    <label>最近会话在多少天内就继续，超过则新开会话 <input id="reuse-days" type="number" min="1" max="365" step="1" required></label>
    <div class="actions"><button class="secondary">保存设置并重新扫描</button><span id="settings-result" class="muted" role="status"></span></div></form>
    <form id="discovered" method="post" hidden><div id="candidates"></div><div class="actions"><button id="import">导入所选项目</button>
    <span id="discovery-result" class="muted" role="status"></span></div></form></section>
    <section class="panel" aria-labelledby="project-title"><h2 id="project-title">项目详情</h2><div id="details"></div></section>
    <form id="wechat-setup" class="panel" method="post" hidden><h2>公众号只读接入</h2><p id="wechat-project" class="muted"></p>
    <p class="muted">令牌保存在本机服务内存中，服务重启或令牌过期后需重新填写。</p>
    <label>公众号账号标识 <input id="wechat-account" required autocomplete="off" spellcheck="false"></label>
    <label>Access Token <input id="wechat-secret" type="password" required autocomplete="off" spellcheck="false"></label>
    <button>保存并授权读取</button><p id="wechat-result" role="status"></p></form></div></div>
  </div>
</main>
<dialog id="approval" aria-labelledby="approval-title"><h2 id="approval-title">确认动作</h2><p id="approval-summary"></p>
  <form method="dialog" class="actions"><button class="secondary" value="cancel">返回</button><button value="apply">确认执行</button></form></dialog>
</body></html>`;

const css = `
:root{font:15px/1.55 system-ui,sans-serif;color:#202925;background:#f4f4ee;color-scheme:light}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0}
.mast{display:flex;justify-content:space-between;align-items:center;gap:1rem;background:#183c32;color:#f4fbf6;padding:1rem max(1.25rem,calc((100vw - 1136px)/2))}
.mast strong{font-size:1.35rem;letter-spacing:-.05em;margin-right:.85rem}.mast span{font-size:.86rem;color:#d4e5db}
main{max-width:1180px;margin:auto;padding:1.5rem 1.25rem 3rem}h1,h2,h3,p,dl{margin:0}h1{font-size:clamp(1.5rem,3vw,2.25rem);line-height:1.2}h2{font-size:1.05rem}h3{font-size:.94rem}
.panel{background:#fff;border:1px solid #dbe1d9;border-radius:14px;padding:1.2rem;min-width:0}.login{max-width:36rem;margin:6vh auto 0}.login label{display:block;margin:1rem 0 .35rem}
.actions{display:flex;align-items:center;flex-wrap:wrap;gap:.55rem}button,input{font:inherit;border:1px solid transparent;border-radius:8px;padding:.48rem .75rem}
input{border-color:#a1b1a7;flex:1;min-width:7rem}button{background:#255946;color:#fff;cursor:pointer}button.secondary,.project{background:#eef3ed;color:#223c32;border-color:#dbe3d9}
button:focus-visible,input:focus-visible{outline:3px solid #458c71;outline-offset:3px}button:disabled{opacity:.6;cursor:wait}
#notice{padding:.25rem 0;margin-bottom:.6rem;min-height:1.9rem;color:#40584d}#notice[data-error]{color:#a12420}
.overview{margin-bottom:1.1rem}.overview dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.75rem;margin-top:1rem}
.overview dl>div{background:#e8efe8;padding:.75rem 1rem;border-radius:11px}.overview dt{font-size:.82rem;color:#426052}.overview dd{margin:0;font-size:1.55rem;font-weight:650;font-variant-numeric:tabular-nums}
.layout{display:grid;grid-template-columns:minmax(10rem,13rem) minmax(0,1fr);gap:1rem;align-items:start}.column{display:grid;gap:1rem;min-width:0}
#projects{display:grid;gap:.42rem;margin-top:.8rem}.project{text-align:left;width:100%;overflow-wrap:anywhere}.project[aria-pressed=true]{background:#255946;color:#fff;border-color:#255946}
.entry{padding:.75rem 0;border-bottom:1px solid #e7ebe5;display:flex;justify-content:space-between;align-items:flex-start;gap:1rem}
.entry:last-child{border-bottom:0}.entry div{min-width:0}.entry p,.muted{font-size:.9rem;color:#506057;overflow-wrap:anywhere;margin-top:.25rem}.entry button{flex:none}
.details-group{margin-top:1rem}.details-group ul{list-style:none;margin:.25rem 0 0;padding:0}.details-group li{padding:.35rem 0;border-bottom:1px solid #eef1ec;overflow-wrap:anywhere}
#wechat-setup label{display:grid;gap:.25rem;margin:.75rem 0}
.heading{display:flex;justify-content:space-between;align-items:center;gap:.75rem;flex-wrap:wrap;margin-bottom:.4rem}
.candidate{display:flex;gap:.7rem;align-items:flex-start;padding:.65rem 0;border-bottom:1px solid #e7ebe5}.candidate input{flex:none;min-width:0;margin-top:.3rem}
.settings{margin:.8rem 0;padding:.8rem;border:1px solid #e1e7df;border-radius:11px;background:#f8faf6}.settings label{display:grid;gap:.25rem;margin:.55rem 0;font-size:.9rem}
.settings textarea{font:inherit;font-size:.86rem;border:1px solid #a1b1a7;border-radius:8px;padding:.45rem .6rem;resize:vertical}
.project-entry{border-bottom:1px solid #e7ebe5}.project-entry .candidate{border-bottom:0}.project-entry details{margin:0 0 .65rem 1.7rem;font-size:.86rem}
.project-entry summary{cursor:pointer;color:#255946}.session{display:flex;justify-content:space-between;gap:.6rem;align-items:center;padding:.3rem 0;border-top:1px dashed #e7ebe5}
.session span{min-width:0;overflow-wrap:anywhere;color:#40584d}.session button{flex:none;font-size:.8rem;padding:.25rem .55rem}.next{color:#1d5a44!important}
.candidate div{min-width:0}.candidate p{font-size:.86rem;color:#506057;overflow-wrap:anywhere;margin-top:.15rem}.candidate[data-registered] h3{color:#506057}
#discovered .actions{margin-top:.8rem}
dialog{border:1px solid #a1b1a7;border-radius:13px;max-width:min(33rem,calc(100% - 2rem));padding:1.3rem;color:inherit}dialog::backdrop{background:#162b2580}dialog p{margin:.75rem 0 1rem;overflow-wrap:anywhere}
@media(max-width:650px){.layout{grid-template-columns:1fr}.overview dl{grid-template-columns:repeat(2,minmax(0,1fr))}#projects{display:flex;flex-wrap:wrap}.project{width:auto}.entry{flex-wrap:wrap}.mast{padding:1rem}}
`;

const js = `
const byId = id => document.getElementById(id);
const element = (tag, value, className) => {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
};
const states = {active:'运行中', draft:'草稿', paused:'已暂停', pending:'待兑现', overdue:'已逾期', fulfilled:'已兑现',
  accepted:'已验收', failed:'验收失败', waived:'已豁免', cancelled:'已取消', blocked:'待核对', unknown:'未知', queued:'已排队', running:'执行中'};
const textState = state => states[state] || state;
const formatted = value => value == null ? '未安排' : new Date(value).toLocaleString('zh-CN');
const notice = (value, error = false) => {
  byId('notice').textContent = value;
  byId('notice').toggleAttribute('data-error', error);
};
let token = '', generation = 0, selected = '', snapshot = null, proposed = null, discovery = null;
const tools = {codex:'Codex', claude:'Claude Code', dsh:'DSH'};
const dayMs = 86400000;
const ago = value => {
  if (value == null) return '时间未知';
  const hours = Math.max(0, (Date.now() - value) / 3600000);
  return hours < 24 ? Math.floor(hours) + ' 小时前' : (hours / 24).toFixed(1).replace(/\\.0$/, '') + ' 天前';
};
function nextWork(project) {
  const next = project.continuation;
  const lost = next.missingPin ? '固定的 ' + tools[next.missingPin.tool] + ' 会话已不在本机记录中，改按时间规则。' : '';
  return lost + nextStep(project, next);
}
function nextStep(project, next) {
  if (next.mode === 'resume') {
    const session = project.sessions.find(item => item.tool === next.tool && item.sessionId === next.sessionId);
    return (next.reason === 'pinned' ? '下次工作：继续固定的 ' : '下次工作：继续最近的 ') + tools[next.tool] + ' 会话「'
      + (session?.title || next.sessionId) + '」（' + ago(next.lastActiveAt) + '）';
  }
  return next.reason === 'stale' ? '下次工作：新开会话（最近会话 ' + ago(next.lastActiveAt) + '，超过 ' + Math.round(discovery.settings.sessionReuseMaxAgeMs / dayMs) + ' 天）'
    : '下次工作：新开会话（还没有会话）';
}
async function pinSession(projectId, pin) {
  const session = generation;
  try {
    await request('/v1/projects/' + encodeURIComponent(projectId) + '/session-pin', { method:'POST', body: JSON.stringify({ pin }) });
    if (session !== generation) return;
    discovery = await request('/v1/project-discovery');
    renderDiscovery();
    notice(pin ? '已固定会话。' : '已取消固定，按时间规则选择会话。');
  } catch (error) { if (session === generation) notice(error.message, true); }
}
function sessionList(project) {
  const details = element('details'), next = project.continuation;
  details.append(element('summary', '会话（' + project.sessions.length + '）' + (next.reason === 'pinned' ? ' · 已固定' : next.missingPin ? ' · 固定的会话已失效' : '')));
  const pin = next.reason === 'pinned' ? next : next.missingPin;
  if (pin) {
    const clear = element('button', '取消固定', 'secondary'); clear.type = 'button';
    clear.onclick = () => pinSession(project.registeredProjectId, null);
    const line = element('div', undefined, 'session'); line.append(element('span', '固定：' + tools[pin.tool] + ' ' + pin.sessionId), clear);
    details.append(line);
  }
  const shown = project.sessions.slice(0, 20);
  if (next.reason === 'pinned' && !shown.some(item => item.tool === next.tool && item.sessionId === next.sessionId)) {
    const pinned = project.sessions.find(item => item.tool === next.tool && item.sessionId === next.sessionId);
    if (pinned) shown.unshift(pinned);
  }
  for (const item of shown) {
    const line = element('div', undefined, 'session');
    line.append(element('span', tools[item.tool] + ' · ' + (item.title || item.sessionId) + ' · ' + ago(item.lastActiveAt)));
    const pinned = next.reason === 'pinned' && next.tool === item.tool && next.sessionId === item.sessionId;
    if (!pinned) {
      const button = element('button', '在此会话继续', 'secondary'); button.type = 'button';
      button.onclick = () => pinSession(project.registeredProjectId, { tool: item.tool, sessionId: item.sessionId });
      line.append(button);
    }
    details.append(line);
  }
  return details;
}
function renderDiscovery() {
  const form = byId('discovered'), settings = byId('workspace-settings');
  form.hidden = !discovery; settings.hidden = !discovery;
  if (!discovery) return;
  if (settings.dataset.version !== String(discovery.settings.version)) {
    settings.dataset.version = String(discovery.settings.version);
    byId('roots').value = discovery.settings.roots.join('\\n');
    byId('reuse-days').value = String(Math.max(1, Math.round(discovery.settings.sessionReuseMaxAgeMs / dayMs)));
  }
  const items = discovery.projects.map(project => {
    const entry = element('div', undefined, 'project-entry');
    const label = element('label', undefined, 'candidate'), box = element('input'), text = element('div');
    box.type = 'checkbox'; box.value = project.workspace; box.dataset.projectId = project.suggestedProjectId; box.disabled = Boolean(project.registeredProjectId);
    box.checked = !project.registeredProjectId && project.sources.some(source => source.sessions > 0);
    const used = project.sources.map(source => tools[source.tool] + ' ' + source.sessions + ' 个会话').join(' · ');
    text.append(element('h3', project.title + (project.registeredProjectId ? ' · 已登记为 ' + project.registeredProjectId : ' → ' + project.suggestedProjectId)),
      element('p', project.workspace), element('p', used + ' · 最近活跃 ' + formatted(project.lastActiveAt)
        + (project.git ? ' · Git' + (project.git.branch ? ' ' + project.git.branch : '') + (project.git.remote ? ' · ' + project.git.remote : '') : ' · 非 Git 目录')),
      element('p', nextWork(project), 'next'));
    if (project.registeredProjectId) label.dataset.registered = '';
    label.append(box, text);
    entry.append(label);
    if (project.registeredProjectId && (project.sessions.length || project.continuation.missingPin)) entry.append(sessionList(project));
    else if (!project.registeredProjectId && project.sessions.length) entry.append(element('p', '导入后可选择固定在某个会话上继续。', 'muted'));
    return entry;
  });
  if (!items.length) items.push(element('p', discovery.settings.roots.length ? '根目录下没有项目。' : '没有在本机会话记录中找到项目目录。', 'muted'));
  if (discovery.missingRoots.length) items.push(element('p', '找不到这些根目录：' + discovery.missingRoots.join('、'), 'muted'));
  if (discovery.sessionsOutsideRoots) items.push(element('p', discovery.sessionsOutsideRoots + ' 个会话不在根目录内，已忽略。', 'muted'));
  const missing = discovery.unavailable.map(item => tools[item.tool] + ({not_installed:' 无本机记录', partially_unreadable:' 部分记录文件无法读取，已跳过'}[item.reason] || ' 记录无法读取'));
  if (missing.length) items.push(element('p', missing.join('；'), 'muted'));
  byId('candidates').replaceChildren(...items);
  byId('import').disabled = !discovery.projects.some(project => !project.registeredProjectId);
}
async function request(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { Authorization: 'Bearer ' + token,
    ...(options.body === undefined ? {} : {'Content-Type': 'application/json'}) } });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const messages = {wechat_reader_busy:'正在读取公众号数据，请稍后重试。',wechat_account_already_configured:'本机服务已配置另一个公众号。切换账号需先重启服务。',
      wechat_account_scope_conflict:'这个公众号已授权给另一个项目。',version_conflict:'项目已更新，请刷新后重试。',discovery_unavailable:'本机服务未启用项目发现。'};
    throw new Error(response.status === 401 ? '控制令牌无效。' : messages[result.error] || '操作未完成，请刷新后查看最新状态。');
  }
  return response.json();
}
function row(title, meta, action) {
  const outer = element('div', undefined, 'entry'), inner = element('div');
  inner.append(element('h3', title), element('p', meta));
  outer.append(inner);
  if (action) outer.append(action);
  return outer;
}
function description(message) {
  const proposal = message.proposal;
  const project = snapshot.status.projects.find(item => item.id === proposal.projectId);
  const actions = {PauseProject:'暂停项目',ResumeProject:'恢复项目',SetBudget:'设置项目预算',UpdatePriority:'调整项目优先级'};
  const change = proposal.type === 'SetBudget' ? '，新预算 ' + proposal.payload.units + ' 单位'
    : proposal.type === 'UpdatePriority' ? '，新优先级 ' + proposal.payload.priority : '';
  return (actions[proposal.type] || proposal.type) + ' · ' + (project?.title || proposal.projectId) + '（' + proposal.projectId + '）'
    + change + ' · 项目版本 ' + proposal.expectedVersion + ' · 有效至 ' + formatted(message.expiresAt);
}
function render() {
  const { status, inbox } = snapshot;
  byId('workspace').hidden = false;
  byId('session').hidden = false;
  byId('connect').hidden = true;
  const entries = inbox.pendingOwnerMessages.length + inbox.pendingSupportReviews.length + inbox.pendingDecisions.length;
  byId('totals').replaceChildren(...[
    ['项目',status.projects.length],['预算敞口',status.portfolioBudget.committedUnits],
    ['未知用量',status.portfolioBudget.unknownUnits],['待处理',entries],
  ].map(([title, value]) => { const card = element('div'); card.append(element('dt',title),element('dd',String(value))); return card; }));
  if (!status.projects.some(project => project.id === selected)) selected = status.projects[0]?.id ?? '';
  byId('projects').replaceChildren(...status.projects.map(project => {
    const button = element('button', project.title, 'project');
    button.setAttribute('aria-pressed', String(project.id === selected));
    button.onclick = () => { selected = project.id; render(); byId('projects').querySelector('[aria-pressed=true]')?.focus(); };
    return button;
  }));
  if (status.projects.length === 0) byId('projects').append(element('p','暂无项目。','muted'));
  const messages = inbox.pendingOwnerMessages.map(message => {
    if (!message.proposal) return row('待澄清消息', message.threadId + ' / ' + message.messageId + ' · '
      + ({select_one_project:'请选一个项目', project_unavailable:'项目不可用', action_unspecified:'动作待明确'}[message.clarificationReason] || '等待 Owner 澄清'));
    const button = element('button','查看并确认');
    button.onclick = () => {
      proposed = message;
      byId('approval-summary').textContent = description(message);
      byId('approval').returnValue = 'cancel';
      byId('approval').showModal();
    };
    return row('待确认动作', description(message), button);
  });
  for (const review of inbox.pendingSupportReviews) messages.push(row('支持审核 · ' + ({refund:'退款',complaint:'投诉',external_commitment:'对外承诺'}[review.topic] || review.topic),
    review.projectId + ' · ' + review.summary));
  for (const publication of inbox.pendingDecisions) messages.push(row('模拟发布待审批', publication.projectId + ' · ' + publication.channelId + ' · ' + publication.publicationId));
  byId('inbox').replaceChildren(...messages);
  if (messages.length === 0) byId('inbox').append(element('p','暂无待处理事项。','muted'));
  const project = status.projects.find(item => item.id === selected);
  const setup = byId('wechat-setup');
  setup.hidden = !project || project.state === 'draft';
  if (setup.dataset.project !== selected) { setup.reset(); byId('wechat-result').textContent = ''; }
  setup.dataset.project = selected;
  byId('wechat-project').textContent = project ? '授权项目 · ' + project.title + ' (' + project.id + ')' : '';
  byId('details').replaceChildren();
  byId('project-title').textContent = project ? project.title + ' · ' + textState(project.state) : '项目详情';
  if (!project) return;
  byId('details').append(element('p','预算：' + project.committedUnits + ' / ' + (project.budgetUnits ?? '未设置') + ' · 下次唤醒：' + formatted(project.wake?.dueAt),'muted'));
  const group = (title, items) => {
    const box = element('div',undefined,'details-group'); box.append(element('h3',title));
    if (items.length === 0) box.append(element('p','暂无记录。','muted'));
    else { const list = element('ul'); list.append(...items.map(item => element('li',item))); box.append(list); }
    byId('details').append(box);
  };
  group('目标',project.goals.map(item => item.title + ' · ' + textState(item.state)));
  group('承诺',project.commitments.map(item => item.deliverable + ' · ' + textState(item.state) + ' · ' + formatted(item.dueAt)));
  group('成果',project.outcomes.map(item => item.goalId + ' · ' + formatted(item.recordedAt)));
  group('需要核对',project.tasks.filter(item => item.dispatchState === 'unknown').map(item => item.goalId + ' · ' + item.dispatchId));
}
async function refresh() {
  const session = generation;
  const [status,inbox] = await Promise.all([request('/v1/status'),request('/v1/inbox')]);
  if (session !== generation) return;
  snapshot = {status,inbox};
  render();
}
byId('connect').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  token = byId('token').value.trim();
  byId('token').value = '';
  generation++;
  try { await refresh(); notice('已连接本机 Employee。'); }
  catch (error) { token = ''; notice(error.message,true); byId('token').focus(); }
  finally { button.disabled = false; }
});
byId('wechat-setup').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, button = form.querySelector('button'), session = generation;
  const project = snapshot.status.projects.find(item => item.id === selected);
  if (!project) return;
  const body = JSON.stringify({ projectId: project.id, expectedVersion: project.version,
    accountId: byId('wechat-account').value.trim(), accessToken: byId('wechat-secret').value.trim() });
  byId('wechat-secret').value = '';
  button.disabled = true;
  try {
    await request('/v1/wechat/setup', { method:'POST', body });
    if (session === generation && selected === project.id) byId('wechat-result').textContent = '已配置本机只读接入。';
    if (session === generation) await refresh();
  } catch (error) {
    if (session === generation && selected === project.id) byId('wechat-result').textContent = error.message;
  } finally { button.disabled = false; }
};
byId('discover').onclick = async () => {
  const button = byId('discover'), session = generation;
  button.disabled = true; byId('discovery-result').textContent = '';
  try {
    const result = await request('/v1/project-discovery');
    if (session !== generation) return;
    discovery = result; renderDiscovery();
    notice('找到 ' + result.projects.length + ' 个项目目录。');
  } catch (error) { if (session === generation) notice(error.message, true); }
  finally { button.disabled = false; }
};
byId('workspace-settings').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button'), session = generation;
  const roots = byId('roots').value.split('\\n').map(line => line.trim()).filter(Boolean);
  const days = Number(byId('reuse-days').value);
  if (roots.some(root => !root.startsWith('/')) || !Number.isInteger(days) || days < 1 || days > 365) {
    byId('settings-result').textContent = '根目录须为绝对路径，天数须为 1–365 的整数。';
    return;
  }
  button.disabled = true; byId('settings-result').textContent = '';
  try {
    await request('/v1/workspace-settings', { method:'POST', body: JSON.stringify({ expectedVersion: discovery.settings.version,
      roots, sessionReuseMaxAgeMs: Math.round(days * dayMs) }) });
    if (session !== generation) return;
    discovery = await request('/v1/project-discovery');
    renderDiscovery();
    byId('settings-result').textContent = '已保存，找到 ' + discovery.projects.length + ' 个项目。';
  } catch (error) { if (session === generation) byId('settings-result').textContent = error.message; }
  finally { button.disabled = false; }
};
byId('discovered').onsubmit = async event => {
  event.preventDefault();
  const workspaces = [...byId('candidates').querySelectorAll('input:checked:not(:disabled)')]
    .map(box => ({ workspace: box.value, projectId: box.dataset.projectId }));
  if (!workspaces.length) { byId('discovery-result').textContent = '请先勾选要导入的项目。'; return; }
  const button = byId('import'), session = generation;
  button.disabled = true;
  try {
    const { results } = await request('/v1/project-discovery/import', { method:'POST', body: JSON.stringify({ workspaces }) });
    if (session !== generation) return;
    const created = results.filter(item => item.verdict === 'allow').length;
    discovery = await request('/v1/project-discovery');
    renderDiscovery(); await refresh();
    byId('discovery-result').textContent = '已导入 ' + created + ' 个项目' + (created < results.length ? '，' + (results.length - created) + ' 个未导入。' : '。');
  } catch (error) { if (session === generation) byId('discovery-result').textContent = error.message; }
  finally { button.disabled = false; }
};
byId('disconnect').onclick = () => {
  discovery = null; renderDiscovery(); byId('discovery-result').textContent = ''; byId('settings-result').textContent = '';
  delete byId('workspace-settings').dataset.version;
  byId('wechat-setup').reset();
  byId('wechat-result').textContent = '';
  generation++; token = ''; snapshot = null; selected = ''; proposed = null;
  if (byId('approval').open) byId('approval').close();
  byId('approval-summary').textContent = '';
  for (const id of ['totals','projects','inbox','details']) byId(id).replaceChildren();
  byId('project-title').textContent = '项目详情'; byId('workspace').hidden = true; byId('session').hidden = true;
  byId('connect').hidden = false; notice('已断开连接。'); byId('token').focus();
};
byId('refresh').onclick = async () => {
  const button = byId('refresh'); button.disabled = true;
  const session = generation;
  try { await refresh(); if (session === generation) notice('已刷新。'); }
  catch (error) { if (session === generation) notice(error.message,true); }
  finally { button.disabled = false; }
};
byId('approval').addEventListener('close', async event => {
  const message = proposed; proposed = null;
  if (event.currentTarget.returnValue !== 'apply' || !message || !token) return;
  const session = generation;
  try {
    const result = await request('/v1/owner-messages/confirm', { method:'POST',
      body:JSON.stringify({messageId:message.messageId,proposalDigest:message.proposalDigest}) });
    if (session !== generation) return;
    await refresh();
    if (session === generation) notice(result.decision.verdict === 'allow' ? '已执行确认的动作。' : '未执行：' + result.decision.reason, result.decision.verdict !== 'allow');
  } catch (error) { if (session === generation) notice(error.message,true); }
});
`;

export function serveOwnerDashboard(path: string, response: ServerResponse): boolean {
  const resource = path === '/' ? ['text/html', page] : path === '/owner.css' ? ['text/css', css]
    : path === '/owner.js' ? ['text/javascript', js] : undefined;
  if (!resource) return false;
  response.writeHead(200, { 'Content-Type': `${resource[0]}; charset=utf-8`, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
  response.end(resource[1]);
  return true;
}
