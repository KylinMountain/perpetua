const byId = id => document.getElementById(id);
const names = { secretary: '秘书', employees: '员工', dev: '研发部', ops: '运营部', lab: '实验室', settings: '设置' };
const settingsTabs = ['sources', 'attention', 'departments', 'agents', 'skills', 'hosts', 'channels', 'connection'];
const channels = {
  wechat: { title: '公众号', available: true }, bilibili: { title: 'B 站' },
  minigame: { title: '微信小游戏' }, douyin: { title: '抖音' },
};
const departments = { engineering: '研发部', operations: '运营部', lab: '实验室' };
const directives = { choose: '选择方案', continue: '继续推进', pause: '暂停', stop: '不再推进', handover: '转交部门' };
const reportKinds = { accepted: '员工已接单', review: '待你评审', decision: '需要你决定', stalled: '推进停滞', risk: '风险', blocked: '遇到阻塞', result: '进展' };
const agents = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' };
const actions = { PauseProject: '暂停项目', ResumeProject: '恢复项目', SetBudget: '设置项目预算', UpdatePriority: '调整项目优先级' };
const reasons = {
  delivery_resume_conflict: '工单或项目已变化，请刷新并核对当前状态。',
  select_one_project: '请指定一个项目', project_unavailable: '项目不可用', action_unspecified: '动作待明确',
  publication_not_approvable: '这条发布申请已失效，请刷新后查看。',
  invalid_command: '输入不符合要求。', version_conflict: '资料已更新，请刷新后重试。',
  source_report_not_current: '汇报已更新或已有决定，请刷新后查看。',
  report_decision_expired: '决定已过期，请刷新后查看。',
  project_stopped: '项目已停止，需通过「继续推进」重新开启。',
  invalid_secretary_schedule: '早报时间须早于日报时间。',
  department_unchanged: '项目已归属该部门。',
  host_not_found: '这台主机不在基础设施里，请刷新后再选。', invalid_host: 'SSH 别名只能用字母、数字和 ._-，且不能以 - 开头。',
  owner_message_not_confirmable: '这条决定已失效，请刷新后查看。',
  secretary_action_unavailable: '这条提案已失效，请查看最新状态。',
  notification_not_retryable: '这条通知已在投递或不能重试，请刷新后查看。',
  wechat_reader_busy: '正在读取公众号数据，请稍后重试。',
  wechat_account_already_configured: '本机服务已配置另一个公众号。切换账号需先重启服务。',
  wechat_account_scope_conflict: '这个公众号已授权给另一个项目。',
};
const endpoints = [
  ['team', '员工', '/v1/employees'], ['status', '项目', '/v1/status'], ['inbox', '待决定事项', '/v1/inbox'],
  ['briefs', '项目简报', '/v1/briefs', 'briefs'], ['attention', '汇报', '/v1/attention', 'digests'],
  ['secretary', '秘书简报', '/v1/secretary/feed?recent=1'],
  ['secretaryChat', '秘书对话', '/v1/secretary/messages'],
  ['secretaryMemory', '秘书记忆', '/v1/secretary/memory'],
  ['notifications', '通知投递', '/v1/secretary/notifications'],
  ['engineering', '工程执行', '/v1/engineering'],
  ['messages', '消息', '/v1/owner-messages', 'messages'], ['ideas', '想法', '/v1/ideas'],
  ['reach', '发布数据', '/v1/publication-reach', 'reports'], ['wechatReach', '公众号复盘', '/v1/wechat/reach', 'reports'],
  ['settings', '项目来源', '/v1/workspace-settings'], ['agents', 'Agent', '/v1/agents'], ['skills', 'Skills', '/v1/skills'], ['hosts', '基础设施', '/v1/hosts'], ['operations', '运营部', '/v1/operations'],
];
const historyLimit = 100;
const discoveryIntervalMs = 5 * 60_000;
const dayMs = 86_400_000;
const date = value => value == null ? '暂无记录' : new Date(value).toLocaleString('zh-CN');
const localDateInput = value => {
  const instant = new Date(value);
  return new Date(value - instant.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
};
const time = value => value == null ? '' : [Math.floor(value / 60), value % 60].map(part => String(part).padStart(2, '0')).join(':');
const minute = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
const ownText = new Map();
const reviewNotes = new Map();
let discoveryTask, discoveryCheckedAt = null, discoveryError = '';
let token = '', generation = 0, snapshot = {}, refreshTask, proposal, reachKey, articleDraft, failed = false;

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

// The secretary writes light Markdown. It is rendered as DOM nodes, never as HTML, so report text cannot inject markup.
function inline(parent, text) {
  for (const part of text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (!part) continue;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) parent.append(node('strong', part.slice(2, -2)));
    else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) parent.append(node('code', part.slice(1, -1)));
    else parent.append(document.createTextNode(part));
  }
  return parent;
}

function markdown(text, className) {
  const root = node('div', undefined, 'markdown' + (className ? ' ' + className : ''));
  let list = null;
  let item = null;
  let paragraph = null;
  const close = () => { list = null; item = null; paragraph = null; };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) { close(); continue; }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*•–—]|\d+[.)、])\s+(.*)$/.exec(line);
    if (heading) { close(); root.append(inline(node('p', undefined, 'markdown-heading'), heading[1])); continue; }
    if (bullet) {
      const ordered = /^\s*\d/.test(line);
      if (!list || list.tagName !== (ordered ? 'OL' : 'UL')) { list = node(ordered ? 'ol' : 'ul'); root.append(list); }
      item = inline(node('li'), bullet[1]);
      list.append(item);
      paragraph = null;
      continue;
    }
    if (item && /^\s+/.test(raw)) { item.append(node('br')); inline(item, line.trim()); continue; }
    list = null; item = null;
    if (paragraph) { paragraph.append(node('br')); inline(paragraph, line); }
    else { paragraph = inline(node('p'), line); root.append(paragraph); }
  }
  return root;
}

function button(text, click, className = 'secondary') {
  const item = node('button', text, className);
  item.type = 'button';
  item.onclick = click;
  return item;
}

function entry(title, detail, className = 'entry') {
  const item = node('div', undefined, className);
  item.append(node('h3', title), node('p', detail, 'muted'));
  return item;
}

function fill(id, items, empty) {
  byId(id).replaceChildren(...(items.length ? items : [node('p', empty, 'empty')]));
}

function notice(text = '', error = false) {
  byId('notice').textContent = text;
  byId('feedback').hidden = !text;
  byId('feedback').toggleAttribute('data-error', error);
  byId('retry').hidden = !failed || !token;
}

async function request(path, options = {}, optional = false) {
  const response = await fetch(path, { ...options, headers: { Authorization: 'Bearer ' + token,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
  const result = await response.json();
  if (optional && response.status === 404 && ['not_found', 'secretary_unavailable', 'discovery_unavailable', 'agents_unavailable', 'skills_unavailable', 'hosts_unavailable', 'operations_unavailable', 'engineering_unavailable'].includes(result.error)) return null;
  if (!response.ok) throw new Error(response.status === 401 ? '控制令牌无效。'
    : reasons[result.error || result.reason] || (result.error || result.reason || 'HTTP ' + response.status));
  return result;
}

const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });

async function loadEndpoint(key, path, collection, inboxTask, session) {
  const history = snapshot[key]?.[collection];
  const value = await request(path + (!collection ? '' : history ? '?after=' + (history.at(-1)?.sequence ?? 0) : '?recent=1'), {}, ['team', 'settings', 'agents', 'skills', 'hosts', 'operations', 'secretaryChat', 'secretaryMemory', 'notifications', 'engineering'].includes(key));
  if (!collection || session !== generation) return value;
  let rows = [...(history ?? []), ...value[collection]].slice(-historyLimit);
  if (key === 'messages' && history?.length) {
    const inbox = await inboxTask.catch(() => null);
    if (inbox && session === generation) {
      const pending = new Set(inbox.pendingOwnerMessages.map(message => message.messageId));
      const disappeared = history.filter(message => ['awaiting_confirmation', 'needs_clarification'].includes(message.state)
        && rows.some(row => row.messageId === message.messageId) && !pending.has(message.messageId));
      if (disappeared.length) {
        const ids = disappeared.map(message => message.messageId).join(',');
        const updated = await request(path + '?ids=' + encodeURIComponent(ids));
        rows = latestBy([...rows, ...updated.messages], message => message.messageId);
      }
    }
  }
  return { ...value, [collection]: rows };
}

function discoveryStatus() {
  for (const id of ['dev-discovery-status', 'settings-discovery-status']) {
    const status = byId(id);
    status.replaceChildren();
    status.hidden = !discoveryTask && !discoveryError;
    if (discoveryTask) status.append(node('p', '正在同步项目目录…', 'muted'));
    else if (discoveryError) status.append(node('p', '项目同步失败：' + discoveryError, 'muted'),
      button('重试同步', () => refreshDiscovery(true)));
  }
}

async function refreshDiscovery(force = false) {
  if (!token || byId('workspace').hidden) return;
  const session = generation;
  if (discoveryTask) {
    if (!force) return;
    await discoveryTask;
    if (session !== generation) return;
  }
  if (!force && (discoveryTask || (discoveryCheckedAt !== null && Date.now() - discoveryCheckedAt < discoveryIntervalMs))) return;
  if (discoveryTask) return discoveryTask;
  discoveryTask = (async () => {
    try {
      const data = await request('/v1/project-discovery', {}, true);
      if (session !== generation) return;
      snapshot.discovery = data;
      discoveryError = '';
      render();
    } catch (error) {
      if (session === generation) discoveryError = error.message;
    } finally {
      if (session === generation) {
        discoveryTask = undefined;
        discoveryCheckedAt = Date.now();
        discoveryStatus();
      }
    }
  })();
  discoveryStatus();
  return discoveryTask;
}

async function updateWorkspace(path, payload) {
  const session = generation;
  const result = await post(path, payload);
  const decision = result.results?.[0] ?? result;
  if (session === generation && (!decision.verdict || decision.verdict === 'allow')) await refreshDiscovery(true);
  return decision;
}

function refresh() {
  if (!token) return Promise.resolve();
  if (refreshTask) return refreshTask;
  const session = generation;
  refreshTask = (async () => {
    try {
      const initialStatus = byId('workspace').hidden ? await request('/v1/status') : null;
      if (session !== generation) return;
      const inboxTask = request('/v1/inbox');
      const results = await Promise.allSettled(endpoints.map(([key, , path, collection]) =>
        key === 'status' && initialStatus ? initialStatus : key === 'inbox' ? inboxTask
          : loadEndpoint(key, path, collection, inboxTask, session)));
      if (session !== generation) return;
      const errors = [];
      results.forEach((result, i) => {
        const [key, label] = endpoints[i];
        if (result.status === 'fulfilled') snapshot[key] = result.value;
        else errors.push(label + '：' + result.reason.message);
      });
      byId('connect').hidden = true;
      byId('workspace').hidden = false;
      render();
      if (['dev', 'settings'].includes(selectRoute().page)) void refreshDiscovery();
      const hadFailure = failed;
      failed = errors.length > 0;
      if (failed || hadFailure) notice(errors.join('；'), failed);
    } finally {
      if (session === generation) refreshTask = undefined;
    }
  })();
  return refreshTask;
}

function projects() { return snapshot.status?.projects ?? []; }
function projectName(id) { return projects().find(project => project.id === id)?.title ?? id; }
function latestBy(items, key) { return [...new Map(items.map(item => [key(item), item])).values()]; }

function projectOptions(id, items, placeholder) {
  const select = byId(id);
  const previous = select.value;
  const options = placeholder ? [new Option(placeholder, '')] : [];
  select.replaceChildren(...options, ...items.map(project => new Option(project.title, project.id)));
  if (items.some(project => project.id === previous)) select.value = previous;
}

function selectRoute() {
  const [prefix, root, child, ...rest] = location.hash.split('/');
  const page = prefix === '#' && Object.hasOwn(names, root) && !rest.length
    && (!child || (root === 'employees' && /^[A-Za-z0-9._-]{1,128}$/.test(child)) || (root === 'ops' && Object.hasOwn(channels, child)) || (root === 'settings' && settingsTabs.includes(child))) ? root : 'secretary';
  return { page, employeeId: page === 'employees' ? child : undefined, channel: page === 'ops' && child ? child : 'wechat', tab: page === 'settings' && child ? child : settingsTabs[0] };
}

function count(id, value) {
  const badge = byId(id + '-count');
  badge.hidden = value == null || (id === 'secretary' && value === 0);
  badge.textContent = value ?? '';
}

function render() {
  const { page, channel, tab } = selectRoute();
  const inbox = snapshot.inbox;
  const ideas = snapshot.ideas?.ideas;
  const active = projects().filter(project => project.state === 'active');
  byId('page-title').textContent = names[page];
  byId('page-title').dataset.page = page;
  byId('page-subtitle').textContent = {
    employees: '', secretary: shortDate.format(new Date()), dev: '把想法做出来，持续往前推，别烂尾',
    ops: '本月收益与目标暂无数据', lab: '想法先在这里试，靠谱了再交给研发部或运营部', settings: '本机工作台',
  }[page];
  for (const name of Object.keys(names)) byId(name).hidden = name !== page;
  for (const link of document.querySelectorAll('.sidebar a')) {
    if (link.hash === '#/' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  count('secretary', (snapshot.secretary?.pendingCount ?? 0) + (inbox ? inbox.pendingDecisions.length + inbox.pendingSupportReviews.length
    + inbox.pendingOwnerMessages.filter(message => message.proposal).length : 0));
  const engineering = projects().filter(project => !project.departmentStatus?.department || project.departmentStatus.department === 'engineering');
  const activeDevelopment = engineering.filter(project => project.state === 'active');
  count('dev', activeDevelopment.length);
  count('ops', Object.values(channels).filter(channel => channel.available).length);
  count('lab', ideas?.filter(idea => idea.convertedProjectId === null).length);
  if (page === 'secretary') renderSecretary(active);
  if (page === 'employees') renderTeam(activeDevelopment);
  if (page === 'dev') {
    renderDevelopment(engineering, activeDevelopment);
    fill('dev-team-jobs', (snapshot.team?.jobs ?? []).filter(job => !['done','closed'].includes(job.state)).map(teamJob), '暂无具名员工的研发单。');
  }
  if (page === 'ops') renderOperations(channel);
  if (page === 'lab') renderLab(ideas ?? []);
  if (page === 'settings') {
    for (const section of document.querySelectorAll('#settings [data-tab]')) section.hidden = section.dataset.tab !== tab;
    for (const link of document.querySelectorAll('.settings-tabs a')) {
      if (link.hash === '#/settings/' + tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    renderSettings();
  }
}

const jobStates = { unknown_start: '启动待核实', awaiting_worker: '等待原 worker 退出', awaiting_resource: '等待额度恢复', unverified: '产物待验证', offered: '等 Owner 批准', queued: '待接单', running: '执行中', interrupted: '执行中断，待核实',
  blocked: '阻塞', review: '待 Owner 评审', done: '已验收', returned: '退回修改', closed: '已搁置' };

function employeeLink(id) {
  const person = snapshot.team?.employees.find(item => item.id === id);
  const link = node('a', person?.name || '员工 ' + id);
  link.href = '#/employees/' + id;
  return link;
}

function teamJob(job) {
  const status = job.state === 'queued' && job.attempt > 1 ? '等待续办 · ' + agents[job.requestedRuntime] : job.state === 'running' && !job.runtime ? '已接单，等待启动' : jobStates[job.state] || job.state;
  const card = entry(job.goal, projectName(job.projectId) + ' · ' + status + (job.runtime ? ' · 执行工具 ' + agents[job.runtime] : ''));
  card.append(employeeLink(job.employeeId));
  if (job.worktree) card.append(node('p', '工作区 · ' + job.worktree));
  if (job.state === 'unknown_start') card.append(button('核对退出状态', () => approve(
    '我已在执行主机确认该工单的 worker 已停止。核对原工作区并运行原验收测试？',
    () => post('/v1/engineering/confirm-stopped', { reportId:job.id, attempt:job.attempt }), job.worktree)));
  if (job.detail) card.append(node('p', job.detail));
  if (job.history?.length) {
    const history = node('details');
    history.append(node('summary', '历次交付（' + job.history.length + '）'));
    for (const prior of job.history) history.append(entry('第 ' + prior.attempt + ' 次 · ' + (agents[prior.runtime] || '工具未记录'), prior.detail));
    card.append(history);
  }
  if (job.state === 'returned' && job.exitConfirmed) {
    const label = node('label', '续办工具 ');
    const select = node('select');
    for (const [kind, title] of Object.entries(agents)) select.add(new Option(title, kind));
    select.value = job.runtime || 'codex';
    label.append(select);
    card.append(label, button('继续此工单', () => {
      const runtime = select.value;
      approve('由原员工用 ' + agents[runtime] + ' 继续「' + job.goal + '」，使用一次 agent 调用。',
        () => post('/v1/engineering/resume', { reportId: job.id, attempt: job.attempt, runtime }), job.detail);
    }));
  } else if (job.state === 'returned') card.append(node('p', '缺少上次执行退出的记录，请核对工作区。', 'muted'));
  if (job.state === 'done' && job.acceptedAt) {
    const draft = snapshot.team?.drafts?.find(item => item.reportId === job.id);
    if (draft) {
      card.append(node('p','内容运营已接手'), employeeLink(draft.employeeId));
    } else {
      const editors = snapshot.team?.employees.filter(person => person.department === 'operations') ?? [];
      const targets = projects().filter(project => project.state === 'active' && project.departmentStatus?.department === 'operations'
        && project.departmentStatus.stoppedAt == null);
      if (editors.length && targets.length) {
        const editor = node('select'), target = node('select');
        const editorLabel = node('label','写稿员工 '), targetLabel = node('label','运营项目 ');
        for (const person of editors) editor.add(new Option(person.name,person.id));
        for (const project of targets) target.add(new Option(project.title,project.id));
        editorLabel.append(editor); targetLabel.append(target);
        card.append(editorLabel,targetLabel,button('交给运营写稿', () => {
          const payload = { reportId:job.id, projectId:target.value, employeeId:editor.value };
          approve('将「' + job.goal + '」的验收材料交给' + editor.selectedOptions[0].text + '写初稿？',
            () => post('/v1/engineering/handoff',payload),target.selectedOptions[0].text);
        }));
      } else card.append(node('p','交给运营写稿需要一名运营员工和一个推进中的运营项目。','muted'));
    }
  }
  if (job.state === 'review') {
    const note = node('input');
    note.placeholder = '评审意见（退回时必填）';
    note.maxLength = 500;
    note.value = reviewNotes.get(job.id) || '';
    note.oninput = () => reviewNotes.set(job.id,note.value);
    const review = accepted => {
      if (!accepted && !note.value.trim()) { note.focus(); return; }
      const payload = { reportId: job.id, attempt: job.attempt, accepted, note: note.value.trim() };
      approve((accepted ? '验收通过' : '退回修改') + ' · ' + job.goal, async () => {
        const result = await post('/v1/engineering/review', payload);
        reviewNotes.delete(job.id);
        return result;
      }, payload.note);
    };
    card.append(note, button('验收通过', () => review(true)), button('退回修改', () => review(false)));
  }
  return card;
}

function renderTeam(active) {
  const people = snapshot.team?.employees ?? [];
  const jobs = snapshot.team?.jobs ?? [];
  const selected = people.find(item => item.id === selectRoute().employeeId);
  fill('team-list', people.map(person => {
    const row = node('div', undefined, 'entry');
    const open = jobs.filter(job => job.employeeId === person.id && !['done','closed'].includes(job.state));
    row.append(employeeLink(person.id), node('p', (departments[person.department] || '待补档案') + ' · ' + open.length + ' 项在办'));
    return row;
  }), '暂无员工。');
  byId('employee-detail').hidden = !selected;
  const form = byId('employee-profile');
  const key = selected?.id || 'new';
  if (form.dataset.version !== key) {
    form.reset();
    form.elements.name.value = selected?.name || '';
    form.elements.department.value = selected?.department || 'engineering';
    form.elements.department.disabled = Boolean(selected?.department);
    form.elements.runtime.value = selected?.runtime || '';
    form.elements.instructions.value = selected?.instructions || '';
    form.dataset.version = key;
    byId('employee-assignment').reset();
  }
  byId('profile-heading').textContent = selected ? '编辑档案' : '创建员工';
  if (!selected) return;
  byId('employee-title').textContent = selected.name || '待补档案';
  byId('employee-description').textContent = (selected.instructions || '尚未填写工作指令') + ' · 默认工具：' + (agents[selected.runtime] || '沿用部门设置');
  const assignments = jobs.filter(job => job.employeeId === selected.id).map(teamJob);
  for (const draft of snapshot.team?.drafts ?? []) if (draft.employeeId === selected.id) {
    assignments.push(entry('工程复盘 · ' + draft.goal, (draft.stage === 'write' ? '写稿' : '独立审稿')
      + ' · ' + ({ pending:'待处理',running:'执行中',waiting:'等待资源',blocked:'需处理',complete:'已完成' }[draft.state] || draft.state)
      + (draft.runtime ? ' · ' + agents[draft.runtime] : '') + ' · ' + (draft.reason || draft.directory)));
  }
  fill('employee-jobs',assignments,'暂无工单。');
  byId('employee-assignment').hidden = selected.department !== 'engineering';
  projectOptions('assignment-project', active, '选择项目');
  projectOptions('assignment-editor',people.filter(p => p.department === 'operations').map(p => ({ id:p.id,title:p.name })), '仅交付研发成果');
  projectOptions('assignment-content-project', projects().filter(p => p.state === 'active' && p.departmentStatus?.department === 'operations'
    && p.departmentStatus.stoppedAt == null), '选择运营项目');
  byId('assignment-editor').onchange();

}

byId('employee-profile').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = selectRoute().employeeId;
  try {
    snapshot.team = await post('/v1/employees', { ...(id ? { id } : {}), name: form.elements.name.value,
      department: form.elements.department.value, instructions: form.elements.instructions.value, runtime: form.elements.runtime.value || null });
    const saved = snapshot.team.savedId;
    delete form.dataset.version;
    if (saved) location.hash = '#/employees/' + saved;
    render();
    notice('员工档案已保存。');
  } catch (error) { notice(error.message, true); }
};

byId('assignment-editor').onchange = () => {
  const chosen = Boolean(byId('assignment-editor').value);
  byId('assignment-content-target').hidden = !chosen;
  byId('assignment-content-project').required = chosen;
};

byId('employee-assignment').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const check = form.elements.check.value.trim();
  try {
    await post('/v1/engineering/scope', { projectId: byId('assignment-project').value, employeeId: selectRoute().employeeId,
      goal: form.elements.goal.value.trim(), ...(check ? { check } : {}),
      ...(byId('assignment-editor').value ? { editorial:{ employeeId:byId('assignment-editor').value,projectId:byId('assignment-content-project').value } } : {}) });
    form.reset();
    await refresh();
    notice('派单申请已交秘书，批准后员工可接单。');
  } catch (error) { notice(error.message,true); }
};

function briefText(brief) {
  const { verifiedOutputs, fulfilledCommitments, outcomes } = brief.snapshot;
  return '已验收 ' + verifiedOutputs.length + ' 项产出，兑现 ' + fulfilledCommitments.length
    + ' 项承诺' + (outcomes.length ? '。' + outcomes.at(-1).contribution : '。');
}

function confirmMessage(message) {
  approve(describe(message), () => post('/v1/owner-messages/confirm', {
    messageId: message.messageId, proposalDigest: message.proposalDigest,
  }).then(result => result.decision));
}

function describe(message) {
  const { type, projectId, payload, expectedVersion } = message.proposal;
  const change = type === 'SetBudget' ? ' · ' + payload.units + ' 单位'
    : type === 'UpdatePriority' ? ' · 优先级 ' + payload.priority : '';
  return (actions[type] || type) + ' · ' + projectName(projectId) + '（' + projectId + '）'
    + change + ' · 项目版本 ' + expectedVersion + ' · 有效至 ' + date(message.expiresAt);
}

function approve(text, apply, preview) {
  const dialog = byId('approval');
  proposal = apply;
  byId('approval-summary').textContent = text;
  byId('approval-preview').textContent = preview ?? '';
  byId('approval-preview').hidden = preview === undefined;
  dialog.returnValue = 'cancel';
  dialog.showModal();
}

function reportCard(report, compact = false) {
  const subject = departments[report.department] + ' · ' + projectName(report.projectId);
  const card = compact ? entry(report.factKey.replace('wechat-topics-', '') + ' 的选题', '来自 ' + report.evidenceRefs.length + ' 条收录',
    'card' + (report.state === 'open' ? ' decision' : ''))
    : entry(subject + ' · ' + reportKinds[report.kind], report.summary, 'card' + (report.state === 'open' ? ' decision' : ''));
  if (!compact) card.append(node('p', '上报于 ' + date(report.createdAt), 'muted'));
  const work = snapshot.team?.jobs.find(job => job.id === report.causationId || job.id === report.reportId);
  if (!compact && work) card.append(employeeLink(work.employeeId));
  const refs = report.evidenceRefs;
  if (!compact) card.append(node('p', refs.length ? '证据 · ' + refs.slice(0, 3).join('、') + (refs.length > 3 ? ' 等 ' + refs.length + ' 项' : '') : '证据未知', 'muted'));
  if (report.state === 'open') {
    // The Owner answers in conversation; the secretary records his choice. Nothing here waits for a click.
    const options = node('ol', undefined, 'report-options');
    for (const option of report.decision.options) {
      // A topic round may recommend several candidates; each says so in its cost.
      const recommended = option.id === report.decision.recommendedOptionId || option.cost.startsWith('推荐');
      const item = node('li', option.label + (recommended ? ' · 部门推荐' : ''), recommended ? 'recommended' : undefined);
      if (!compact) item.append(node('small', ' 代价 ' + option.cost + ' · ' + option.consequence, 'muted'));
      options.append(item);
    }
    card.append(options, node('p', '跟秘书说你选哪个，' + date(report.decision.expiresAt) + ' 前有效。', 'muted'));
  } else if (report.state === 'answered' || report.state === 'expired') {
    card.append(node('p', report.state === 'answered' ? '已决定' : '决定已过期，已搁置。', 'muted'));
  }
  return card;
}

function secretaryTimeline() {
  const feed = snapshot.secretary?.entries ?? [];
  const lastDelivery = new Map(feed.flatMap(item => (item.reports ?? []).map(report => [report.reportId, item.sequence])));
  const timeline = feed.flatMap(item => {
    if (item.kind === 'directive') {
      const receipt = item.directive;
      const detail = receipt.kind === 'handover' ? departments[receipt.payload.department]
        : receipt.kind === 'choose' ? receipt.optionLabel : receipt.payload.constraint ?? receipt.payload.condition ?? '';
      return [[item.createdAt, entry('指令回执 · ' + projectName(receipt.projectId),
        [directives[receipt.kind], detail, receipt.expiresAt ? date(receipt.expiresAt) : '', date(item.createdAt)].filter(Boolean).join(' · '), 'reply')]];
    }
    const reports = item.reports.filter(report => lastDelivery.get(report.reportId) === item.sequence);
    if (!reports.length) return [];
    const type = { morning: '早报', evening: '日报', immediate: '部门汇报' }[item.kind];
    const group = node('section', undefined, 'reply report-group');
    group.append(node('p', type + ' · ' + date(item.createdAt), 'muted'));
    if (item.note) group.append(markdown(item.note, 'brief-note'));
    group.append(...reports.map(reportCard));
    return [[item.createdAt, group]];
  });
  for (const report of snapshot.secretary?.olderPending ?? []) {
    const group = node('section', undefined, 'reply report-group');
    const at = report.deliveredAt ?? report.createdAt;
    group.append(node('p', '待决定 · ' + date(at), 'muted'), reportCard(report));
    timeline.push([at, group]);
  }
  return timeline;
}

function publicationCard(item, className) {
  const card = entry('模拟发布待审批 · ' + projectName(item.projectId),
    item.channelId + ' · ' + item.publicationId + ' · 有效至 ' + date(item.expiresAt), className);
  const review = async (approvePublication, actionButton) => {
    const session = generation;
    actionButton.disabled = true;
    try {
      const route = '/v1/projects/' + encodeURIComponent(item.projectId) + '/publications/' + encodeURIComponent(item.publicationId) + '/preview';
      const preview = await request(route);
      if (session !== generation || byId('approval').open) return;
      if (preview.digest !== item.digest) throw new Error(reasons.publication_not_approvable);
      const type = approvePublication ? 'ApproveFixturePublication' : 'CancelFixturePublication';
      const payload = { publicationId: item.publicationId, ...(approvePublication ? { digest: preview.digest } : {}) };
      approve((approvePublication ? '批准模拟发布' : '打回模拟发布') + ' · ' + projectName(item.projectId) + ' · ' + item.channelId
        + ' · 修订 ' + preview.revisionId + ' · 有效至 ' + date(preview.expiresAt), () => post('/v1/commands', {
        type, version: 1, commandId: crypto.randomUUID(), projectId: item.projectId, expectedVersion: preview.projectVersion, payload,
      }), preview.content);
    } catch (error) { if (session === generation) notice(error.message, true); }
    finally { actionButton.disabled = false; }
  };
  const controls = node('div', undefined, 'actions');
  controls.append(button('预览并审批', event => review(true, event.currentTarget), ''),
    button('打回', event => review(false, event.currentTarget)));
  card.append(controls);
  return card;
}

const actionStates = { done: '已执行', denied: '没执行', dismissed: '不用了', expired: '已过期，要做就再跟秘书说一次' };

// What the secretary was handed carries project and option ids for her tools; the Owner reads only the words.
const noteText = text => text.split('\n').map(line => line.replace(/（等他定，汇报 [^）]*）$/, '').replace(/（[\w.-]+）：/, '：')).join('\n');

function secretaryChat() {
  return (snapshot.secretaryChat?.messages ?? []).flatMap(message => {
    // Department reports and briefs are not the Owner's words; they show as small notes above what she says about them.
    const items = [[message.createdAt, message.origin === 'owner' ? node('p', message.text, 'owner-message')
      : node('p', noteText(message.text), (message.origin === 'event' ? 'event-note' : 'department-report') + ' muted')]];
    if (message.state === 'thinking') {
      items.push([message.createdAt + 1, node('p', snapshot.secretaryChat?.waiting
        ?? (message.origin === 'department' ? '秘书在看部门交上来的事…' : '秘书正在想…'), 'reply muted')]);
      return items;
    }
    const reply = node('section', undefined, 'reply secretary-reply');
    reply.append(markdown(message.reply, message.state === 'failed' ? 'muted' : undefined));
    // What she did during the turn, as plain notes. Nothing here waits for a click.
    for (const action of message.actions) {
      const row = node('div', undefined, 'secretary-action');
      row.append(node('span', action.label), node('small', (actionStates[action.status] ?? action.status) + (action.reason ? '：' + action.reason : ''), 'muted'));
      reply.append(row);
    }
    items.push([message.answeredAt ?? message.createdAt + 1, reply]);
    return items;
  });
}

let chatPoll;
function pollSecretary() {
  if (chatPoll || !(snapshot.secretaryChat?.messages ?? []).some(message => message.state === 'thinking')) return;
  const session = generation;
  chatPoll = setTimeout(async () => {
    chatPoll = undefined;
    try {
      const result = await request('/v1/secretary/messages');
      if (session !== generation) return;
      snapshot.secretaryChat = result;
      // A finished turn may have changed projects, ideas, work or memory through the secretary's tools.
      if (result.messages.some(message => message.state === 'thinking')) render();
      else await refresh();
    } catch { /* the next full refresh retries */ }
  }, 2000);
}

function renderSecretary(active) {
  const inbox = snapshot.inbox;
  const timeline = [...secretaryTimeline(), ...secretaryChat()];
  pollSecretary();
  const receipts = latestBy([...(snapshot.messages?.messages ?? []), ...(inbox?.pendingOwnerMessages ?? [])], item => item.messageId);
  for (const message of receipts) {
    const text = ownText.get(message.messageId);
    if (text) timeline.push([message.createdAt, node('p', text, 'owner-message')]);
    if (message.state === 'awaiting_confirmation') {
      const item = entry('需要你确认', describe(message), 'reply card decision');
      item.append(button('查看并确认', () => confirmMessage(message), ''));
      timeline.push([message.createdAt, item]);
    } else {
      const summary = message.state === 'confirmed' ? (message.verdict === 'allow' ? '已执行你确认的动作。' : '动作未执行。')
        : message.state === 'needs_clarification' ? '已记录。' + (reasons[message.clarificationReason] ?? '等待澄清。')
        : message.state === 'expired' ? '待确认动作已过期。' : '已收到更新的说明。';
      timeline.push([message.createdAt, entry('消息回执', summary + ' · ' + date(message.createdAt), 'reply')]);
    }
  }
  for (const review of inbox?.pendingSupportReviews ?? []) {
    timeline.push([review.observedAt ?? 0, entry('支持审核 · ' + projectName(review.projectId), review.summary, 'reply card decision')]);
  }
  for (const item of inbox?.pendingDecisions ?? []) {
    timeline.push([item.createdAt ?? 0, publicationCard(item, 'reply card decision')]);
  }
  fill('secretary-feed', timeline.sort((a, b) => a[0] - b[0]).map(([, item]) => item), '暂无简报或待决定事项。');
  const memory = snapshot.secretaryMemory?.memory?.replace(/^# 记忆\s*/, '').replace(/^#+\s*/gm, '').trim();
  byId('secretary-memory').textContent = memory || '还没有记下什么。跟秘书说说你的偏好，它会记住。';
  const schedule = snapshot.secretary?.schedule;
  const localDay = schedule && new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const today = (snapshot.secretary?.entries ?? []).filter(item => item.localDay === localDay && item.reports?.length);
  fill('today', schedule ? [['morning', '早报', schedule.morningMinute], ['evening', '日报', schedule.eveningMinute]]
    .map(([kind, label, scheduledAt]) => entry(label, time(scheduledAt) + (today.some(item => item.kind === kind) ? ' · 已汇报' : ' · 尚无简报')))
    : [], '今天暂无已安排的汇报。');
  const running = active.flatMap(project => project.tasks.filter(task => task.dispatchState === 'running').map(task => {
    const item = entry(project.title, project.goals.find(goal => goal.id === task.goalId)?.title ?? task.goalId);
    const session = snapshot.discovery?.projects.find(row => row.registeredProjectId === project.id);
    const activeSession = session?.sessions.find(item => item.tool === 'dsh' && item.sessionId === task.dshSessionId) ?? null;
    const action = continuationButton(session, activeSession);
    if (action) item.append(action);
    return item;
  }));
  fill('running', running, '暂无进行中的任务。');
  renderNotifications();
}

function renderNotifications() {
  const states = { pending: '等待投递', sending: '正在投递', accepted: '系统通道已接受', failed: '发送失败', suppressed: '已跳过', unknown: '投递结果待核对' };
  const priority = state => ['failed', 'unknown'].includes(state) ? 0 : ['pending', 'sending'].includes(state) ? 1 : 2;
  const deliveries = [...(snapshot.notifications?.deliveries ?? [])].sort((a, b) =>
    priority(a.state) - priority(b.state) || b.feedSequence - a.feedSequence);
  const rows = deliveries.map(item => {
    const reason = item.suppressionReason === 'quiet_hours' ? '免打扰时段'
      : item.suppressionReason === 'disabled' ? '通知已关闭'
      : item.suppressionReason === 'decision_not_open' ? '决定已处理或已失效'
      : item.suppressionReason === 'empty' ? '消息已失效或为空' : item.lastError;
    const row = entry(item.title || ({ immediate: '即时汇报', morning: '早报', evening: '日报' })[item.kind],
      states[item.state] + ' · 已尝试 ' + item.attempts + ' 次'
      + (item.nextAttemptAt != null && item.state === 'pending' ? ' · 下次 ' + date(item.nextAttemptAt) : '')
      + (reason ? ' · ' + reason : ''));
    if (item.state === 'accepted') row.append(node('p', '通道接受回执不代表你已读到。', 'muted'));
    if (['failed', 'unknown'].includes(item.state)) row.append(button('重试通知', () => approve(
      item.state === 'unknown' ? '上次通知可能已经送达，重试可能重复提醒。确认重试？' : '重新尝试发送这条通知？',
      () => post('/v1/secretary/notifications/retry', { feedSequence: item.feedSequence }))));
    return row;
  });
  const visible = rows.slice(0, 8);
  if (rows.length > 8) {
    const detail = node('details');
    detail.append(node('summary', '更多投递记录（' + (rows.length - 8) + '）'), ...rows.slice(8));
    visible.push(detail);
  }
  fill('notification-deliveries', visible, snapshot.notifications ? '暂无通知投递记录。' : '通知投递状态尚未接入。');
}

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// A project keeps working in its own session, whatever tool that session belongs to. The engineering
// setting only names the tool for a new session, when there is nothing recent to continue.
function defaultAgent(role) { return snapshot.agents?.roles.find(item => item.role === role)?.agent; }

// DSH sessions live in the DeepSeek Harness desktop app: its `desktop` profile cannot be booted from the
// command line and the app's only deep link (dsh://open) brings its window forward, so the Owner picks the
// session or the project directory inside the app.
const openDsh = "open 'dsh://open'";

function newSessionButton(project) {
  const tool = defaultAgent('engineering');
  const command = { claude: 'claude', codex: 'codex', dsh: openDsh }[tool];
  if (!project?.workspace || !command) return null;
  return button('新开会话', () => {
    byId('session-note').textContent = agents[tool] + ' · 新会话（研发部默认，可在设置里改）'
      + (tool === 'dsh' ? '。命令会打开 DeepSeek Harness，请在应用里新建会话，工作目录选 ' + project.workspace + '。' : '');
    byId('command').value = tool === 'dsh' ? command : 'cd -- ' + shellQuote(project.workspace) + ' && ' + command;
    byId('copy-command').textContent = '复制命令';
    byId('session-command').showModal();
  });
}

function continuationText(continuation) {
  if (continuation?.mode === 'resume') return agents[continuation.tool] + ' · ' + date(continuation.lastActiveAt)
    + (continuation.reason === 'pinned' ? ' · 已固定' : '');
  const tool = defaultAgent('engineering');
  const why = continuation?.reason === 'stale' ? '上次会话已超出续接窗口' : '暂无可续接会话';
  return tool ? why + ' · 新开用 ' + agents[tool] : why;
}

function continuationButton(project, session = project?.continuation?.mode === 'resume' ? project.continuation : null) {
  if (!session) return project?.continuation?.mode === 'new' ? newSessionButton(project) : null;
  const { tool, sessionId, lastActiveAt } = session;
  const command = { claude: 'claude --resume', codex: 'codex resume', dsh: openDsh }[tool];
  if (!command) return null;
  return button('打开', () => {
    byId('session-note').textContent = agents[tool] + ' · ' + date(lastActiveAt);
    if (tool === 'dsh') byId('session-note').textContent += ' · 这个会话在 DeepSeek Harness 应用里。命令会打开应用，请在 '
      + project.workspace + ' 下找会话 ' + sessionId.replace(/^session-/, '').slice(0, 8) + '。';
    byId('command').value = tool === 'dsh' ? command
      : 'cd -- ' + shellQuote(project.workspace) + ' && ' + command + ' ' + shellQuote(sessionId);
    byId('copy-command').textContent = '复制命令';
    byId('session-command').showModal();
  });
}

function sessionChoices(project, expanded) {
  const next = project.continuation;
  if (!project.sessions.length && !next.missingPin) return null;
  const details = node('details');
  details.open = expanded;
  details.append(node('summary', '会话（' + project.sessions.length + '）'));
  const setPin = pin => updateWorkspace('/v1/projects/' + encodeURIComponent(project.registeredProjectId) + '/session-pin', { pin });
  if (next.reason === 'pinned' || next.missingPin) {
    details.append(button(next.missingPin ? '清除已失效的固定会话' : '取消固定', () =>
      approve('取消固定「' + project.title + '」的会话？', () => setPin(null))));
  }
  for (const session of project.sessions.slice(0, 20)) {
    const text = agents[session.tool] + ' · ' + (session.title || session.sessionId);
    const row = entry(text, date(session.lastActiveAt));
    if (next.reason === 'pinned' && next.tool === session.tool && next.sessionId === session.sessionId) {
      row.append(node('p', '已固定', 'muted'));
    } else {
      row.append(button('固定会话', () => approve('下次在「' + text + '」继续？',
        () => setPin({ tool: session.tool, sessionId: session.sessionId }))));
    }
    details.append(row);
  }
  return details;
}

const deliveryStates = { review: '等待 Owner 评审', returned: '退回修改', offered: '等待确认', queued: '等待执行', running: '执行中', interrupted: '等待核对中断结果',
  awaiting_resource: '等待额度恢复', unverified: '产物待验证', done: '验收通过', blocked: '已停止，需处理阻塞' };
// Orca-style ordering: what waits on the Owner first, then fresh results, then work in motion. Everything else folds away.
const deliveryTiers = { review: 'needs', offered: 'needs', interrupted: 'needs', blocked: 'needs', done: 'done', unverified: 'done',
  returned: 'working', queued: 'working', running: 'working', awaiting_resource: 'working' };
const tierLabels = { needs: '需要你', done: '刚完成', working: '进行中' };
const tierOrder = ['needs', 'done', 'working'];
const recentSessionMs = dayMs, recentResultMs = 3 * dayMs;

function lastSessionAt(found) {
  const times = [found?.continuation?.lastActiveAt, ...(found?.sessions ?? []).map(session => session.lastActiveAt)].filter(value => value != null);
  return times.length ? Math.max(...times) : null;
}

function projectTier(project, delivery, sessionAt, now) {
  if (project.departmentStatus?.stoppedAt != null) return null;
  const tier = delivery && deliveryTiers[delivery.state];
  if (tier === 'needs' || tier === 'working') return tier;
  const finishedAt = delivery?.lastAttempt?.finishedAt;
  if (tier === 'done' && finishedAt != null && now - finishedAt < recentResultMs) return 'done';
  if (project.state === 'active' || (sessionAt != null && now - sessionAt < recentSessionMs)) return 'working';
  return null;
}

function sessionLine(found) {
  const session = found?.sessions?.[0];
  if (!session) return null;
  return '最近在 ' + agents[session.tool] + ' 会话' + (session.title ? '「' + session.title + '」' : '') + '里 · ' + date(session.lastActiveAt);
}

// One paragraph instead of separate progress / next-step columns: only facts the project actually has.
function projectSummary(delivery, brief, found) {
  const parts = [];
  if (delivery) parts.push(delivery.goal + ' · ' + (deliveryStates[delivery.state] || delivery.state) + '。');
  if (brief) {
    parts.push(briefText(brief));
    const next = brief.snapshot.pendingCommitments[0];
    if (next) parts.push('下一步：承诺 ' + next.commitmentId + '，' + date(next.dueAt) + ' 前。');
  }
  return parts.length ? parts.join(' ') : sessionLine(found);
}

function sessionCell(found, project, expanded) {
  const cell = node('div', undefined, 'project-session');
  cell.append(node('p', found ? continuationText(found.continuation) : '暂无可续接会话', 'muted'));
  const open = continuationButton(found);
  if (open) cell.append(open);
  const choices = found && sessionChoices(found, expanded.has(project.id));
  if (choices) cell.append(choices);
  return cell;
}

function renderDevelopment(engineering, active) {
  const discovered = snapshot.discovery?.projects ?? [];
  const quiet = discovered.filter(project => !project.registeredProjectId);
  const registered = new Map(discovered.filter(project => project.registeredProjectId).map(project => [project.registeredProjectId, project]));
  const briefs = new Map((snapshot.briefs?.briefs ?? []).map(brief => [brief.projectId, brief]));
  const latestDelivery = new Map();
  for (const item of snapshot.engineering?.deliveries ?? []) if (!latestDelivery.has(item.projectId)) latestDelivery.set(item.projectId, item);
  const expanded = new Set([...document.querySelectorAll('#dev [data-project]:has(details[open])')].map(row => row.dataset.project));
  const now = Date.now();
  const rows = engineering.map(project => {
    const found = registered.get(project.id), delivery = latestDelivery.get(project.id), sessionAt = lastSessionAt(found);
    return { project, found, delivery, brief: briefs.get(project.id), sessionAt, tier: projectTier(project, delivery, sessionAt, now) };
  });
  const byRecent = (a, b) => (b.sessionAt ?? -Infinity) - (a.sessionAt ?? -Infinity) || a.project.title.localeCompare(b.project.title);
  const moving = rows.filter(row => row.tier).sort((a, b) => tierOrder.indexOf(a.tier) - tierOrder.indexOf(b.tier) || byRecent(a, b));
  const idle = rows.filter(row => !row.tier).sort(byRecent);
  byId('projects').replaceChildren(...moving.map(({ project, found, delivery, brief, tier }) => {
    const row = node('div', undefined, 'project-row');
    row.dataset.project = project.id;
    const main = node('div'), title = node('h3', project.title);
    title.append(node('span', tierLabels[tier], 'tier ' + tier));
    main.append(title);
    const summary = projectSummary(delivery, brief, found);
    if (summary) main.append(node('p', summary, 'project-summary'));
    if (tier === 'needs') {
      // Decisions are gathered by the secretary; the department page only points there.
      const link = node('a', '去秘书处处理');
      link.href = '#/secretary';
      main.append(link);
    }
    main.append(node('p', found?.workspace ?? project.workspace, 'muted'));
    row.append(main, sessionCell(found, project, expanded));
    return row;
  }));
  byId('idle-projects').hidden = idle.length === 0;
  byId('idle-summary').textContent = (moving.length ? '其余 ' : '') + idle.length + ' 个项目安静';
  if (!moving.length && idle.length) byId('idle-projects').open = true;
  byId('idle-list').replaceChildren(...idle.map(({ project, found, sessionAt }) => {
    const row = node('div', undefined, 'project-row compact');
    row.dataset.project = project.id;
    const main = node('div');
    main.append(node('h3', project.title), node('p', (project.departmentStatus?.stoppedAt != null ? '已停止 · ' : '')
      + (sessionAt != null ? '上次会话 ' + date(sessionAt) : '还没有会话') + ' · ' + (found?.workspace ?? project.workspace), 'muted'));
    row.append(main, sessionCell(found, project, expanded));
    return row;
  }));
  byId('projects-empty').hidden = engineering.length > 0 || quiet.length > 0;
  byId('quiet-projects').hidden = quiet.length === 0;
  byId('quiet-summary').textContent = '另外 ' + quiet.length + ' 个目录只看不动';
  byId('quiet-list').replaceChildren(...quiet.map(project => {
    const row = entry(project.title, project.workspace);
    row.append(button('导入项目', () => approve('将「' + project.title + '」导入为草稿项目？',
      () => updateWorkspace('/v1/project-discovery/import', { workspaces: [project.workspace] }))));
    return row;
  }));
  fill('dev-summary', [...tierOrder.map(tier => entry(tierLabels[tier], moving.filter(row => row.tier === tier).length + ' 个')),
    entry('安静', idle.length + ' 个'), node('p', '本周 PR 和花费暂无数据。', 'empty')]);
  fill('dev-rules', snapshot.settings ? [entry('会话续接窗口', String(snapshot.settings.sessionReuseMaxAgeMs / dayMs) + ' 天')]
    : [], '项目发现和续接设置尚未接入。');
  const eligible = active.filter(project => project.departmentStatus?.stoppedAt == null);
  byId('engineering-setup-panel').hidden = !snapshot.engineering || !eligible.length;
  projectOptions('engineering-project', eligible, '选择项目');
  const states = deliveryStates;
  fill('engineering-deliveries', (snapshot.engineering?.deliveries ?? []).map(item => {
    const row = entry(projectName(item.projectId) + ' · ' + item.goal,
      (states[item.state] || item.state) + (item.reviewRound > 1 ? ' · 第 ' + item.reviewRound + ' 轮交付，累计调用 ' + item.attempts + ' 次' : ' · 已调用 ' + item.attempts + '/' + item.maxAttempts + ' 次')
      + (item.retryAt != null ? ' · 下次检查资源 ' + date(item.retryAt) : '')
      + (item.expiresAt != null ? ' · 授权到期 ' + date(item.expiresAt) : ''));
    const last = item.lastAttempt;
    if (last) row.append(node('p', (agents[last.agent] || last.agent)
      + (last.sessionId ? ' · 续接会话 ' + last.sessionId : ' · 使用项目状态恢复上下文'), 'muted'));
    if (item.evidence || last?.evidence) {
      const detail = node('details');
      detail.append(node('summary', '查看验收依据'), node('pre', JSON.stringify(item.evidence || last.evidence, null, 2)));
      row.append(detail);
    }
    return row;
  }), '暂无工程执行记录。');
}

function renderOperations(channel) {
  const reports = channel === 'wechat' ? snapshot.wechatReach?.reports ?? [] : [];
  const keyOf = item => [item.projectId, item.accountId, item.publishedOn, item.articleId, item.report.windowDays].join('/');
  const latest = latestBy(reports, keyOf).reverse();
  const current = latest.find(item => keyOf(item) === reachKey) ?? latest[0];
  byId('channels').replaceChildren(...Object.entries(channels).map(([id, { title, available }]) => {
    const link = node('a', undefined, 'card');
    link.href = '#/ops/' + id;
    if (id === channel) link.setAttribute('aria-current', 'page');
    link.append(node('h3', title), node('p', available ? (snapshot.wechatReach?.reports.length ? '已有复盘' : '暂无复盘') : '还没接数据', 'muted'));
    return link;
  }));
  const addChannel = node('button', '+ 添加渠道', 'secondary');
  addChannel.type = 'button';
  addChannel.disabled = true;
  addChannel.title = '渠道配置将在后续阶段接入';
  byId('channels').append(addChannel);
  byId('channel-title').textContent = channels[channel].title + '流水线';
  const windows = channel === 'wechat' ? snapshot.operations?.reviews ?? [] : [];
  fill('article-windows', windows.map(item => entry(item.articleId + ' · ' + (item.windowLabel || item.hours + ' 小时'),
    (item.state === 'pending' ? '到期 ' + date(item.dueAt) : '阅读 ' + (item.reads ?? '未知') + ' · 同类基线 ' + (item.baseline ?? '样本不足'))
      + (item.suggestion ? ' · ' + item.suggestion : ''))), '暂无已关联文章的分时读数。');
  const delivered = [...(snapshot.secretary?.entries ?? []).flatMap(item => item.reports ?? []), ...(snapshot.secretary?.olderPending ?? [])];
  const topics = channel === 'wechat' ? latestBy(delivered.filter(report => report.department === 'operations'
    && report.factKey.startsWith('wechat-topics-')), report => report.reportId).sort((a, b) => b.createdAt - a.createdAt) : [];
  fill('topic-pool', topics.slice(0, 3).map(report => reportCard(report, true)), '暂无选题。');
  const operations = channel === 'wechat' ? snapshot.operations : null;
  const jobStates = { pending: '等待处理', running: '进行中', waiting: '等待额度恢复', blocked: '需要处理', complete: '已完成审稿' };
  fill('ops-work', (operations?.jobs ?? []).filter(item => item.state !== 'complete').map(item => {
    const finalizing = item.reason === 'review_finalization';
    const reason = finalizing ? '审稿结论已保留'
      : item.reason === 'project_suspended' ? '等待项目恢复推进' : item.reason;
    const row = entry(item.title || projectName(item.projectId), (item.stage === 'review' ? '独立审稿' : '写稿')
      + ' · ' + (finalizing ? '等待完成审稿后续处理' : jobStates[item.state] || item.state) + (item.revision ? ' · 修订 ' + item.revision : '')
      + (item.retryAt ? ' · 下次 ' + date(item.retryAt) : '') + (reason ? ' · ' + reason : ''));
    const review = operations.contentReviews?.find(review => review.draftId === item.draftId);
    if (review?.result?.summary) row.append(node('p', review.result.summary, 'muted'));
    if (item.state === 'blocked') row.append(button('检查后重试', () => approve('已检查「' + (item.title || item.draftId)
      + '」的现有产物和上次执行结果？确认后从保留的作业阶段重试。', () => post('/v1/operations/retry-draft', { draftId: item.draftId }))));
    return row;
  }), '暂无进行中的内容。');
  const phases = { waiting_review: '等待独立审稿', awaiting_upload_approval: '审稿通过，等待上传确认', uploading_draft: '正在上传草稿',
    draft_uploaded: '已进入公众号草稿箱', public_published: '已关联公开文章', held: '暂缓上传', failed: '上传失败' };
  fill('ops-publications', (operations?.publications ?? []).map(item => {
    const draft = operations.drafts?.find(draft => draft.directiveId === item.draftId);
    const row = entry(projectName(item.projectId) + ' · ' + (draft?.detail || item.draftId), phases[item.phase] || item.state);
    const review = operations.contentReviews?.find(review => review.draftId === item.draftId && review.state === 'passed');
    if (review) row.append(node('p', '审稿通过 · ' + (agents[review.agent] || review.agent) + ' · ' + date(review.finishedAt), 'muted'));
    if (item.publicArticle?.evidenceAssurance) row.append(node('p', item.publicArticle.articleId + ' · ' + date(item.publicArticle.publishedAt)
      + ' · ' + (item.publicArticle.evidenceAssurance === 'owner_attested' ? 'Owner 人工确认' : '已核对统计来源中的文章身份'), 'muted'));
    else if (item.phase === 'draft_uploaded' && item.mediaId) {
      row.append(node('p', '公开发布后再关联文章，才能跟踪后续阅读数据。', 'muted'));
      row.append(button('关联已发布文章', () => {
        articleDraft = item;
        byId('article-link-form').reset();
        byId('article-link-draft').textContent = projectName(item.projectId) + ' · ' + (draft?.detail || item.draftId);
        const previous = item.publicArticle;
        for (const [id, value] of [['article-account', previous?.accountId], ['article-id', previous?.articleId],
          ['article-published-at', previous ? localDateInput(previous.publishedAt) : ''], ['article-cohort', previous?.cohort]]) {
          byId(id).value = value ?? '';
          byId(id).readOnly = Boolean(previous);
        }
        byId('article-window-note').textContent = previous?.legacyAssociation
          ? '为历史关联补充人工确认依据，保留原文章身份、发布时间和既有小时窗口。'
          : '此处记录你的人工确认。后续按公众号统计日读取发表日、第 3 日、第 7 日的数据。';
        byId('article-link-dialog').showModal();
      }));
    }
    return row;
  }), '暂无草稿上传记录。');
  const pending = snapshot.inbox?.pendingDecisions ?? [];
  fill('ops-pending', pending.filter(item => item.channelId === channel).map(item => publicationCard(item, 'card decision')), '暂无待确认内容。');
  const other = channel === 'wechat' ? pending.filter(item => !Object.hasOwn(channels, item.channelId)) : [];
  byId('fixture-publications').hidden = !other.length;
  byId('fixture-pending').replaceChildren(...other.map(item => publicationCard(item, 'card decision')));
  fill('published', latest.map(item => button((item.report.target.title || item.articleId) + ' · ' + item.report.windowDays + ' 天', () => {
    reachKey = keyOf(item);
    renderOperations(channel);
    [...byId('published').querySelectorAll('button')].find(option => option.getAttribute('aria-pressed') === 'true')?.focus();
  }, 'secondary')), '暂无已发布内容的数据。');
  [...byId('published').querySelectorAll('button')].forEach((option, index) =>
    option.setAttribute('aria-pressed', String(latest[index] === current)));
  if (!current) {
    const diagnostics = channel === 'wechat' ? snapshot.reach?.reports.filter(item => item.report.target.channelId === channel) ?? [] : [];
    const last = diagnostics.at(-1)?.report;
    fill('reach', last ? [entry('事实', '阅读 ' + (last.target.reads ?? '不知道') + ' · 同类基线 ' + (last.medianReads ?? '不知道')),
      entry('推测', last.hypotheses.join('、') || '暂无'), entry('不知道', last.gaps.join('、') || '暂无')] : [], '暂无复盘数据。');
    return;
  }
  const report = current.report;
  fill('reach', [
    entry(report.target.title || current.articleId, current.publishedOn),
    entry('事实', report.windowDays + ' 天阅读人数 ' + (report.target.readUsers ?? '不知道')
      + ' · 同类基线 ' + (report.medianReadUsers ?? '不知道') + ' · 差值 ' + (report.differenceReadUsers ?? '不知道')),
    entry('推测', '暂无'),
    entry('不知道', report.gaps.join('、') || '暂无'),
  ]);
}

function renderLab(ideas) {
  const open = ideas.filter(idea => idea.convertedProjectId === null);
  fill('ideas', open.map(idea => entry(idea.text, date(idea.createdAt), 'card')), '暂无想法。');
  const lab = defaultAgent('lab');
  byId('lab-summary').textContent = '已转正 ' + (ideas.length - open.length) + ' 个' + (lab ? ' · 想法验证默认用 ' + agents[lab] : '');
}

function renderSettings() {
  const settings = snapshot.settings, policy = snapshot.attention?.policy;
  const local = snapshot.status?.localNode;
  const workspaceForm = byId('workspace-settings'), attentionForm = byId('attention-form');
  workspaceForm.hidden = !settings;
  byId('sources-empty').hidden = Boolean(settings);
  if (settings && workspaceForm.dataset.version !== String(settings.version)) {
    workspaceForm.dataset.version = settings.version;
    byId('roots').value = settings.roots.join('\n');
    byId('reuse-days').value = settings.sessionReuseMaxAgeMs / dayMs;
  }
  if (settings) fill('source-list', settings.roots.map(root => {
    const count = snapshot.discovery?.projects.filter(item => item.workspace.startsWith(root.replace(/\/$/, '') + '/')).length;
    return entry(root, snapshot.discovery?.missingRoots.includes(root) ? '目录不可用' : count == null ? '等待同步' : '已同步 · ' + count + ' 个项目');
  }), '尚未设置项目目录。');
  fill('attention', policy ? [entry('下次汇报', date(policy.nextAt))] : [], '尚未设置汇报节奏。');
  attentionForm.hidden = !projects().some(project => project.state !== 'draft');
  const schedule = snapshot.secretary?.schedule;
  const policyKey = JSON.stringify({ policy: policy ? { ...policy, nextAt: undefined } : null, schedule });
  if (attentionForm.dataset.version !== policyKey) {
    attentionForm.dataset.version = policyKey;
    byId('attention-interval').value = policy ? policy.intervalMs / 60_000 : 60;
    byId('attention-limit').value = policy?.dailyLimit ?? 3;
    byId('attention-decisions').value = policy?.maxDecisionsPerDigest ?? 5;
    byId('attention-zone').value = policy?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    byId('morning-time').value = time(schedule?.morningMinute ?? 510);
    byId('evening-time').value = time(schedule?.eveningMinute ?? 1260);
    byId('quiet-start').value = time(policy?.quietStartMinute);
    byId('quiet-end').value = time(policy?.quietEndMinute);
  }
  const available = projects().filter(project => project.state !== 'draft');
  byId('wechat-setup').hidden = !available.length;
  byId('wechat-empty').hidden = available.length > 0;
  const wechatProject = byId('wechat-project').value;
  projectOptions('wechat-project', available);
  if (wechatProject !== byId('wechat-project').value) byId('wechat-project').onchange();
  const sources = snapshot.discovery?.projects.flatMap(project => project.sources) ?? [];
  const roster = snapshot.agents;
  fill('agent-status', Object.entries(agents).map(([id, name]) => {
    const sessions = sources.filter(source => source.tool === id).reduce((total, source) => total + source.sessions, 0);
    return agentEntry(name, roster?.agents.find(agent => agent.kind === id), sessions);
  }));
  byId('quota-refresh').hidden = !roster;
  renderRoles(roster);
  renderCallLimits(roster);
  renderSkills();
  renderHosts(local);
  renderPublishHosts();
}

function renderPublishHosts() {
  const operations = snapshot.operations, hosts = snapshot.hosts?.hosts.filter(host => host.kind === 'ssh') ?? [];
  if (!operations || !snapshot.hosts) return fill('publish-hosts', [], '发布接口尚未接入。');
  const owned = projects().filter(project => project.departmentStatus?.department === 'operations');
  if (!hosts.length) return fill('publish-hosts', [], '先在下面「基础设施」里加入一台 SSH 主机。');
  fill('publish-hosts', owned.map(project => {
    const row = node('label', undefined, 'role');
    const select = document.createElement('select');
    select.append(new Option('不发布', ''), ...hosts.map(host => new Option(host.label + (host.check?.reachable === false ? '（连不上）' : ''), host.id)));
    select.value = operations.publishHosts.find(item => item.projectId === project.id)?.host ?? '';
    const previous = select.value;
    select.onchange = async () => {
      const session = generation;
      select.disabled = true;
      try {
        snapshot.operations = await post('/v1/operations/publish-host', { projectId: project.id, host: select.value || null });
        if (session === generation) { notice(project.title + (select.value ? ' 的稿件改经 ' + select.selectedOptions[0].text + ' 发布。' : ' 不再发布。')); renderSettings(); }
      } catch (error) {
        if (session === generation) { select.value = previous; notice(error.message, true); }
      } finally { select.disabled = false; }
    };
    row.append(node('span', project.title), select);
    return row;
  }), '运营部还没有项目。');
}

function hostStatus(host) {
  if (!host.check) return node('span', '未检查', 'status');
  return node('span', host.check.reachable ? '在线' : '连不上', 'status ' + (host.check.reachable ? 'ok' : 'down'));
}

function renderHosts(local) {
  const data = snapshot.hosts;
  byId('host-open').hidden = !data;
  const hosts = data?.hosts ?? (local ? [{ id: 'local', kind: 'local', label: '本机', address: local.nodeId, note: '', check: { reachable: true } }] : []);
  fill('machine-status', hosts.map(host => {
    const card = node('div', undefined, 'host');
    const top = node('div', undefined, 'host-top');
    top.append(node('span', host.label, 'host-name'), hostStatus(host));
    card.append(top, node('span', host.kind === 'local' ? '本机 · 自动识别' : 'SSH · ' + host.id, 'host-kind'));
    if (host.address) card.append(node('span', host.address, 'host-line'));
    if (host.check?.detail) card.append(node('span', host.check.detail, 'host-line muted'));
    if (host.kind === 'local' && local) card.append(node('span', local.ready ? local.slots + ' 个执行槽位' : '暂无可用执行槽位', 'host-line muted'));
    if (host.note) card.append(node('span', host.note, 'host-line muted'));
    if (host.kind === 'ssh') {
      if (host.check) {
        const when = new Date(host.check.checkedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        card.append(node('span', when + ' 检查', 'host-line muted'));
      }
      const foot = node('div', undefined, 'host-foot');
      const act = (label, path, done, className = 'link') => {
        const button = node('button', label, className);
        button.type = 'button';
        button.onclick = async () => {
          const session = generation;
          button.disabled = true;
          try {
            snapshot.hosts = await post(path, { alias: host.id });
            if (session === generation) { notice(done); renderSettings(); }
          } catch (error) { if (session === generation) notice(error.message, true); }
          finally { button.disabled = false; }
        };
        return button;
      };
      foot.append(act('重新检查', '/v1/hosts/check', host.label + ' 已检查。'), act('移除', '/v1/hosts/remove', host.label + ' 已移除。', 'link danger'));
      card.append(foot);
    }
    return card;
  }), '暂无机器数据。');
}

function openHostDialog() {
  const candidates = snapshot.hosts?.candidates ?? [];
  const select = byId('host-alias');
  select.replaceChildren(new Option('选择 ssh 配置里的主机', ''), ...candidates.map(item => new Option(item.alias + (item.address && item.address !== item.alias ? '（' + item.address + '）' : ''), item.alias)),
    new Option('其他别名…', '__custom'));
  select.onchange = () => {
    byId('host-custom-label').hidden = select.value !== '__custom';
    byId('host-custom').required = select.value === '__custom';
  };
  select.onchange();
  byId('host-dialog').showModal();
}
byId('host-open').onclick = openHostDialog;
byId('host-cancel').onclick = () => { byId('host-add').reset(); byId('host-dialog').close(); };

function quotaSummary(agent) {
  if (!agent?.available) return '本机未找到';
  if (!agent.quotaSupported) return '不显示额度';
  if (!agent.quota) return '额度读取中';
  const windows = agent.quota.windows.map(window => window.label + ' ' + Math.round(window.usedPercent) + '%').join(' · ');
  return (agent.quota.blocked ? agent.quota.blocked + ' · ' : '') + windows;
}

function agentEntry(name, agent, sessions) {
  const item = node('div', undefined, 'entry');
  item.append(node('h3', name));
  const facts = [];
  if (agent) facts.push(agent.available ? '本机已找到' : '本机未找到可执行文件');
  if (sessions) facts.push(sessions + ' 个已发现的会话');
  if (agent?.available && !agent.quotaSupported) facts.push('不显示额度');
  else if (agent?.available && !agent.quota) facts.push(agent.refreshing ? '正在读取额度…' : '暂无额度数据');
  else if (agent?.quota) facts.push('额度读取于 ' + new Date(agent.quota.observedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
  if (!agent) facts.push('暂无额度数据');
  item.append(node('p', facts.join(' · '), 'muted'));
  if (agent?.quota?.blocked) item.append(node('p', '现在不能用：' + agent.quota.blocked, 'agent-warn'));
  for (const window of agent?.quota?.windows ?? []) {
    const row = node('div', undefined, 'quota');
    const bar = node('div', undefined, 'quota-bar' + (window.usedPercent >= 80 ? ' high' : ''));
    const fillBar = node('span');
    fillBar.style.width = Math.min(100, window.usedPercent) + '%';
    bar.append(fillBar);
    bar.setAttribute('role', 'meter');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(Math.round(window.usedPercent)));
    bar.setAttribute('aria-label', name + ' ' + window.label + '已用');
    row.append(node('span', window.label), bar,
      node('span', '已用 ' + Math.round(window.usedPercent) + '%' + (window.resetsAt ? ' · ' + window.resetsAt + ' 重置' : ''), 'muted'));
    item.append(row);
  }
  return item;
}

function renderRoles(roster) {
  if (!roster) return fill('agent-roles', [], 'Agent 设置接口尚未接入。');
  const groups = [['秘书', roster.roles.filter(role => role.department === null)],
    ...Object.entries(departments).map(([id, name]) => [name, roster.roles.filter(role => role.department === id)])];
  fill('agent-roles', groups.filter(([, roles]) => roles.length).map(([name, roles]) => {
    const group = node('div', undefined, 'role-group');
    group.append(node('h3', name));
    for (const role of roles) {
      const row = node('label', undefined, 'role');
      const select = document.createElement('select');
      for (const kind of role.supported) {
        const agent = roster.agents.find(item => item.kind === kind);
        const option = new Option(agents[kind] + (agent && !agent.available ? '（本机未找到）' : ''), kind);
        option.disabled = !!agent && !agent.available && kind !== role.agent;
        select.append(option);
      }
      select.value = role.agent;
      select.onchange = async () => {
        const session = generation;
        select.disabled = true;
        try {
          snapshot.agents = await post('/v1/agents/assignments', { role: role.role, agent: select.value });
          if (session !== generation) return;
          notice(name + '的「' + role.label + '」改用 ' + agents[select.value] + '。');
          renderSettings();
        } catch (error) {
          if (session === generation) { select.value = role.agent; notice(error.message, true); }
        } finally { select.disabled = false; }
      };
      const label = node('span', role.label);
      if (!role.wired) label.append(node('span', '想法验证上线后生效', 'role-note'));
      row.append(label, select);
      group.append(row);
    }
    return group;
  }), '暂无可配置的步骤。');
}

const callDepartmentNames = { secretary: '秘书', engineering: '研发部', operations: '运营部' };

function renderCallLimits(roster) {
  if (!roster?.callLimits) return fill('call-limits', [], '调用上限尚未接入。');
  fill('call-limits', roster.callLimits.map(item => {
    const row = node('label', undefined, 'role');
    const label = node('span', callDepartmentNames[item.department]);
    label.append(node('span', '今天已调用 ' + item.usedToday + ' 次', 'role-note'));
    const input = document.createElement('input');
    input.type = 'number'; input.min = '0'; input.step = '1'; input.placeholder = '不限';
    input.value = item.dailyLimit ?? '';
    input.onchange = async () => {
      const session = generation;
      const value = input.value.trim();
      if (value !== '' && !/^\d+$/.test(value)) { input.value = item.dailyLimit ?? ''; return notice('上限要填 0 或正整数。', true); }
      input.disabled = true;
      try {
        snapshot.agents = await post('/v1/agents/call-limits', { department: item.department, dailyLimit: value === '' ? null : Number(value) });
        if (session === generation) {
          notice(callDepartmentNames[item.department] + (value === '' ? '每天调用不再设上限。' : '每天最多调用 ' + value + ' 次。'));
          renderSettings();
        }
      } catch (error) {
        if (session === generation) { input.value = item.dailyLimit ?? ''; notice(error.message, true); }
      } finally { input.disabled = false; }
    };
    row.append(label, input);
    return row;
  }), '暂无部门。');
}

function renderSkills() {
  const catalog = snapshot.skills;
  byId('skills-rescan').hidden = !catalog;
  if (!catalog) return fill('skill-list', [], 'Skills 扫描尚未接入。');
  byId('skills-dir').textContent = catalog.directory;
  fill('skill-list', catalog.skills.map(skill => {
    const entry = node('div', undefined, 'entry');
    entry.append(node('h3', skill.name));
    if (skill.description) entry.append(node('p', skill.description.length > 160 ? skill.description.slice(0, 160) + '…' : skill.description, 'skill-desc'));
    if (skill.problem) entry.append(node('p', skill.problem, 'agent-warn'));
    return entry;
  }), '这个目录里还没有 skill。');
}

byId('skills-rescan').onclick = async () => {
  const session = generation, button = byId('skills-rescan');
  button.disabled = true;
  try {
    snapshot.skills = await request('/v1/skills');
    if (session === generation) renderSettings();
  } catch (error) {
    if (session === generation) notice(error.message, true);
  } finally { button.disabled = false; }
};

byId('quota-refresh').onclick = async () => {
  const session = generation, refreshButton = byId('quota-refresh');
  refreshButton.disabled = true;
  refreshButton.textContent = '正在读取…';
  try {
    snapshot.agents = await post('/v1/agents/quota-refresh', {});
    if (session === generation) renderSettings();
  } catch (error) {
    if (session === generation) notice(error.message, true);
  } finally {
    refreshButton.disabled = false;
    refreshButton.textContent = '刷新额度';
  }
};

function bindForm(id, submit) {
  byId(id).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget, submitButton = form.querySelector('button');
    const session = generation;
    submitButton.disabled = true;
    try { await submit(form, session); }
    catch (error) { if (session === generation) notice(error.message, true); }
    finally { submitButton.disabled = false; }
  });
}

byId('engineering-mode').onchange = () => {
  const bounded = byId('engineering-mode').value === 'bounded';
  byId('engineering-bounds').hidden = !bounded;
  byId('engineering-check').required = bounded;
  byId('engineering-attempts').disabled = !bounded;
  byId('engineering-hours').disabled = !bounded;
};
byId('engineering-mode').onchange();

bindForm('engineering-setup', async (_form, session) => {
  const check = byId('engineering-check').value.trim();
  const bounded = byId('engineering-mode').value === 'bounded';
  const scope = { projectId: byId('engineering-project').value, goal: byId('engineering-goal').value.trim(),
    ...(check ? { check } : {}), ...(bounded ? { continuation: {
      maxAttempts: byId('engineering-attempts').valueAsNumber,
      expiresAt: Date.now() + byId('engineering-hours').valueAsNumber * 3_600_000,
    } } : {}) };
  await post('/v1/engineering/scope', scope);
  if (session !== generation) return;
  await refreshTask;
  if (session !== generation) return;
  await refresh();
  if (session !== generation) return;
  location.hash = '#/secretary';
  notice('已生成工程执行确认卡，请核对目标、验收和授权范围。');
});

byId('article-link-cancel').onclick = () => byId('article-link-dialog').close();
byId('article-link-dialog').addEventListener('close', () => { articleDraft = undefined; });
bindForm('article-link-form', async () => {
  const draft = articleDraft;
  if (!draft) return;
  const accountId = byId('article-account').value.trim(), articleId = byId('article-id').value.trim();
  const publishedAt = draft.publicArticle?.publishedAt ?? new Date(byId('article-published-at').value).getTime();
  if (!Number.isSafeInteger(publishedAt) || publishedAt > Date.now()) throw new Error('请填写已经发生的发布时间。');
  const publicUrl = byId('article-url').value.trim();
  const note = byId('article-note').value.trim();
  const payload = { projectId: draft.projectId, draftId: draft.draftId, accountId, articleId, publishedAt,
    cohort: byId('article-cohort').value.trim(), windowPolicy: draft.publicArticle?.windowPolicy
      ?? (draft.publicArticle?.legacyAssociation ? 'elapsed' : 'calendar'), evidence: {
      kind: 'manual', reference: 'owner-confirmation:' + crypto.randomUUID(), receipt: {
        accountId, articleId, publishedAt, mediaId: draft.mediaId, note, ...(publicUrl ? { publicUrl } : {}),
      },
    } };
  byId('article-link-dialog').close();
  approve('确认这篇文章已在公众号公开发布，并记录人工核实依据？',
    () => post('/v1/operations/article', payload),
    '公众号：' + accountId + '\n文章：' + articleId + '\n发布时间：' + date(publishedAt)
      + '\n分组：' + payload.cohort + '\n依据：' + note + (publicUrl ? '\n链接：' + publicUrl : ''));
});

bindForm('host-add', async (form, session) => {
  const alias = (byId('host-alias').value === '__custom' ? byId('host-custom').value : byId('host-alias').value).trim();
  await post('/v1/hosts', { alias, label: byId('host-label').value, note: byId('host-note').value });
  const checked = await post('/v1/hosts/check', { alias });
  if (session !== generation) return;
  snapshot.hosts = checked;
  form.reset();
  byId('host-dialog').close();
  const host = checked.hosts.find(item => item.id === alias);
  notice((host?.label ?? alias) + (host?.check?.reachable ? ' 已添加，可以连接。' : ' 已添加，但现在连不上：' + (host?.check?.detail ?? '')), !host?.check?.reachable);
  renderSettings();
});

async function connect(credential) {
  token = credential;
  generation++;
  try {
    await refresh();
    if (!failed) notice();
    return !byId('workspace').hidden;
  } catch (error) {
    token = '';
    notice(error.message, true);
    byId('token').focus();
    return false;
  }
}

bindForm('connect', async () => {
  const credential = byId('token').value.trim();
  byId('token').value = '';
  await connect(credential);
});

bindForm('secretary-form', async (form, session) => {
  const text = byId('secretary-text').value.trim();
  if (!text) return;
  const result = await post('/v1/secretary/messages', { text });
  if (session !== generation) return;
  form.reset();
  snapshot.secretaryChat = { messages: result.messages };
  render();
});

bindForm('idea-form', async (form, session) => {
  const text = byId('idea').value.trim();
  if (!text) throw new Error('请输入想法。');
  const ideaId = crypto.randomUUID();
  const result = await post('/v1/commands', { type: 'CaptureIdea', version: 1, commandId: ideaId, projectId: 'idea-' + ideaId, payload: { ideaId, text } });
  if (session !== generation) return;
  if (result.verdict !== 'allow') throw new Error(result.reason);
  form.reset();
  notice('想法已记下。');
  await refreshTask;
  if (session === generation) await refresh();
});

bindForm('workspace-settings', async () => {
  const roots = byId('roots').value.split('\n').map(path => path.trim()).filter(Boolean);
  const days = byId('reuse-days').valueAsNumber;
  const expectedVersion = Number(byId('workspace-settings').dataset.version);
  if (roots.length > 16 || roots.some(path => !path.startsWith('/'))) throw new Error('最多填写 16 个绝对路径。');
  approve('保存项目目录和会话续接窗口？', () => updateWorkspace('/v1/workspace-settings', {
    expectedVersion, roots, sessionReuseMaxAgeMs: Math.round(days * dayMs),
  }));
});

bindForm('attention-form', async () => {
  const project = projects().find(project => project.state !== 'draft');
  if (!project) return;
  const start = byId('quiet-start').value, end = byId('quiet-end').value;
  if (Boolean(start) !== Boolean(end)) throw new Error('请同时填写免打扰开始和结束时间。');
  const morningMinute = minute(byId('morning-time').value), eveningMinute = minute(byId('evening-time').value);
  if (morningMinute >= eveningMinute) throw new Error(reasons.invalid_secretary_schedule);
  const payload = {
    secretary: { morningMinute, eveningMinute },
    intervalMs: Math.round(byId('attention-interval').valueAsNumber * 60_000),
    dailyLimit: byId('attention-limit').valueAsNumber, maxDecisionsPerDigest: byId('attention-decisions').valueAsNumber,
    timeZone: byId('attention-zone').value.trim(), quietHours: start ? { startMinute: minute(start), endMinute: minute(end) } : undefined,
  };
  approve('保存汇报节奏和免打扰设置？', () => post('/v1/commands', {
    type: 'ConfigureOwnerAttention', version: 1, commandId: crypto.randomUUID(), projectId: project.id, expectedVersion: project.version, payload,
  }));
});

byId('wechat-project').onchange = () => {
  byId('wechat-account').value = '';
  byId('wechat-secret').value = '';
};

bindForm('wechat-setup', async () => {
  const project = projects().find(project => project.id === byId('wechat-project').value);
  if (!project) return;
  const accountId = byId('wechat-account').value.trim(), accessToken = byId('wechat-secret').value.trim();
  byId('wechat-secret').value = '';
  approve('授权「' + project.title + '」只读接入公众号 ' + accountId + '？', () => post('/v1/wechat/setup', {
    projectId: project.id, expectedVersion: project.version, accountId, accessToken,
  }));
});

byId('approval').addEventListener('close', async event => {
  const apply = proposal;
  proposal = undefined;
  byId('approval-summary').textContent = '';
  byId('approval-preview').textContent = '';
  byId('approval-preview').hidden = true;
  if (event.currentTarget.returnValue !== 'apply' || !apply || !token) return;
  const session = generation;
  try {
    const decision = await apply();
    if (session !== generation) return;
    if (decision?.verdict && decision.verdict !== 'allow') throw new Error(reasons[decision.reason] || decision.reason);
    notice('已执行确认的动作。');
    // Let any poll that began before this write finish before fetching the new state.
    await refreshTask;
    if (session === generation) await refresh();
  } catch (error) { if (session === generation) notice(error.message, true); }
});

byId('disconnect').onclick = () => {
  generation++;
  token = ''; proposal = undefined; refreshTask = undefined; snapshot = {}; reachKey = undefined; articleDraft = undefined; failed = false;
  clearTimeout(chatPoll);
  chatPoll = undefined;
  ownText.clear();
  reviewNotes.clear();
  discoveryTask = undefined; discoveryCheckedAt = null; discoveryError = ''; discoveryStatus();
  for (const dialog of document.querySelectorAll('dialog[open]')) { dialog.returnValue = 'cancel'; dialog.close(); }
  byId('workspace').hidden = true;
  byId('connect').hidden = false;
  for (const form of document.querySelectorAll('#workspace form')) { form.reset(); delete form.dataset.version; }
  for (const id of ['team-list', 'employee-title', 'employee-description', 'employee-jobs', 'assignment-project', 'dev-team-jobs', 'secretary-feed', 'secretary-memory', 'notification-deliveries', 'topic-pool', 'today', 'running', 'projects', 'idle-list', 'quiet-list', 'dev-summary', 'dev-rules', 'engineering-deliveries', 'engineering-project', 'ops-work', 'ops-publications', 'article-link-draft', 'channels',
    'ops-pending', 'fixture-pending', 'published', 'reach', 'article-windows', 'ideas', 'source-list', 'attention', 'agent-status', 'agent-roles', 'call-limits', 'machine-status', 'publish-hosts',
    'wechat-project', 'lab-summary', 'page-subtitle', 'page-title', 'session-note', 'idle-summary', 'quiet-summary', 'approval-summary']) byId(id).replaceChildren();
  byId('command').value = '';
  for (const id of ['roots', 'reuse-days', 'attention-interval', 'attention-limit', 'attention-decisions', 'attention-zone', 'quiet-start', 'quiet-end', 'morning-time', 'evening-time']) byId(id).value = '';
  byId('engineering-mode').onchange();
  byId('engineering-setup-panel').open = false;
  byId('article-link-form').reset();
  for (const page of ['secretary', 'dev', 'ops', 'lab']) count(page, null);
  notice('已断开连接。');
  byId('token').focus();
};

byId('copy-command').onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId('command').value);
    byId('copy-command').textContent = '已复制';
  } catch {
    byId('command').select();
    byId('copy-command').textContent = '已选中，请手动复制';
  }
};

byId('retry').onclick = () => refresh();
window.addEventListener('hashchange', () => {
  if (!token || byId('workspace').hidden) return;
  const shown = byId('page-title').dataset.page;
  render();
  const { page } = selectRoute();
  // Moving to another page puts focus on its title for screen readers; switching settings tabs keeps it on the tab.
  if (page !== shown) byId('page-title').focus();
  if (['dev', 'settings'].includes(page)) void refreshDiscovery();
});
window.addEventListener('focus', () => { if (!byId('workspace').hidden) void refresh(); });
setInterval(() => { if (!byId('workspace').hidden) void refresh(); }, 30_000);

// The native webview injects this value into the loopback document at launch.
const desktopCredential = globalThis.__PERPETUA_DESKTOP_TOKEN__;
delete globalThis.__PERPETUA_DESKTOP_TOKEN__;
if (typeof desktopCredential === 'string' && /^[a-f0-9]{64}$/.test(desktopCredential)) {
  void connect(desktopCredential).then(connected => {
    if (connected) document.title = 'Perpetua · 工作台已连接';
  });
}
