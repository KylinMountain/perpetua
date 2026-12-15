const byId = id => document.getElementById(id);
const names = { discussions:'战略委员会', secretary: '秘书', employees: '员工', dev: '研发部', ops: '内容创作', business: '运营部', lab: '实验室', settings: '设置', article: '看稿', topics: '选题', project: '项目', tickets: '工单', board: '工单', history: '工单历史' };
const settingsTabs = ['projects', 'content', 'lab', 'team', 'attention', 'agents', 'skills', 'hosts', 'channels', 'voice', 'connection'];
const channels = {
  wechat: { title: '公众号', available: true }, bilibili: { title: 'B 站' },
  minigame: { title: '微信小游戏' }, douyin: { title: '抖音' },
};
const departments = { secretary: '秘书', engineering: '研发部', operations: '内容创作部', lab: '实验室', business: '运营部' };
// The 工单 board's cards and filters; render() reads it on every page, for the sidebar count.
function newBoard() {
  return { at: 0, updated: 0, cards: null, loading: false, error: false, project: '', department: '', status: '' };
}
let boardState = newBoard();
let ticketHistoryState;
const memberRoles = { secretary: ['秘书', 'secretary'], product: ['产品负责人', 'secretary'], business_lead: ['商业负责人', 'secretary'],
  product_operator: ['产品运营', 'business'], engineer: ['研发工程师', 'engineering'], qa: ['QA', 'engineering'],
  editor: ['内容编辑', 'operations'], reviewer: ['内容审稿人', 'operations'], channel_operator: ['渠道运营', 'operations'], researcher: ['研究／探索员', 'lab'] };
const memberStatuses = { active: '在岗', suspended: '已停用', retired: '已离职' };
const directives = { choose: '选择方案', continue: '继续推进', pause: '暂停', stop: '不再推进', handover: '转交部门' };
const reportKinds = { accepted: '员工已接单', review: '待你评审', decision: '需要你决定', stalled: '推进停滞', risk: '风险', blocked: '遇到阻塞', result: '进展' };
const agents = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' };
const actions = { PauseProject: '暂停项目', ResumeProject: '恢复项目', SetBudget: '设置项目预算', UpdatePriority: '调整项目优先级' };
const reasons = {
  discussion_target_changed:'接收项目或授权已变化，请刷新后重新确认。',
  discussion_ticket_conflict:'这轮讨论已生成此类工单，请查看已关联的工单。',
  design_discussion_only:'讨论不能直接执行任务，请确认后转为工单。',
  workshop_round_limit:'公开回应轮次已用完，请收尾或在纪要后继续讨论。',
  plan_changed:'方案已有新版或尚未通过复核，请刷新后核对。',
  lesson_changed:'这条经验已变化，请刷新后核对。',
  design_invalid_seat:'只能点名本场的讨论者。',
  design_dispatch_failed:'未能登记工单，请核对接收项目和负责人。',
  design_duplicate_member:'参会人不能重复。',
  design_member_unavailable:'参会人已不可用，请重新选人。',
  design_member_changed:'参会人或使用的工具有变化，请重新打开并选择。',
  design_no_executor:'需要在团队中指定可接单的研发工程师。',
  design_changed:'方案或项目状态已变化，请刷新后核对。',
  design_project_unavailable:'项目未启用或负责人不可用，请核对项目状态。',
  design_missing_engineer:'缺少可用的研发工程师，请在团队设置中指定。',
  design_missing_editor:'缺少可用的内容编辑，请在团队设置中指定。',
  design_missing_qa:'缺少独立 QA，请在团队设置中指定。',
  design_missing_researcher:'缺少独立研究员，请在团队设置中指定。',
  design_agent_unavailable:'参与者的执行工具不可用，请检查工具配置。',
  design_source_conflict:'此请求已经登记，不能覆盖原问题。',
  unsupported_ticket: '目前只支持删除本机单独生成、未对外上传、没有多版目录的稿单。',
  draft_not_terminal: '稿单还有运行中或待核对的执行，不能删除。',
  external_effects_present: '稿单已经尝试过对外上传，请先保留记录；不会删除平台内容。',
  unsafe_draft_directory: '无法验证这是稿单独占的受管目录，没有移动文件。',
  shared_draft_directory: '这个目录还被其他稿单或会话使用，不能一起删除。',
  confirmation_changed: '文件或工单状态变了，请重新核对后确认。',
  ticket_already_archived: '这张稿单已移入恢复区。',
  unsafe_quarantine_directory: '恢复区路径不安全，未移动稿件。',
  archive_path_changed: '原目录或恢复路径已变化，操作需要核对。',
  archive_move_failed: '未确认文件已移入恢复区。请先核对原目录，不能当作已删除。',
  draft_rewrite_busy: '原来的写稿、审稿或同步还在处理。等它结束后再重写。',
  draft_rewrite_unavailable: '当前稿单状态不支持重写，请刷新后核对。',
  draft_already_public: '这篇已公开发表，不能重写覆盖原稿单。',
  draft_upload_unknown: '上次上传的结果还未核实，先核对草稿箱。',
  draft_rewrite_no_source: '没有可用的原始材料，无法从头重写。',
  draft_write_retry_state_changed: '稿单状态或材料已变化；没有提交重试。请核对当前状态。',
  idea_not_closable: '这项研究还在执行，或已经收尾。打开最新状态再看。',
  draft_not_confirmable_for_publication: '目前无法确认这篇稿件已发表。请检查是否已进草稿箱，以及是否还有改稿或上传正在处理。',
  active_secretary_required_for_charter: '秘书不在岗，先在团队设置里恢复秘书，再选一次文件夹。',
  employee_inactive: '该成员已停用，请选择在岗成员。', employee_version_conflict: '成员档案已变化，请重新打开后再操作。',
  employee_suspended: '该成员已停用，请选择在岗成员。', employee_retired: '该成员已经离职。',
  employee_profile_conflict: '成员档案版本或岗位配置已变化。请重新打开档案；调整岗位前先处理对应的默认收单设置。',
  team_default_conflict: '默认收单设置已变化，或所选成员不能接收该岗位任务。请读取当前设置后重试。',
  work_request_assignment_version_conflict: '工单牵头责任已变化，请读取当前工单后再移交。',
  work_request_execution_requires_reconciliation: '仍有已接单、运行中或未知的执行；确认安全退出后才能移交。',
  work_request_transfer_requires_acceptance: '申请尚未接受，先由秘书完成接受或撤销；此处不替新成员接受旧申请。',
  work_request_specialized_handoff_required: '这个工单由研发、内容或探索流程承接，请通过秘书处理对应流程的交接。',
  work_request_authorization_changed: '原项目权限或目标已变化，请先由秘书核对有效授权。',
  work_request_recipient_unchanged: '所选目标仍会交给原牵头人，请明确选择另一位适岗成员。',
  employee_has_pending_work: '成员已停用；仍有在办工作或项目责任，安全交接完成后才能离职。',
  role_disabled: '该岗位已停止默认收单，请在团队设置中调整。', recipient_ambiguous: '有多位符合岗位的成员，请明确选择一位。',
  artifact_version_changed: '交付产物已变化，请刷新后再交接。', draft_version_changed: '稿件已变化，请重新打开受检版本后委托审稿。',
  authorized_lab_project_required: '请先通过秘书建立已授权的实验室项目，再设置研究预算。',
  idea_version_conflict: '想法已变化，请打开最新版本再操作。', idea_report_version_conflict: '研究结论已变化，请打开最新报告再决定。',
  idea_execution_requires_reconciliation: '原执行尚未核对退出，请先完成执行核对。', idea_review_not_due: '尚未到约定复查时间。',
  no_new_evidence: '暂未发现新的证据，保留暂存状态。', lab_policy_version_conflict: '实验室预算已变化，请重新选择项目加载当前设置。',
  exploration_deadline_expired: '原探索授权已到期，需要明确新的范围和期限。',
  delivery_resume_conflict: '工单或项目已变化，请刷新并核对当前状态。',
  select_one_project: '请指定一个项目', project_unavailable: '项目不可用', action_unspecified: '动作待明确',
  publication_not_approvable: '这条发布申请已失效，请刷新后查看。',
  invalid_command: '输入不符合要求。', version_conflict: '资料已更新，请刷新后重试。',
  review_material_rejected: '审稿材料未通过检查，详情里有具体文件和下一步。',
  source_report_not_current: '汇报已更新或已有决定，请刷新后查看。',
  workspace_version_conflict:'项目目录设置已变化，请读取当前设置后再操作。',
  workspace_in_use:'项目仍有在途或待核对的执行，处理完成后才能切换目录。',
  workspace_execution_unknown:'原执行尚未核对，暂时不能迁移目录。',
  workspace_has_pending_execution:'项目仍有在途或待核对的执行，确认停止后才能切换目录。',
  workspace_migration_required:'已经有文件夹了，用「换文件夹」搬过去。',
  workspace_migration_evidence_mismatch:'新目录的材料与原目录不一致，请先核对迁移结果。',
  workspace_migration_destination_conflict:'目标文件夹有同名但内容或类型不同的项目，请先核对冲突文件。',
  workspace_migration_unsafe_entry:'原文件夹包含链接或特殊文件，暂时无法安全复制。',

  workspace_migration_overlap:'新旧目录不能互相包含，请选择独立的目标目录。',
  workspace_ownership_conflict:'这个文件夹已经被别的项目用了，换一个。',
  unsafe_workspace_root:'这个文件夹把 Perpetua 自己的数据也包进去了，换一个。',
  project_already_exists:'已经有同名项目了。',
  code_workspace_path_required:'代码项目需要填写已有项目目录。',
  invalid_workspace_path:'请填写完整目录路径，不使用上级目录跳转。',
  workspace_unavailable:'目录暂时不可读取，已有记录仍保留。',
  workspace_not_found:'没有找到对应的工作区记录。',
  artifact_not_found:'没有找到这份材料的记录。',session_not_found:'没有找到这段会话的记录。',
  artifact_changed:'材料内容已变化，不能将它作为原版本打开。',
  artifact_digest_mismatch:'材料内容与已保存的摘要不符，请先核对原版本。',
  artifact_unavailable:'材料暂时不可读取，原记录仍保留。',
  session_operation_conflict:'这段会话的执行已变化，请重新打开会话，核对当前执行后再操作。',
  session_operation_mismatch:'这次执行与已打开的会话不符，请重新打开当前会话后核对。',
  session_receipt_conflict:'这次执行已有不同的核对记录，请重新打开会话查看。',
  session_not_pending_reconciliation:'这次执行目前不需要停止核对，请读取最新会话记录。',
  session_reconciliation_required:'原执行仍需核对停止后，才能继续使用这段会话。',
  report_decision_expired: '决定已过期，请刷新后查看。',
  project_stopped: '项目已停止，需通过「继续推进」重新开启。',
  invalid_secretary_schedule: '早报时间须早于日报时间。',
  department_unchanged: '项目已归属该部门。',
  skill_not_installed: '本机没有这个 skill，或它的 SKILL.md 不完整。', host_not_found: '这台主机不在基础设施里，请刷新后再选。', invalid_host: 'SSH 别名只能用字母、数字和 ._-，且不能以 - 开头。',
  owner_message_not_confirmable: '这条决定已失效，请刷新后查看。',
  secretary_action_unavailable: '这条提案已失效，请查看最新状态。',
  notification_not_retryable: '这条通知已在投递或不能重试，请刷新后查看。',
  wechat_reader_busy: '正在读取公众号数据，请稍后重试。',
  wechat_app_id_required: '请填写发布主机上配置的公众号 AppID。',
  wechat_publish_host_required: '请先为项目选择公众号发布主机。',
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
  ['lab', '实验室', '/v1/lab'],
  ['workspaces','项目目录','/v1/workspaces'],
  ['messages', '消息', '/v1/owner-messages', 'messages'], ['ideas', '想法', '/v1/ideas'],
  ['reach', '发布数据', '/v1/publication-reach', 'reports'], ['wechatReach', '公众号复盘', '/v1/wechat/reach', 'reports'],
  ['settings', '项目来源', '/v1/workspace-settings'], ['ownerTitle', '称呼', '/v1/owner-title'], ['agents', 'Agent', '/v1/agents'], ['skills', 'Skills', '/v1/skills'], ['hosts', '基础设施', '/v1/hosts'], ['imChannels', '飞书', '/v1/channels'], ['voice', '语音', '/v1/voice'], ['operations', '内容创作部', '/v1/operations'], ['topicRounds', '选题', '/v1/topic-rounds'],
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
let discoveryTask, discoveryCheckedAt = null, discoveryError = '';
let token = '', generation = 0, snapshot = {}, refreshTask, proposal, reachKey, failed = false;
let runtimeStatusUnavailable = false, secretaryReadUnavailable = false;
let teamProfileId, teamRenderKey, teamRosterKey, employeeProfileEdit, labDetail, labDetailTask, labRequestedId, labCapture, employeeMemoryKey;
let workspaceFormSnapshot, workspaceEditing=null;
const employeeMemories = new Map();
const employeeMemoryRequests = new Map();

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

// The secretary writes light Markdown. It is rendered as DOM nodes, never as HTML, so report text cannot inject markup.
function inline(parent, text, authored = false) {
  for (const part of text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (!part) continue;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const text = part.slice(2, -2);
      const bold = node('strong', authored ? text : undefined);
      if (!authored) ticketLinks(bold, text);
      parent.append(bold);
    } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const text = part.slice(1, -1);
      const code = node('code');
      code.append(!authored && ticketKeyPattern.test(text) ? ticketLink(text) : document.createTextNode(text));
      parent.append(code);
    } else if (authored) parent.append(document.createTextNode(part));
    else ticketLinks(parent, reasonWords(part));
  }
  return parent;
}

// Ticket keys in the secretary's and departments' words open the ticket.
const ticketKeyPattern = /^[A-Z]{2,5}-\d{5,}$/;
function ticketLinks(parent, text) {
  for (const part of text.split(/(?<![A-Za-z0-9-])([A-Z]{2,5}-\d{5,})(?![0-9])/)) {
    if (!part) continue;
    if (ticketKeyPattern.test(part)) parent.append(ticketLink(part));
    else parent.append(document.createTextNode(part));
  }
}
function ticketLink(key, text = key) {
  const link = node('a', text, 'ticket-key');
  link.href = '#/tickets/' + key;
  return link;
}

// A click on an existing ticket reference is a point read, not a new turn in the secretary's queue.
const quickTicketStatus = byId('ticket-status-dialog');
let quickTicketRead, quickTicketFocus;
async function readTicketStatus(key) {
  if (!token || !ticketKeyPattern.test(key)) return;
  quickTicketRead?.abort();
  const controller = new AbortController(), session = generation;
  quickTicketRead = controller;
  const title = byId('ticket-status-title'), result = byId('ticket-status-result');
  title.textContent = key + ' · 工单进展';
  result.textContent = '正在查看…';
  byId('ticket-status-retry').onclick = () => void readTicketStatus(key);
  if (!quickTicketStatus.open) quickTicketStatus.showModal();
  const current = () => quickTicketStatus.open && quickTicketRead === controller && !controller.signal.aborted && session === generation;
  try {
    const work = await request('/v1/tickets/' + encodeURIComponent(key) + '/status', { signal: controller.signal });
    if (!current()) return;
    title.textContent = key + ' · ' + work.title;
    result.replaceChildren(statusChip(work) ?? document.createTextNode('暂未读到工单状态。'));
  } catch (error) {
    if (current()) result.textContent = error.code === 'ticket_not_found' ? '找不到这张工单。' : '暂时读不到进展，请刷新再试。';
  }
}
quickTicketStatus.addEventListener('close', () => {
  if (quickTicketStatus.open) return;
  quickTicketRead?.abort();
  // Polling can replace the message bubble while the dialog is open. Restore a usable keyboard focus then too.
  if (token && selectRoute().page === 'secretary' && quickTicketFocus && !quickTicketFocus.isConnected)
    byId('secretary-text').focus({ preventScroll:true });
  quickTicketFocus = undefined;
});

function addTicketStatusActions(content) {
  const seen = new Set();
  for (const link of content.querySelectorAll('a.ticket-key')) {
    const key = link.getAttribute('href')?.slice('#/tickets/'.length);
    if (!key || !ticketKeyPattern.test(key) || seen.has(key)) continue;
    seen.add(key);
    const check = button('查进展', () => {
      quickTicketFocus = check;
      void readTicketStatus(key);
    }, 'secondary small ticket-status-action');
    check.setAttribute('aria-label', '查工单 ' + key + ' 的进展');
    const anchor = link.parentElement.localName === 'code' ? link.parentElement : link;
    anchor.after(check);
  }
}

// An article is the writer's text and is shown as written; only operational messages get their tool errors
// and reason codes turned into plain words.
function markdown(text, className, images, authored = false) {
  const root = node('div', undefined, 'markdown' + (className ? ' ' + className : ''));
  let list = null;
  let item = null;
  let paragraph = null;
  const close = () => { list = null; item = null; paragraph = null; };
  const words = (parent, value) => inline(parent, value, authored);
  const lines = (authored ? String(text ?? '') : commandFailure(String(text ?? ''))).split('\n');
  // Splits a table row on pipes that are neither escaped (\\|) nor inside `code`; outer pipes are optional.
  const cells = row => {
    const out = [''];
    let code = false;
    for (let at = 0; at < row.length; at++) {
      const char = row[at];
      if (char === '\\' && row[at + 1] === '|') { out[out.length - 1] += '|'; at++; continue; }
      if (char === '`') code = !code;
      if (char === '|' && !code) { out.push(''); continue; }
      out[out.length - 1] += char;
    }
    if (/^\s*\|/.test(row)) out.shift();
    if (/\|\s*$/.test(row) && out.length > 1 && !out.at(-1).trim()) out.pop();
    return out.map(cell => cell.trim());
  };
  const tableRow = line => /\|/.test(line) && cells(line).length > 1;
  const separator = line => /\|/.test(line ?? '') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line ?? '');
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const line = raw.trimEnd();
    if (!line.trim()) { close(); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { close(); root.append(node('hr')); continue; }
    if (tableRow(line) && separator(lines[index + 1])) {
      // A Markdown table, such as a reviewer's per-section table; it scrolls sideways instead of squeezing the page.
      close();
      const table = node('table');
      const head = node('tr');
      for (const cell of cells(line)) head.append(words(node('th'), cell));
      table.append(node('thead'), node('tbody'));
      table.tHead.append(head);
      for (index += 2; index < lines.length && lines[index].trim() && tableRow(lines[index]); index++) {
        const row = node('tr');
        for (const cell of cells(lines[index])) row.append(words(node('td'), cell));
        table.tBodies[0].append(row);
      }
      index--;
      const wrap = node('div', undefined, 'markdown-table');
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    const picture = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(line.trim());
    if (picture) {
      // Pictures come only as data the daemon read from the draft folder; nothing is loaded from the address itself.
      close();
      const figure = node('figure', undefined, 'markdown-figure');
      if (images?.[picture[2]]) { const image = node('img'); image.src = images[picture[2]]; image.alt = picture[1]; image.loading = 'lazy'; figure.append(image); }
      if (picture[1]) figure.append(node('figcaption', picture[1]));
      root.append(figure);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*•–—]|\d+[.)、])\s+(.*)$/.exec(line);
    if (heading) { close(); const title = words(node('p', undefined, 'markdown-heading'), heading[2]); title.dataset.level = String(heading[1].length); root.append(title); continue; }
    if (bullet) {
      const ordered = /^\s*\d/.test(line);
      if (!list || list.tagName !== (ordered ? 'OL' : 'UL')) {
        list = node(ordered ? 'ol' : 'ul'); root.append(list);
        // Items separated by blank lines start a new list; keep the number the text gave instead of restarting at 1.
        if (ordered) list.start = Number(/\d+/.exec(line)[0]);
      }
      item = words(node('li'), bullet[1]);
      list.append(item);
      paragraph = null;
      continue;
    }
    if (item && /^\s+/.test(raw)) { item.append(node('br')); words(item, line.trim()); continue; }
    list = null; item = null;
    if (paragraph) { paragraph.append(node('br')); words(paragraph, line); }
    else { paragraph = words(node('p'), line); root.append(paragraph); }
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
  item.append(node('h3', title), node('p', humanize(detail), 'muted'));
  return item;
}

// Internal reason codes and tool output reach the Owner only as plain words.
const rawReasons = {
  writer_ended_without_verified_package: '写稿已结束，未交付可核实的完整稿件。已有文件保留。',
  writer_recovery_queued: '上轮未交稿，已安排一次恢复，不用再派单。',
  session_result_unknown: '会话结果待核对', draft_material_depth_limit: '稿件目录里的工具缓存太深，没能整体收进材料',
  review_interrupted: '审稿被中断（服务重启），需要重新审稿', owner_revision: '按你的意思在改', revised: '改好了，等你看', revision_finalization: '改好了，正在交给你', invalid_review_evidence: '审稿结果的证据不合格，需要重新审稿',
  requested_version_changed: '稿件版本已变化', cancelled_or_source_changed: '已取消或来源已变化', no_reply: 'agent 没有回话',
  interrupted: '执行被中断', admission_failed: '没能启动执行',
};
function commandFailure(text) {
  if (!/Command failed:/.test(text)) return text;
  const why = /getcwd|Operation not permitted/.test(text) ? '工作目录没有访问权限（getcwd）'
    : /ENOENT|not found/i.test(text) ? '找不到执行工具' : /timed? ?out/i.test(text) ? '超时' : '启动失败';
  return text.replace(/Command failed:[\s\S]*$/, '执行工具没能运行：' + why + '。');
}
// Only plain prose is rewritten: code spans keep their identifiers (markdown applies this outside `code`).
function reasonWords(text) {
  return text.replace(/DSH Desktop turn did not finish; its outcome needs checking/g, 'DSH 这一轮没有正常结束，结果待核对')
    .replace(/\b[a-z]+(?:_[a-z]+)+\b/g, code => rawReasons[code] ?? reasons[code] ?? code);
}
function humanize(text) {
  return typeof text === 'string' ? reasonWords(commandFailure(text)) : text;
}
// A work order's first clause names it; the full instructions stay one click away.
function headline(text, limit = 48) {
  const value = String(text ?? '').trim();
  const head = value.split(/[：:。；;\n]/)[0].trim();
  return head && head.length <= limit ? head : value.length > limit ? value.slice(0, limit) + '…' : value;
}

function fill(id, items, empty) {
  byId(id).replaceChildren(...(items.length ? items : [node('p', empty, 'empty')]));
}

let noticeTimer;
// A toast: confirmations fade after a few seconds, errors stay a little longer, and a failed refresh with its
// retry button stays until it is retried. Clicking the message dismisses it at once.
function notice(text = '', error = false) {
  clearTimeout(noticeTimer);
  byId('notice').textContent = text;
  byId('feedback').hidden = !text;
  byId('feedback').toggleAttribute('data-error', error);
  byId('retry').hidden = !failed || !token;
  if (text && byId('retry').hidden) noticeTimer = setTimeout(() => notice(), error ? 8000 : 4000);
}
byId('notice').onclick = () => notice();

async function request(path, options = {}, optional = false) {
  // A hanging read cannot keep the old snapshot looking current indefinitely. Do not time out writes here.
  const read = !options.method || options.method === 'GET';
  const timeout = read ? AbortSignal.timeout(15_000) : undefined;
  const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options.signal ?? timeout;
  const response = await fetch(path, { ...options, signal, headers: { Authorization: 'Bearer ' + token,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
  const result = await response.json();
  if (optional && response.status === 404 && ['not_found', 'secretary_unavailable', 'discovery_unavailable', 'agents_unavailable', 'skills_unavailable', 'hosts_unavailable', 'operations_unavailable', 'engineering_unavailable', 'lab_unavailable','workspaces_unavailable', 'voice_unavailable', 'channels_unavailable'].includes(result.error)) return null;
  if (!response.ok) {
    if (response.status === 401) throw new Error('控制令牌无效。');
    // A rejection may carry the file and next step the Owner needs; show that instead of a generic code.
    const detail = typeof result.detail === 'string' ? result.detail.trim() : '';
    const code = result.error || result.reason;
    throw Object.assign(new Error(detail || reasons[code] || (code || 'HTTP ' + response.status)), { code });
  }
  return result;
}

const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });

async function loadEndpoint(key, path, collection, inboxTask, session) {
  const history = snapshot[key]?.[collection];
  const value = await request(path + (!collection ? '' : history ? '?after=' + (history.at(-1)?.sequence ?? 0) : '?recent=1'), {}, ['team', 'settings', 'agents', 'skills', 'hosts', 'operations', 'secretaryChat', 'secretaryMemory', 'notifications', 'engineering', 'lab','workspaces', 'voice', 'imChannels'].includes(key));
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
      articleLifecycleRevision++;
      results.forEach((result, i) => {
        const [key, label] = endpoints[i];
        if (key === 'status') runtimeStatusUnavailable = result.status === 'rejected';
        if (key === 'secretaryChat') secretaryReadUnavailable = result.status === 'rejected';
        if (result.status === 'fulfilled') snapshot[key] = result.value;
        else errors.push(label + '：' + result.reason.message);
      });
      employeeMemories.clear(); employeeMemoryRequests.clear(); projectDeliveries.clear();
      byId('connect').hidden = true;
      byId('workspace').hidden = false;
      render();
      if (['dev', 'settings', 'project'].includes(selectRoute().page)) void refreshDiscovery();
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

const workspaceKinds={code:'代码项目',content:'内容运营',research:'纯研究',lab:'实验室想法',employee:'员工个人空间',idea:'想法材料',execution:'任务目录'};

function projectOptions(id, items, placeholder) {
  const select = byId(id);
  const previous = select.value;
  const options = placeholder ? [new Option(placeholder, '')] : [];
  select.replaceChildren(...options, ...items.map(project => new Option(project.title, project.id)));
  if (items.some(project => project.id === previous)) select.value = previous;
}

function selectRoute() {
  const [prefix, root, rawChild, ...rest] = location.hash.split('/');
  // #/tickets is the board of every ticket; #/tickets/KEY is one engineering ticket.
  if (prefix === '#' && root === 'tickets' && !rawChild && !rest.length) return { page: 'board', channel: 'wechat', tab: settingsTabs[0] };
  if (prefix === '#' && root === 'tickets' && rawChild === 'history' && !rest.length) return { page: 'history', channel: 'wechat', tab: settingsTabs[0] };
  // The project sources and project directories pages were merged; old links still land on the merged page.
  const child = root === 'settings' && ['sources', 'workspaces'].includes(rawChild) ? 'projects'
    : root === 'settings' && rawChild === 'departments' ? 'content' : rawChild;
  const page = prefix === '#' && Object.hasOwn(names, root) && !rest.length
    && (!child || (['employees','lab','article','topics','project','discussions'].includes(root) && /^[A-Za-z0-9._-]{1,128}$/.test(child)) || (root === 'tickets' && ticketKeyPattern.test(child)) || (root === 'ops' && Object.hasOwn(channels, child)) || (root === 'settings' && settingsTabs.includes(child))) && (!['article','project','tickets'].includes(root) || child) ? root : 'secretary';
  return { page, roomId:page==='discussions'?child:undefined, employeeId: page === 'employees' ? child : undefined, ideaId: page === 'lab' ? child : undefined,
    draftId: page === 'article' ? child : undefined, topicReportId: page === 'topics' ? child : undefined, projectId: page === 'project' ? child : undefined,
    ticketKey: page === 'tickets' ? child : undefined,
    channel: page === 'ops' && child ? child : 'wechat', tab: page === 'settings' && child ? child : settingsTabs[0] };
}

function count(id, value) {
  const badge = byId(id + '-count');
  badge.hidden = value == null || (id === 'secretary' && value === 0);
  badge.textContent = value ?? '';
}

function setStatusText(element, label) {
  if (element.textContent !== label) element.textContent = label;
}

function renderRuntimeHealth() {
  const badge = byId('runtime-health');
  const state = snapshot.status?.runtime?.state;
  let label = '', tone = 'attention';
  if (runtimeStatusUnavailable) label = '运行状态未更新';
  else if (state === 'ready') { label = '后台在线'; tone = 'healthy'; }
  else if (state === 'degraded') label = '部分后台任务受阻';
  else if (state === 'starting') label = '后台启动中';
  else if (state === 'fatal' || state === 'stopping' || state === 'stopped') label = '后台已暂停';
  badge.hidden = !label;
  badge.dataset.tone = tone;
  setStatusText(badge, label);
}

function render() {
  const { page, channel, tab } = selectRoute();
  const inbox = snapshot.inbox;
  const ideas = snapshot.lab?.ideas ?? snapshot.ideas?.ideas;
  const active = projects().filter(project => project.state === 'active');
  byId('page-title').textContent = page === 'secretary' ? secretaryName() : names[page];
  byId('page-title').dataset.page = page;
  renderRuntimeHealth();
  byId('page-subtitle').textContent = {
    discussions:'', employees: '', secretary: shortDate.format(new Date()), dev: '把想法做出来，持续往前推，别烂尾',
    ops: '本月收益与目标暂无数据', business: '让上线的产品一直有人管', lab: '想法先在这里试，靠谱了再交给研发部或内容创作部', settings: '本机工作台', article: '', topics: '', project: '', tickets: '', board: '', history: '',
  }[page];
  for (const name of Object.keys(names)) byId(name).hidden = name !== page;
  for (const link of document.querySelectorAll('.sidebar a')) {
    if (link.hash === '#/' + ({ article: 'ops', project: 'dev', tickets: 'tickets', board: 'tickets', history: 'tickets' }[page] ?? page)) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const sample = inbox?.decisionPreview?.[0];
  const previewLink = byId('preview-project-link');
  const isolated = Boolean(sample && (page === 'secretary' || (page === 'project' && selectRoute().projectId === sample.project)));
  byId('workspace').classList.toggle('sample-room',isolated);
  byId('preview-label').hidden = previewLink.hidden = !isolated;
  if (isolated) {
    previewLink.href = '#/project/' + encodeURIComponent(sample.project);
    previewLink.textContent = projectName(sample.project);
    if (page === 'project') {
      document.querySelector('.sidebar a[href="#/dev"]').removeAttribute('aria-current');
      previewLink.setAttribute('aria-current','page');
    }
    byId('page-subtitle').textContent = '隔离演示 · 仅使用示例数据';
  } else previewLink.removeAttribute('href');
  count('secretary', waitingCount());
  byId('decision-open').hidden = page !== 'secretary' || !(waitingCount() || inbox?.decisionPreview?.length);
  byId('decision-open').textContent = waitingCount() ? '待你决定 · ' + waitingCount() : '方案进展';
  const engineering = projects().filter(project => (!project.departmentStatus?.department || project.departmentStatus.department === 'engineering')
    && !leftBehindProject(project));
  const activeDevelopment = engineering.filter(project => project.state === 'active');
  count('dev', activeDevelopment.length);
  count('ops', Object.values(channels).filter(channel => channel.available).length);
  count('lab', ideas?.filter(idea => idea.convertedProjectId === null).length);
  renderLedger();
  if (page === 'secretary') renderSecretary(active);
  // Replies are read wherever he is in the app, and their arrival is watched for while reading is on.
  else if (readAloud.on) pollSecretary();
  readAloud.queueNew();
  if (page === 'employees') renderTeam();
  if (page === 'dev') {
    renderDepartmentTeam('dev-team', 'engineering');
    renderDevelopment(engineering, activeDevelopment);
  }
  if (page === 'ops') { renderDepartmentTeam('ops-team', 'operations'); renderOperations(channel); }
  if (page === 'business') renderBusiness();
  if (page === 'lab') renderLab(ideas ?? []);
  count('topics', (snapshot.topicRounds?.rounds ?? []).filter(round => round.state === 'open').length || null);
  if (page === 'article') renderArticle(selectRoute().draftId);
  else articleLifecycle = null;
  if (page === 'topics') renderTopics(selectRoute().topicReportId);
  Roundtable.roster(inbox?.designRoster?.people ?? []);
  byId('discussion-nav').hidden=!inbox?.designRoster;
  if(page==='discussions' && inbox?.designRoster) renderDiscussion(selectRoute().roomId);
  else discussionView=undefined;
  if (page !== 'project') timelineRequest = undefined;
  if (page === 'project') renderProject(selectRoute().projectId);
  if (page === 'tickets') renderTicket(selectRoute().ticketKey);
  if (page === 'board') renderBoard(); else loadBoard();
  if (page === 'history') renderTicketHistory();
  boardBadge();
  if (page === 'settings') {
    for (const section of document.querySelectorAll('#settings [data-tab]')) section.hidden = section.dataset.tab !== tab;
    for (const link of document.querySelectorAll('.settings-tabs a')) {
      if (link.hash === '#/settings/' + tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    renderSettings();
    if (tab === 'team') renderTeamSettings();
  }
}

// 研发部 work uses Multica's seven issue statuses; each internal state shows as one of them, with a note when it needs care.
const issueStatusOf = { backlog: 'Backlog', offered: 'Backlog', queued: 'Todo', awaiting_resource: 'Todo', awaiting_worker: 'In Progress',
  running: 'In Progress', interrupted: 'In Progress', draining: 'In Progress', unknown_start: 'In Progress', in_review: 'In Review',
  done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' };
const issueNotes = { offered: '等你批准', awaiting_resource: '等额度', awaiting_worker: '等原进程退出', interrupted: '中断，待核对',
  draining: '正在停', unknown_start: '启动不明，需确认已停' };
const jobStates = Object.fromEntries([...Object.entries(issueStatusOf).map(([state, status]) =>
  [state, status + (issueNotes[state] ? ' · ' + issueNotes[state] : '')]), ['closed', '已搁置']]);
// 内容创作部 drafts and 实验室 ideas carry the same statuses from the daemon: the English label, then the department's step.
const statusTiers = { in_review: 'needs', blocked: 'needs', todo: 'working', in_progress: 'working', backlog: 'parked', done: 'done', cancelled: 'done' };
function statusTier(item) { return statusTiers[item?.status] ?? 'working'; }
function statusChip(item) {
  if (!item?.statusLabel) return null;
  return node('span', item.statusLabel + (item.statusNote ? ' · ' + item.statusNote : ''), 'tier ' + statusTier(item));
}

function employeeLink(id) {
  const person = snapshot.team?.employees?.find(item => item.id === id);
  const link = node('a', person?.name || '员工 ' + id);
  link.href = '#/employees/' + id;
  return link;
}

function hasRole(person, role) { return person?.role === role || person?.roles?.includes(role); }
function availablePeople(role) { return (snapshot.team?.employees ?? []).filter(person => person.status === 'active' && hasRole(person, role)); }
// "研发工程师 · 研发工程师" says nothing twice: the role is shown only when the name is not already the role.
function roleBesideName(person) { const roles = rolesText(person); return roles === person.name ? '' : roles; }
function rolesText(person) { return (person.roles?.length ? person.roles : person.role ? [person.role] : []).map(role => memberRoles[role]?.[0] || role).join('、') || '待明确岗位'; }
// 运营部: launched products that must keep being run, whoever's attention has moved on.
function renderBusiness() {
  renderDepartmentTeam('business-team', 'business');
  const mine = projects().filter(project => project.departmentStatus?.department === 'business');
  const ledger = snapshot.inbox?.ledger;
  fill('business-products', mine.map(project => {
    const row = node('div', undefined, 'member-row');
    const link = node('a', project.title); link.href = '#/project/' + encodeURIComponent(project.id);
    const used = ledger?.rows.find(r => r.project === project.id);
    const report = snapshot.inbox?.productOperations?.find(item => item.projectId === project.id);
    row.append(link, node('span', [project.state === 'active' ? '运营中' : '未启用',
      used ? '近 7 天 ' + (used.commits ?? 0) + ' 次提交 · ' + used.calls + ' 次调用' : '近 7 天没有动静', report?.snapshot ? '观测于 ' + new Date(report.snapshot.capturedAt).toLocaleString() : '运营数据 · 尚未接入'].join(' · '), 'muted'));
    if (report?.snapshot) row.append(node('p', report.summary, 'muted'));
    return row;
  }), '还没有交给运营部的产品。');
  const others = projects().filter(project => project.state !== 'draft' && project.departmentStatus?.department !== 'business');
  const target = byId('business-handover');
  if (!others.length) { target.replaceChildren(node('p', '先在研发部登记已上线的产品，再交给运营部。', 'muted')); return; }
  const select = node('select'); select.setAttribute('aria-label', '要交给运营部的项目');
  for (const project of others) select.append(new Option(project.title, project.id));
  target.replaceChildren(select, button('交给运营部', () => {
    const project = projects().find(item => item.id === select.value);
    if (!project) return;
    approve('把「' + project.title + '」交给运营部？之后由运营部盯可用性、用户和收入，原部门不再接新任务。', () =>
      mutation('/v1/projects/' + encodeURIComponent(project.id) + '/directives', { version: 1, commandId: crypto.randomUUID(),
        expectedVersion: project.version, directive: { kind: 'handover', payload: { department: 'business' } } }, '已交给运营部。'));
  }));
}

// The business lead's weekly look at effort against return, on the secretary page.
function renderLedger() {
  const box = byId('business-ledger');
  const ledger = snapshot.inbox?.ledger;
  const lead = (snapshot.inbox?.designRoster?.people ?? []).find(p => p.roles?.includes('business_lead'));
  box.hidden = !ledger;
  if (!ledger) return;
  const head = node('h2', '投入与回报 · 近 ' + ledger.days + ' 天');
  const rows = node('div', undefined, 'ledger-rows');
  for (const row of ledger.rows.slice(0, 6)) {
    const line = node('div', undefined, 'ledger-row');
    if (row.flag) line.dataset.flag = 'true';
    const link = node('a', row.title); link.href = '#/project/' + encodeURIComponent(row.project);
    const commits = row.counting ? '提交统计中' : row.commits == null ? '提交数读不到' : row.commits + ' 次提交' + (row.shared ? '（与 ' + row.shared + ' 个项目共用仓库）' : '');
    line.append(link, node('small', [commits, row.tickets + ' 张工单', row.calls + ' 次调用', '回报 · 没有记录'].join(' · ')));
    if (row.flag) line.append(node('small', row.flag, 'ledger-flag'));
    rows.append(line);
  }
  if (!ledger.rows.length) rows.append(node('p', '这一周没有项目投入。', 'muted'));
  const parts = [head, node('p', (lead?.name ?? '商业负责人') + '：本周 ' + ledger.totals.projects + ' 个项目、' + ledger.totals.commits + ' 次提交，没有一笔收入或用户记录。', 'muted'), rows];
  for (const fresh of ledger.newProjects.slice(0, 3)) {
    const ask = node('div', undefined, 'ledger-ask');
    ask.append(node('strong', '新项目 · ' + fresh.title), node('p', '谁会用？他们现在怎么解决？会不会付钱？不写代码能不能先验证？'),
      button('找' + (lead?.name ?? '商业负责人') + '聊聊', () => openDesign(fresh.project, undefined, 'idea',
        { people: [], topic: '「' + fresh.title + '」谁会付钱？第一个客户从哪来？', source: undefined }), 'secondary small'));
    parts.push(ask);
  }
  box.replaceChildren(...parts);
}

function renderDepartmentTeam(target, department) {
  fill(target, (snapshot.team?.employees ?? []).filter(person => person.department === department).map(person => {
    const row = node('div', undefined, 'member-row');
    row.append(employeeLink(person.id), node('span', [roleBesideName(person), memberStatuses[person.status] || '待补档案'].filter(Boolean).join(' · '), 'muted'));
    return row;
  }), '暂无已关联成员。');
}

function checkedResult(result) {
  if (result?.status === 'denied' || result?.verdict === 'deny') throw new Error(reasons[result.reason] || result.reason || '动作未执行。');
  return result;
}

async function mutation(path, payload, message) {
  const session = generation;
  const result = checkedResult(await post(path, payload));
  if (session !== generation) return result;
  await refreshTask;
  if (session !== generation) return result;
  await refresh();
  if (session === generation) notice(result.status === 'pending' || result.status === 'waiting' ? reasons[result.reason] || result.reason : message);
  return result;
}

function actionButton(title, action, className = 'secondary') {
  const control = button(title, async () => {
    if (control.disabled) return;
    const session = generation;
    control.disabled = true; control.dataset.pending = 'true';
    try { await action(); } catch (error) { if (session === generation) notice(error.message, true); }
    finally { if (session === generation) { delete control.dataset.pending; control.disabled = control.dataset.reviewAction === 'true' && byId('employee-review-work').dataset.stale === 'true'; } }
  }, className);
  return control;
}

function stableRequestId(form, payload, key = 'request') {
  const signature = JSON.stringify(payload);
  if (form.dataset[key + 'Payload'] !== signature) {
    form.dataset[key + 'Payload'] = signature;
    form.dataset[key + 'Id'] = crypto.randomUUID();
  }
  return form.dataset[key + 'Id'];
}

async function textDigest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function teamJob(job) {
  const status = job.state === 'queued' && job.attempt > 1 ? '等待续办 · ' + agents[job.requestedRuntime] : job.state === 'running' && !job.runtime ? '已接单，等待启动' : jobStates[job.state] || job.state;
  const card = entry(headline(job.goal), projectName(job.projectId) + ' · ' + status + (job.runtime ? ' · 执行工具 ' + agents[job.runtime] : ''));
  if (job.ticketKey) card.querySelector('h3').prepend(ticketLink(job.ticketKey), ' ');
  if (headline(job.goal) !== job.goal) { const full = node('details', undefined, 'order-text'); full.append(node('summary', '工单原文'), node('p', job.goal)); card.append(full); }
  card.append(employeeLink(job.employeeId));
  if (job.worktree) card.append(node('p', '工作区 · ' + job.worktree));
  if (job.detail) card.append(node('p', humanize(job.detail), 'muted'));
  if (job.history?.length) {
    const history = node('details');
    history.append(node('summary', '历次交付（' + job.history.length + '）'));
    for (const prior of job.history) history.append(entry('第 ' + prior.attempt + ' 次 · ' + (agents[prior.runtime] || '工具未记录'), prior.detail));
    card.append(history);
  }
  card.append(...jobActions(job));
  return card;
}

// What the Owner can do about a job right where it is shown: confirm a stopped worker or hand the result over.
function jobActions(job) {
  const card = document.createDocumentFragment();
  if (job.state === 'unknown_start') card.append(button('核对退出状态', () => approve(
    '我已在执行主机确认该工单的 worker 已停止。核对原工作区？',
    () => post('/v1/engineering/confirm-stopped', { reportId:job.id, attempt:job.attempt }), job.worktree)));
  if (job.state === 'done' && job.acceptedAt) {
    const draft = snapshot.team?.drafts?.find(item => item.reportId === job.id);
    if (draft) {
      card.append(node('p','内容运营已接手'), employeeLink(draft.employeeId));
    } else {
      const editors = availablePeople('editor');
      const targets = projects().filter(project => project.state === 'active' && project.departmentStatus?.department === 'operations'
        && project.departmentStatus.stoppedAt == null);
      if (editors.length && targets.length) {
        const artifactDigest = snapshot.engineering?.deliveries?.find(item => item.reportId === job.id)?.artifactDigest;
        const editor = node('select'), target = node('select');
        const editorLabel = node('label','写稿员工 '), targetLabel = node('label','运营项目 ');
        for (const person of editors) editor.add(new Option(person.name,person.id));
        for (const project of targets) target.add(new Option(project.title,project.id));
        editorLabel.append(editor); targetLabel.append(target);
        const handoff = button('交给运营写稿', () => {
          const payload = { reportId:job.id, projectId:target.value, employeeId:editor.value, expectedArtifactDigest:artifactDigest };
          approve('将「' + job.goal + '」的交付说明交给' + editor.selectedOptions[0].text + '写初稿？',
            () => post('/v1/engineering/handoff',payload),target.selectedOptions[0].text);
        });
        handoff.disabled = !artifactDigest;
        if (!artifactDigest) handoff.title = '等待可核对的交付版本';
        card.append(editorLabel,targetLabel,handoff);
      } else card.append(node('p','交给运营写稿需要一名运营员工和一个推进中的运营项目。','muted'));
    }
  }
  return [card];
}

function renderTeam() {
  const people = snapshot.team?.employees ?? [];
  const jobs = snapshot.team?.jobs ?? [];
  const selected = people.find(item => item.id === selectRoute().employeeId);
  fill('team-list', people.map(person => {
    const row = node('div', undefined, 'entry');
    const open = jobs.filter(job => job.employeeId === person.id && !['backlog','in_review','done','closed','cancelled'].includes(job.state));
    row.append(employeeLink(person.id), node('p', [departments[person.department] || '待补档案', roleBesideName(person),
      personAgent(person), memberStatuses[person.status] || '待补档案', open.length ? open.length + ' 张工单在办' : ''].filter(Boolean).join(' · ')));
    return row;
  }), '暂无员工。');
  byId('employee-detail').hidden = !selected;
  byId('employee-memory-panel').hidden = !selected;
  if (!selected) return;
  byId('employee-title').textContent = selected.name || '待补档案';
  byId('employee-description').textContent = rolesText(selected) + ' · ' + (memberStatuses[selected.status] || '待补档案') + ' · '
    + (selected.instructions || '尚未填写工作指令') + ' · 工具：' + (personAgent(selected,true) || '沿用部门设置');
  const personal=snapshot.workspaces?.personalSpaces?.find(item=>item.employeeId===selected.id);
  byId('employee-workspace-summary').replaceChildren(node('p',personal ? '个人空间 · '+personal.canonicalPath : '个人空间尚未登记。','muted'));
  const assignments = jobs.filter(job => job.employeeId === selected.id).map(teamJob);
  for (const draft of snapshot.team?.drafts ?? []) if (draft.employeeId === selected.id) {
    assignments.push(entry('工程复盘 · ' + headline(draft.goal), (draft.stage === 'write' ? '写稿' : '独立审稿')
      + ' · ' + ({ pending:'待处理',running:'执行中',waiting:'等待资源',blocked:'需处理',complete:'已完成' }[draft.state] || draft.state)
      + (draft.runtime ? ' · ' + agents[draft.runtime] : '') + ' · ' + (draft.reason || draft.directory)));
  }
  for (const job of snapshot.operations?.jobs ?? []) if (job.leadEmployeeId === selected.id || job.reviewerEmployeeId === selected.id) {
    const review = snapshot.operations.contentReviews?.find(item => item.draftId === job.draftId);
    const row=entry(job.title || projectName(job.projectId), (job.reviewerEmployeeId === selected.id ? '内容审稿' : '内容写作')
      + ' · ' + ({ pending:'待处理',running:'执行中',waiting:'等待资源',blocked:'需处理',complete:'已完成' }[job.state] || job.state)
      + (review?.agent ? ' · 实际工具 ' + agents[review.agent] : ''));
    assignments.push(row);
  }
  for (const idea of snapshot.lab?.ideas ?? []) if (idea.employeeId === selected.id) {
    const row = entry(idea.text, labPhaseText(idea));
    const link = node('a', '查看探索工单'); link.href = '#/lab/' + idea.id; row.append(link); assignments.push(row);
  }
  fill('employee-jobs',assignments,'暂无工单。');
  renderIndependentReviews(selected);
  renderMemberWorkRequests(selected);
  renderEmployeeMemories(selected.id, 'employee-memory-list');
}

// Unsaved edits belong to an employee, not the last row opened. Keep them only in this connected window.
const employeeProfileDrafts = new Map();
const profileFieldNames = ['name', 'department', 'role', 'runtime', 'instructions'];
const profileValues = person => ({ name: person?.name || '', department: person?.department || 'engineering',
  role: person?.role || '', runtime: person?.runtime || '', instructions: person?.instructions || '' });
const profilePerson = id => id ? (snapshot.team?.employees ?? []).find(person => person.id === id) : undefined;
const profileDirty = edit => profileFieldNames.some(key => edit.values[key] !== edit.baseline[key]);

function captureEmployeeProfile() {
  const edit = employeeProfileEdit;
  if (!edit) return;
  const form = byId('employee-profile');
  edit.values = Object.fromEntries(profileFieldNames.map(key => [key, form.elements[key].value]));
}

function profileRoles(department, selectedRole) {
  const select = byId('employee-profile').elements.role;
  select.replaceChildren(new Option('选择明确岗位', ''), ...Object.entries(memberRoles).filter(([,value]) => value[1] === department)
    .map(([role,value]) => new Option(value[0], role)));
  select.value = [...select.options].some(option => option.value === selectedRole) ? selectedRole : '';
}

function profileStatus() {
  const edit = employeeProfileEdit;
  if (!edit) return;
  const latest = profilePerson(edit.id);
  const unavailable = edit.id && (!latest || latest.status === 'retired');
  const stale = !unavailable && (edit.stale || (latest && latest.version !== edit.version));
  const warning = byId('employee-profile-version');
  warning.textContent = unavailable ? '此档案已不可编辑，改动仍保留。' : stale
    ? '档案已有更新，改动仍保留。可按最新版本继续，只带入你改过的字段。'
    : edit.error || '';
  warning.hidden = !warning.textContent;
  byId('employee-profile-rebase').hidden = !stale || !latest || latest.version === edit.version;
  byId('employee-profile-rebase').disabled = edit.saving;
  byId('employee-profile-fields').disabled = edit.saving;
  byId('employee-profile').querySelector('button[type="submit"]').disabled = Boolean(edit.saving || stale || unavailable);
  byId('employee-profile-draft-note').hidden = !profileDirty(edit);
  byId('employee-profile-discard').hidden = !profileDirty(edit);
  byId('employee-profile-discard').disabled = edit.saving;
  byId('employee-profile-close').disabled = edit.saving;
}

function loadEmployeeProfileFields(edit, person) {
  const form = byId('employee-profile');
  for (const key of profileFieldNames) if (key !== 'role') form.elements[key].value = edit.values[key];
  form.elements.department.disabled = Boolean(person?.department);
  byId('employee-profile-department').hidden = Boolean(person?.department);
  profileRoles(edit.values.department, edit.values.role);
  captureEmployeeProfile();
}

function closeEmployeeProfile({ discard = false, restoreFocus = true } = {}) {
  const edit = employeeProfileEdit;
  if (!edit || edit.saving) return false;
  captureEmployeeProfile();
  if (!discard && profileDirty(edit)) employeeProfileDrafts.set(edit.id, edit);
  else employeeProfileDrafts.delete(edit.id);
  employeeProfileEdit = undefined;
  if (byId('employee-profile-dialog').open) byId('employee-profile-dialog').close();
  if (restoreFocus) focusEmployeeProfileTrigger(edit.id);
  return true;
}

function focusEmployeeProfileTrigger(id) {
  if (selectRoute().page !== 'settings' || selectRoute().tab !== 'team') return;
  const trigger = id
    ? [...byId('settings-team-list').querySelectorAll('[data-edit-employee]')].find(button => button.dataset.editEmployee === id)
    : byId('new-employee');
  trigger?.focus();
}

function openEmployeeProfile(id) {
  const dialog = byId('employee-profile-dialog');
  if (employeeProfileEdit && employeeProfileEdit.id === id) {
    byId('employee-profile').elements.name.focus();
    return;
  }
  if (employeeProfileEdit && !closeEmployeeProfile({ restoreFocus: false })) return;
  const person = profilePerson(id);
  if (id && !person) return;
  const baseline = profileValues(person);
  const edit = employeeProfileDrafts.get(id) || {
    id, baseline, values: { ...baseline }, version: person?.version, roles: person?.roles ?? [], saving: false,
  };
  employeeProfileEdit = edit;
  byId('profile-heading').textContent = person ? '编辑 ' + person.name : '创建员工';
  byId('employee-profile-instructions').open = edit.values.instructions !== edit.baseline.instructions;
  loadEmployeeProfileFields(edit, person);
  profileStatus();
  if (!dialog.open) dialog.showModal();
  byId('employee-profile').elements.name.focus();
}

byId('employee-profile').oninput = () => { captureEmployeeProfile(); profileStatus(); };
byId('employee-profile-close').onclick = () => closeEmployeeProfile();
byId('employee-profile-discard').onclick = () => closeEmployeeProfile({ discard: true });
byId('employee-profile-dialog').addEventListener('cancel', event => { event.preventDefault(); closeEmployeeProfile(); });
byId('employee-profile-dialog').addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const stops = [...event.currentTarget.querySelectorAll('button,input,select,textarea,summary')]
    .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length > 0);
  // Keep Tab in the compact dialog, even on browsers that can otherwise move focus to their toolbar.
  if (!stops.length || (event.shiftKey ? document.activeElement === stops[0] : document.activeElement === stops.at(-1))) {
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
  }
});
byId('employee-profile-rebase').onclick = () => {
  const edit = employeeProfileEdit, person = profilePerson(edit?.id);
  if (!person || person.status === 'retired' || edit.saving || person.version === edit.version) return;
  captureEmployeeProfile();
  const next = profileValues(person);
  for (const key of profileFieldNames) if (edit.values[key] !== edit.baseline[key] && !(key === 'department' && person.department))
    next[key] = edit.values[key];
  Object.assign(edit, { baseline: profileValues(person), values: next, version: person.version, roles: person.roles ?? [], stale: false, error: '' });
  loadEmployeeProfileFields(edit, person);
  profileStatus();
  byId('employee-profile').elements.name.focus();
};

byId('employee-profile').onsubmit = async event => {
  event.preventDefault();
  const edit = employeeProfileEdit, session = generation;
  if (!edit || edit.saving || event.currentTarget.querySelector('button[type="submit"]').disabled) return;
  captureEmployeeProfile();
  const { id, values, version, roles, baseline } = edit;
  edit.saving = true; edit.error = ''; profileStatus();
  try {
    const role = values.role || null;
    const preserved = roles.filter(value => value !== baseline.role);
    const result = await post('/v1/employees', { ...(id ? { id, expectedVersion: version } : {}), ...values,
      role, roles: [...new Set([...preserved, ...(role ? [role] : [])])], runtime: values.runtime || null });
    // A background read started before the save must finish before we install the acknowledged row.
    await refreshTask;
    if (session !== generation || employeeProfileEdit !== edit) return;
    snapshot.team = result;
    edit.saving = false;
    closeEmployeeProfile({ discard: true, restoreFocus: false });
    teamRenderKey = undefined;
    render();
    focusEmployeeProfileTrigger(edit.id);
    notice('员工档案已保存。');
  } catch (error) {
    if (session !== generation || employeeProfileEdit !== edit) return;
    edit.error = error.message;
    if (error.code === 'employee_profile_conflict') {
      // The endpoint also uses 409 for non-version conflicts, e.g. an assigned default role.
      // Only offer a rebase when a newer version actually exists.
      await refresh();
      const latest = profilePerson(edit.id);
      edit.stale = Boolean(latest && latest.version !== edit.version);
      if (!edit.stale) edit.error = '当前姓名、岗位或工具设置无法保存，改动仍保留。请核对默认收单等设置。';
    }
  } finally {
    if (session === generation && employeeProfileEdit === edit) { edit.saving = false; profileStatus(); }
  }
};

function openMemberManagement(id) {
  const panel = byId('team-member-management');
  if (teamProfileId !== id) {
    teamProfileId = id;
    const form = byId('employee-memory-form');
    form.reset(); delete form.dataset.requestPayload;
    form.elements.validUntil.value = localDateInput(Date.now() + 90 * dayMs).slice(0,16);
  }
  panel.open = true;
  renderMemberManagement();
  panel.querySelector('summary').focus();
}

function renderMemberManagement() {
  const person = profilePerson(teamProfileId), panel = byId('team-member-management');
  panel.hidden = !person;
  if (!person) return;
  byId('member-management-heading').textContent = '成员管理 · ' + person.name;
  if (!panel.open) return;
  fill('employee-status-actions', person.status !== 'retired' ? memberStatusActions(person) : [], '');
  byId('team-memory').hidden = false;
  projectOptions('memory-project', projects(), '通用工作习惯');
  renderEmployeeMemories(person.id, 'team-memory-list');
}

byId('team-member-management').addEventListener('toggle', () => {
  if (byId('team-member-management').open) renderMemberManagement();
});
byId('new-employee').onclick = () => openEmployeeProfile(undefined);
byId('reload-team-defaults').onclick = () => { delete byId('team-defaults').dataset.dirty; delete byId('role-defaults').dataset.dirty; teamRenderKey=undefined; renderTeamSettings(); };
byId('employee-profile').elements.department.onchange = event => {
  profileRoles(event.target.value);
  captureEmployeeProfile(); profileStatus();
};

function renderTeamSettings() {
  const people = snapshot.team?.employees ?? [];
  const rosterKey = JSON.stringify(people.map(person => [person.id, person.name, person.department, person.status, person.roles, person.role, person.runtime]));
  if (teamRosterKey !== rosterKey) {
    teamRosterKey = rosterKey;
    const groups = Object.entries(departments).map(([department,title]) => {
      const group = node('section', undefined, 'team-group'); group.append(node('h3', title));
      for (const person of people.filter(person => person.department === department)) {
        const row = node('div', undefined, 'member-row');
        const details = node('div'); details.append(employeeLink(person.id), node('p', [rolesText(person) === person.name ? '' : rolesText(person), memberStatuses[person.status] || '待补档案',
          person.runtime ? '默认工具 ' + agents[person.runtime] : ''].filter(Boolean).join(' · '), 'muted'));
        const controls = node('div', undefined, 'actions');
        const edit = button('编辑档案', () => openEmployeeProfile(person.id)); edit.dataset.editEmployee = person.id;
        controls.append(edit, button('成员管理', () => openMemberManagement(person.id)));
        row.append(details,controls); group.append(row);
      }
      return group;
    });
    const legacy = people.filter(person => !person.department);
    if (legacy.length) {
      const row = node('section', undefined, 'team-group'); row.append(node('h3','待明确部门与岗位'));
      for (const person of legacy) {
        const edit = button('补充档案', () => openEmployeeProfile(person.id)); edit.dataset.editEmployee = person.id;
        row.append(employeeLink(person.id), edit, button('成员管理', () => openMemberManagement(person.id)));
      }
      groups.push(row);
    }
    fill('settings-team-list', people.length ? groups : [], '团队接口尚未接入。');
  }
  const defaultsKey = JSON.stringify([snapshot.team?.teams,snapshot.team?.defaults,people.map(person => [person.id,person.name,person.status,person.roles])]);
  if (teamRenderKey !== defaultsKey && !byId('team-defaults').dataset.dirty && !byId('role-defaults').dataset.dirty) {
    teamRenderKey = defaultsKey;
    fill('team-defaults', (snapshot.team?.teams ?? []).map(team => defaultRecipientRow(team.name, people.filter(person => person.department === team.department && person.status === 'active'),
      team.defaultEmployeeId, Boolean(team.enabled), '/v1/teams/default', { teamId:team.id,expectedVersion:team.version })), '暂无团队。');
    fill('role-defaults', (snapshot.team?.defaults ?? []).map(item => defaultRecipientRow(memberRoles[item.role]?.[0] || item.role,
      availablePeople(item.role), item.employeeId, Boolean(item.enabled), '/v1/employees/default', { role:item.role,expectedVersion:item.version })), '暂无岗位默认成员。');
  }
  profileStatus();
  renderMemberManagement();
}

// Stopping or retiring a member belongs in member management, not the editing form.
function memberStatusActions(person) {
  const next = person.status === 'active' ? 'suspended' : 'active';
  const actions = [actionButton(next === 'suspended' ? '停用新收单' : '恢复收单', () => mutation('/v1/employees/status',
    { employeeId:person.id,status:next,expectedVersion:person.version }, next === 'suspended' ? '成员已停用，新任务将拒绝派给该成员；在办工作保留。' : '成员已恢复收单。'))];
  if (person.status === 'suspended') actions.push(actionButton('完成离职', () => mutation('/v1/employees/status',
    { employeeId:person.id,status:'retired',expectedVersion:person.version }, '成员已离职，档案与历史工作保留。')));
  return actions;
}

function defaultRecipientRow(title, candidates, selectedId, enabled, path, frozen) {
  const form = node('form', undefined, 'default-recipient');
  const label = node('label', title), select = node('select');
  select.append(new Option('停止默认收单', ''));
  for (const person of candidates) select.append(new Option(person.name,person.id));
  if (selectedId && !candidates.some(person => person.id === selectedId)) select.append(new Option('原成员已停用／待明确 · ' + (snapshot.team?.employees.find(person => person.id === selectedId)?.name || selectedId), selectedId));
  select.value = enabled ? selectedId || '' : '';
  label.append(select); const save = node('button','保存','secondary'); form.append(label,save);
  select.onchange = () => { form.parentElement.dataset.dirty = 'true'; };
  form.onsubmit = async event => {
    event.preventDefault(); save.disabled = true;
    const session = generation;
    try {
      await mutation(path, { ...frozen,employeeId:select.value || selectedId || null,enabled:Boolean(select.value) }, title + '默认收单已保存。');
      if (session !== generation) return;
      delete byId('team-defaults').dataset.dirty; delete byId('role-defaults').dataset.dirty;
      teamRenderKey = undefined; renderTeamSettings();
    } catch (error) { if (session === generation) notice(error.message,true); }
    finally { if (session === generation) save.disabled = false; }
  };
  return form;
}

function renderEmployeeMemories(employeeId, target) {
  if (!employeeMemories.has(employeeId)) {
    employeeMemories.set(employeeId, null);
    const session = generation, requestId = Symbol(); employeeMemoryRequests.set(employeeId,requestId);
    void request('/v1/employees/' + employeeId + '/memory').then(value => {
      if (session !== generation || employeeMemoryRequests.get(employeeId) !== requestId) return;
      employeeMemories.set(employeeId, value.records ?? []); render();
    }).catch(error => { if (session === generation && employeeMemoryRequests.get(employeeId) === requestId) { employeeMemories.set(employeeId, { error:error.message }); render(); } });
  }
  const records = employeeMemories.get(employeeId);
  if (!Array.isArray(records)) { fill(target, [], records?.error || '正在读取成员经验…'); return; }
  fill(target, records.map(memory => {
    const row = entry(memory.text || '内容已撤回', (memory.projectId ? projectName(memory.projectId) : '通用工作习惯') + ' · '
      + ({current:'有效',withdrawn:'已撤回',superseded:'已替代',expired:'已过期',future:'尚未生效'}[memory.state] || memory.state)
      + ' · 有效至 ' + date(memory.validUntil));
    row.append(node('p','来源 · ' + memory.sourceRef + ' · ' + (memory.confidence === 'verified' ? '已核实' : '待核实'),'muted'));
    if (memory.state !== 'withdrawn') row.append(actionButton('撤回这条经验', async () => {
      await mutation('/v1/employees/memory/withdraw', {employeeId,memoryId:memory.memoryId,expectedVersion:memory.version}, '经验已撤回，后续执行不再加载正文。');
      employeeMemories.delete(employeeId); employeeMemoryRequests.delete(employeeId); render();
    }));
    return row;
  }), '还没有有效经验。');
}

byId('employee-memory-form').onsubmit = async event => {
  event.preventDefault(); const form = event.currentTarget, session = generation;
  const employeeId = teamProfileId; if (!employeeId) return;
  const submit = form.querySelector('button'); submit.disabled = true;
  try {
    const payload = { employeeId,projectId:byId('memory-project').value || null,text:form.elements.text.value.trim(),
      sourceRef:form.elements.sourceRef.value.trim(),sourceDigest:await textDigest(form.elements.sourceText.value),
      validUntil:new Date(form.elements.validUntil.value).getTime() };
    await mutation('/v1/employees/memory', { ...payload,memoryId:stableRequestId(form,payload) }, '成员经验已记录，按项目范围与有效期使用。');
    if (session !== generation) return;
    if (teamProfileId === employeeId) {
      form.elements.text.value = ''; form.elements.sourceText.value = ''; delete form.dataset.requestPayload;
    }
    employeeMemories.delete(employeeId); employeeMemoryRequests.delete(employeeId); render();
  } catch (error) { if (session === generation) notice(error.message,true); }
  finally { if (session === generation) submit.disabled = false; }
};

function renderIndependentReviews(person) {
  const panel = byId('employee-review-work');
  const signature = JSON.stringify([person.status,
    (snapshot.operations?.jobs ?? []).map(job=>[job.draftId,job.packageDigest,job.state,job.cancellationState]),
    (snapshot.operations?.contentReviews ?? []).map(review=>[review.draftId,review.packageDigest,review.state])]);
  if (panel.dataset.employee === person.id) {
    const stale = panel.dataset.signature !== signature;
    panel.dataset.stale = String(stale);
    const warning = panel.querySelector('.review-version-note'); if (warning) warning.hidden = !stale;
    for (const control of panel.querySelectorAll('[data-review-action]')) control.disabled = stale || control.dataset.pending === 'true';
    return;
  }
  panel.dataset.employee = person.id; panel.dataset.signature = signature; panel.dataset.stale = 'false'; panel.replaceChildren();
  if (person.status !== 'active') return;
  if (hasRole(person,'reviewer')) {
    const warning = node('p','稿件已有更新，请读取当前版本后再委托。','review-version-note muted'); warning.hidden = true;
    panel.append(warning,button('读取当前版本', () => { delete panel.dataset.employee;
      renderIndependentReviews(snapshot.team?.employees.find(member=>member.id===person.id) || person); }));
  }
  if (hasRole(person,'reviewer')) {
    panel.append(node('h3','独立内容审稿委托'));
    const jobs = (snapshot.operations?.jobs ?? []).filter(job => (job.authorEmployeeId || job.leadEmployeeId) !== person.id
      && !['running','pending'].includes(job.state) && !['draining','cancelled','unknown'].includes(job.cancellationState));
    let count = 0;
    for (const job of jobs) {
      const review = snapshot.operations.contentReviews?.find(item => item.draftId === job.draftId);
      const packageDigest = job.packageDigest || review?.packageDigest; if (!packageDigest) continue;
      const row = entry(job.title || projectName(job.projectId), '受检稿件 ' + packageDigest.slice(0,12));
      const requestId = crypto.randomUUID();
      const submit = actionButton('委托 ' + person.name + ' 审稿', () => mutation('/v1/operations/review', {
        draftId:job.draftId,employeeId:person.id,expectedPackageDigest:packageDigest,operationId:requestId }, '内容审稿已委托；原作者继续负责稿件。'));
      submit.dataset.reviewAction = 'true'; row.append(submit);
      panel.append(row); count++;
    }
    if (!count) panel.append(node('p','暂无具备冻结稿件版本的可审内容。','empty'));
  }
}

function workRoleMatches(person, role) {
  const mapping = {chief_of_staff:['secretary'],secretary:['secretary'],engineering:['engineer'],engineer:['engineer'],
    product:['engineer'],infrastructure:['engineer'],qa:['qa'],research:['researcher'],researcher:['researcher'],
    operations:['editor','reviewer','channel_operator'],analytics:['channel_operator'],editor:['editor'],reviewer:['reviewer'],channel_operator:['channel_operator']};
  return (mapping[role] || []).some(required=>hasRole(person,required));
}
function renderMemberWorkRequests(person) {
  const panel=byId('employee-transfer-work');
  const entries=projects().flatMap(project=>(project.workRequests ?? []).filter(work=>work.leadEmployeeId===person.id
    || work.assignmentHistory?.some(change=>change.fromEmployeeId===person.id || change.toEmployeeId===person.id)).map(work=>({project,work})));
  const signature=JSON.stringify(entries.map(({project,work})=>[project.id,work.id,work.assignmentVersion,work.state,work.taskState,work.transferable,work.transferBlockedReason]));
  if (panel.dataset.employee===person.id) {
    const stale=panel.dataset.signature!==signature; panel.dataset.stale=String(stale);
    const warning=panel.querySelector('.transfer-version-note'); if(warning) warning.hidden=!stale;
    for(const fields of panel.querySelectorAll('fieldset')) fields.disabled=stale || fields.dataset.pending==='true';
    return;
  }
  panel.dataset.employee=person.id;panel.dataset.signature=signature;panel.dataset.stale='false';panel.replaceChildren();
  if(!entries.length)return;
  panel.append(node('h3','跨角色工单与移交'));
  const warning=node('p','工单已有更新，请读取当前责任版本后再移交。','transfer-version-note muted');warning.hidden=true;
  panel.append(warning,button('读取当前工单',()=>{delete panel.dataset.employee;renderMemberWorkRequests(snapshot.team?.employees.find(item=>item.id===person.id)||person);}));
  for(const {project,work} of entries) {
    const row=entry(work.deliverable,project.title+' · '+({proposed:'等待接受',accepted:'已接受',blocked:'需处理',completed:'已交付',cancelled:'已取消',expired:'已到期',rejected:'未接受'}[work.state]||work.state)
      +' · 责任版本 '+work.assignmentVersion);
    row.append(node('p','验收要求 · '+work.expected),node('p','原预算 '+work.maxUnits+' 单位 · 截止 '+date(work.deadline),'muted'));
    if(work.leadEmployeeId){const lead=node('p','当前牵头 · ');lead.append(employeeLink(work.leadEmployeeId));row.append(lead);}
    for(const change of work.assignmentHistory ?? [])row.append(node('p',date(change.createdAt)+' · '+(change.fromSnapshot?.name||change.fromEmployeeId)
      +' → '+(change.toSnapshot?.name||change.toEmployeeId)+' · '+change.reason,'muted'));
    if(work.leadEmployeeId===person.id && work.transferable) {
      const form=node('form',undefined,'dialog-form'),fields=node('fieldset');form.append(fields);
      const people=(snapshot.team?.employees??[]).filter(member=>member.status==='active' && member.id!==person.id && workRoleMatches(member,work.toRole));
      const teams=(snapshot.team?.teams??[]).filter(team=>team.enabled && people.some(member=>member.department===team.department));
      const recipient=labField(fields,'明确的接手人或团队','recipient','select','',{required:true,choices:[['','选择接手目标'],
        ...people.map(member=>['employee:'+member.id,member.name+' · '+rolesText(member)]),...teams.map(team=>['team:'+team.id,team.name+' · 按适岗默认收单'])]});
      const reason=labField(fields,'移交依据与需要接续的工作','reason','textarea','',{required:true,maxLength:2000});
      const submit=node('button','确认移交原工单');fields.append(submit);
      fields.append(node('p','保持原工单、依赖、期限和授权；已经消耗的执行预算保留，移交本身不会重跑已结束的执行。','muted'));
      form.onsubmit=async event=>{
        event.preventDefault();if(fields.disabled)return;
        const session=generation;fields.dataset.pending='true';fields.disabled=true;
        try{
          const [recipientType,recipientId]=recipient.value.split(':');
          const payload={projectId:project.id,requestId:work.id,expectedAssignmentVersion:work.assignmentVersion,recipientType,recipientId,reason:reason.value.trim()};
          const result=await mutation('/v1/work-requests/transfer',{...payload,transferId:stableRequestId(form,payload)},'原工单已移交，新牵头人与历史责任都已记录。');
          if(session!==generation)return;
          if(!result.readyToSchedule)notice('原工单已移交；已结束执行的产物与预算保留，需要新的执行范围时再请秘书确认。');
          delete panel.dataset.employee;render();
        }catch(error){if(session===generation)notice(error.message,true);}
        finally{if(session===generation){delete fields.dataset.pending;fields.disabled=panel.dataset.stale==='true';}}
      };
      row.append(form);
    }else if(work.leadEmployeeId===person.id && !['completed','cancelled','expired','rejected'].includes(work.state)) {
      row.append(node('p',reasons[work.transferBlockedReason]||'请跟秘书核对这个工单的后续处理。','muted'));
      const link=node('a','请秘书处理');link.href='#/secretary';row.append(link);
    }
    panel.append(row);
  }
}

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

// A topic round is one line wherever it appears; its candidates, reasons and article live on the 选题 page.
function topicReportCard(report) {
  const card = node('a', undefined, 'topic-report' + (report.state === 'open' ? ' open' : ''));
  card.href = '#/topics/' + encodeURIComponent(report.reportId);
  const options = report.decision?.options ?? [];
  const recommended = options.filter(option => option.id === report.decision?.recommendedOptionId || option.cost?.startsWith('推荐')).length;
  const round = (snapshot.topicRounds?.rounds ?? []).find(item => item.reportId === report.reportId);
  const chosen = options.find(option => option.id === (round?.chosenOptionId ?? (snapshot.operations?.drafts ?? []).find(item => item.reportId === report.reportId)?.optionId));
  const [status, tone] = topicStatus({ ...report, chosenOptionId: chosen?.id ?? round?.chosenOptionId ?? null });
  const head = node('span', undefined, 'topic-report-head');
  head.append(node('strong', dayLabel(topicDay(report)) + ' 的选题'), node('span', status, 'topic-report-state ' + tone));
  card.append(head, node('small', options.length + ' 个候选 · 推荐 ' + recommended + ' 个'
    + (report.state === 'open' ? ' · ' + date(report.decision.expiresAt) + ' 前选' : '')));
  if (chosen) card.append(node('span', '已选「' + chosen.label + '」', 'topic-report-chosen'));
  card.append(node('span', '看选题 →', 'topic-report-go'));
  return card;
}
const isTopicReport = report => report.department === 'operations' && report.factKey?.startsWith('wechat-topics-');

function reportCard(report) {
  if (isTopicReport(report)) {
    const topic = topicReportCard(report);
    if (report.state === 'open') topic.dataset.due = report.decision.expiresAt;
    return topic;
  }
  const subject = departments[report.department] + ' · ' + projectName(report.projectId);
  const card = entry(subject + ' · ' + reportKinds[report.kind], report.summary, 'card' + (report.state === 'open' ? ' decision' : ''));
  card.append(node('p', '上报于 ' + date(report.createdAt), 'muted'));
  const work = snapshot.team?.jobs.find(job => job.id === report.causationId || job.id === report.reportId);
  if (work) card.append(employeeLink(work.employeeId));
  if (report.state === 'open') {
    card.dataset.due = report.decision.expiresAt;
    // The Owner answers in conversation; the secretary records his choice. Nothing here waits for a click.
    const options = node('ol', undefined, 'report-options');
    for (const option of report.decision.options) {
      // A topic round may recommend several candidates; each says so in its cost.
      const recommended = option.id === report.decision.recommendedOptionId || option.cost.startsWith('推荐');
      const item = node('li', option.label + (recommended ? ' · 部门推荐' : ''), recommended ? 'recommended' : undefined);
      item.append(node('small', ' 代价 ' + option.cost + ' · ' + option.consequence, 'muted'));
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
  const spokenBriefs = new Set((snapshot.secretaryChat?.messages ?? []).filter(message => message.origin === 'event' && message.reply)
    .map(message => message.reply.trim()));
  const lastDelivery = new Map(feed.flatMap(item => (item.reports ?? []).map(report => [report.reportId, item.sequence])));
  const timeline = feed.flatMap(item => {
    if (item.kind === 'directive') {
      const receipt = item.directive;
      // Choosing the research folder in settings hands the 实验室 project to the lab; that is setup, not a word he gave.
      if (receipt.directiveId?.startsWith('lab-handover-')) return [];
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
    // A brief the secretary spoke is already in the conversation as her reply; show its words once.
    if (item.note && !spokenBriefs.has(item.note.trim())) group.append(markdown(item.note, 'brief-note'));
    group.append(...reports.map(report => reportCard(report)));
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

const openDrafts = new Map();
function publicationCard(item, className) {
  const card = entry('模拟发布待审批 · ' + projectName(item.projectId),
    item.channelId + ' · ' + item.publicationId + ' · 有效至 ' + date(item.expiresAt), className);
  card.dataset.due = item.expiresAt;
  // The Owner can read the exact draft here; approving or sending it back is said to the secretary.
  // Refreshes redraw the card, so an open draft and its text are remembered by publication.
  const key = item.projectId + '/' + item.publicationId + '/' + item.digest;
  const draft = node('details', undefined, 'publication-draft');
  const content = node('pre', openDrafts.get(key) ?? '正在读取原稿…');
  draft.append(node('summary', '看原稿'), content);
  draft.open = openDrafts.has(key);
  draft.ontoggle = async () => {
    if (!draft.open) { openDrafts.delete(key); return; }
    if (openDrafts.get(key)) return;
    openDrafts.set(key, '');
    try {
      const preview = await request('/v1/projects/' + encodeURIComponent(item.projectId) + '/publications/'
        + encodeURIComponent(item.publicationId) + '/preview');
      if (preview.digest !== item.digest) throw new Error(reasons.publication_not_approvable);
      content.textContent = preview.content;
      if (openDrafts.has(key)) openDrafts.set(key, preview.content);
    } catch (error) { content.textContent = error.message; }
  };
  card.append(draft, node('p', '看过后跟秘书说「批准」或「打回」就行。', 'muted'));
  return card;
}

const actionStates = { done: '已执行', denied: '没执行', dismissed: '不用了', expired: '已过期，要做就再跟秘书说一次' };

// What the secretary was handed carries project and option ids for her tools; the Owner reads only the words.
const noteText = text => text.split('\n').map(line => line.replace(/（等他定，汇报 [^）]*）$/, '').replace(/（[\w.-]+）：/, '：')).join('\n');

// What a department handed back is written for the secretary. The Owner sees one line; the full text stays one click away.
function departmentNote(text) {
  const plain = noteText(text), match = /^(.{1,40}?：[^「\n]{1,80}?)「[\s\S]*?」([^。\n]{1,20})。/.exec(plain);
  const note = node('details', undefined, 'department-report muted');
  note.append(node('summary', match ? match[1].replace(/（[\w.-]+）$/, '') + ' · ' + match[2] : plain.split('\n')[0].slice(0, 80)),
    node('p', plain));
  return note;
}

// Pictures are fetched with the control token, so they load as blobs; each one is fetched once per page.
const ownerImageUrls = new Map();
function ownerImage(messageId, position) {
  const img = document.createElement('img');
  img.alt = '你发的图片 ' + position;
  const key = messageId + '/' + position;
  const show = url => { img.src = url; img.onclick = () => window.open(url, '_blank'); };
  if (ownerImageUrls.has(key)) ownerImageUrls.get(key).then(show, () => {});
  else {
    const loading = fetch('/v1/secretary/messages/' + encodeURIComponent(messageId) + '/images/' + position,
      { headers: { Authorization: 'Bearer ' + token } })
      .then(response => { if (!response.ok) throw new Error('HTTP ' + response.status); return response.blob(); })
      .then(blob => URL.createObjectURL(blob));
    loading.catch(() => ownerImageUrls.delete(key));
    ownerImageUrls.set(key, loading);
    loading.then(show, () => {});
  }
  return img;
}

function ownerTurn(message) {
  if (!message.images?.length) return node('p', message.text, 'owner-message');
  const turn = node('div', undefined, 'owner-turn');
  const pictures = node('div', undefined, 'owner-images');
  pictures.append(...message.images.map(image => ownerImage(message.id, image.position)));
  turn.append(pictures);
  if (message.text) turn.append(node('p', message.text, 'owner-message'));
  return turn;
}

function secretaryChat() {
  // A report that already shows as a card in the timeline needs no second line for the same words.
  const carded = (snapshot.secretary?.entries ?? []).flatMap(item => item.reports ?? []).map(report => report.summary?.slice(0, 40)).filter(Boolean);
  const messages = snapshot.secretaryChat?.messages ?? [];
  const firstPending = messages.find(message => message.state === 'thinking');
  const suspended = Boolean(snapshot.secretaryChat?.waiting || secretaryReadUnavailable);
  const active = snapshot.secretaryChat?.activeMessageIds;
  // One typing indicator per admitted batch, at the message where its reply will appear.
  const lastActive = Array.isArray(active)
    ? messages.findLast(message => message.state === 'thinking' && active.includes(message.id)) : undefined;
  return messages.flatMap(message => {
    if (message.origin === 'department' && message.state !== 'thinking' && carded.some(summary => noteText(message.text).includes(summary)))
      return message.reply ? [[message.answeredAt ?? message.createdAt + 1, replyOf(message)]] : [];
    // Department reports and briefs are not the Owner's words; they show as small notes above what she says about them.
    const items = [[message.createdAt, message.origin === 'owner' ? ownerTurn(message)
      : message.origin === 'department' ? departmentNote(message.text)
      : node('p', noteText(message.text), 'event-note muted')]];
    if (message.state === 'thinking') {
      if (suspended) {
        items.push([message.createdAt + 1, node('p', secretaryReadUnavailable ? '状态待更新'
          : message.id === firstPending?.id ? '等待核对上一轮' : '已收到 · 暂在排队', 'reply secretary-queue-note')]);
        return items;
      }
      if (message.id !== lastActive?.id) {
        const label = !Array.isArray(active) ? '已收到 · 处理状态待确认'
          : active.includes(message.id) ? '与后续消息一起处理' : '已收到 · 暂在排队';
        items.push([message.createdAt + 1, node('p', label, 'reply secretary-queue-note')]);
        return items;
      }
      const typing = node('p', undefined, 'reply typing');
      typing.append(node('i'), node('i'), node('i'), node('span', message.origin === 'department' ? '秘书在看部门交上来的事…' : '秘书正在想…'));
      items.push([message.createdAt + 1, typing]);
      return items;
    }
    items.push([message.answeredAt ?? message.createdAt + 1, replyOf(message)]);
    if (message.delegationResult) {
      const result = node('section', undefined, 'reply secretary-reply');
      for (const line of message.delegationResult.text.split('\n')) {
        const paragraph = node('p');
        ticketLinks(paragraph, line);
        result.append(paragraph);
      }
      addTicketStatusActions(result);
      items.push([message.delegationResult.createdAt, result]);
    }
    return items;
  });
}

// Mirrors the daemon's guard for replies saved before it existed: the agent's own planning notes are not a reply.
const workingNotes = text => {
  const letters = text.match(/[A-Za-z\u4e00-\u9fff]/g)?.length ?? 0;
  const chinese = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  return letters > 40 && chinese / letters < 0.3
    && /\b(?:let me|let's|i(?:'ll| will| need to| should)|now the time is|the event (?:says|asks)|context refreshed)\b/i.test(text);
};
function replyOf(message) {
  const reply = node('section', undefined, 'reply secretary-reply');
  const notes = workingNotes(message.reply ?? '');
  const content = markdown(notes ? '秘书没有另外总结，汇报在上面。' : message.reply,
    message.state === 'failed' || message.state === 'needs_reconciliation' || notes ? 'muted' : undefined);
  addTicketStatusActions(content);
  reply.append(content);
  if (message.delegationProgress?.length) {
    const progress=node('section');
    progress.append(node('p', '办单进展（不等于开工）', 'muted'));
    for (const line of message.delegationProgress) {
      const paragraph=node('p');
      ticketLinks(paragraph,line);
      progress.append(paragraph);
    }
    addTicketStatusActions(progress);
    reply.append(progress);
  }
  // What she handed on is drawn as a relay to the person doing it; anything else stays a plain note. Nothing here waits for a click.
  reply.append(...relays(message));
  for (const action of message.actions.filter(item => !relayOf(item))) {
    const row = node('div', undefined, 'secretary-action');
    row.append(node('span', action.label), node('small', (actionStates[action.status] ?? action.status) + (action.reason ? '：' + action.reason : ''), 'muted'));
    reply.append(row);
  }
  return reply;
}

// ---------- Relay: what the secretary handed to whom, drawn as a hand-off from you to the person doing it ----------
const relayIcons = {
  engineering:'<svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/></svg>',
  operations:'<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>',
  lab:'<svg viewBox="0 0 24 24"><path d="M9 3h6M10 3v6l-5.5 9.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3"/><path d="M7.5 15h9"/></svg>',
};
const relayTones = { engineering:'var(--accent)', operations:'var(--attn)', lab:'var(--purple)' };
const liveJobStates = new Set(['queued','running','awaiting_resource','awaiting_worker','unknown_start']);
/** Whether its worker is at work: only when the ticket board also shows the job as In Progress. A job that waits for
 * quota (等额度) or its turn in the queue is Todo on the board, so it must not count as someone working here either. */
const jobWorking = job => job.issueStatus ? job.issueStatus.status === 'in_progress' : liveJobStates.has(job.state);
const relayPlayed = new Set(), relayNodes = new Map(), relayOpen = new Map();
let relayLatest = null;
// The newest answeredAt in the first snapshot; only replies answered after it play their hand-off.
let relaySeenUpTo = null;

function teamMember(id) { return id ? (snapshot.team?.employees ?? []).find(person => person.id === id) : undefined; }
// What the secretary calls the Owner. Page labels name his role, 老板, whatever he is called.
function ownerTitle() { return snapshot.ownerTitle?.title || '老板'; }
function secretaryName() {
  const people = snapshot.team?.employees ?? [];
  return people.find(person => person.id === snapshot.team?.secretaryId)?.name || '秘书';
}
// A choice names the report it answers; the report says which project it belongs to.
function actionProject(action) {
  if (action.projectId) return action.projectId;
  const reports = [...(snapshot.secretary?.entries ?? []).flatMap(item => item.reports ?? []), ...(snapshot.secretary?.olderPending ?? [])];
  return reports.find(report => report.reportId === action.reportId)?.projectId ?? null;
}
function projectDepartment(id) { return projects().find(project => project.id === id)?.departmentStatus?.department ?? null; }
function teamLead(department) {
  const team = (snapshot.team?.teams ?? []).find(item => item.department === department && item.enabled);
  return teamMember(team?.defaultEmployeeId);
}
const initial = name => [...String(name || '?').trim()][0];

// Reads only recorded facts: the action she took, the project's department and, for engineering work, the job and its worker.
function relayOf(action) {
  if (action.type === 'notify' || action.type === 'quiet') return null;
  const directive = { choose:'记下你的选择', continue:'继续推进', pause:'暂停', resume:'恢复推进', stop:'不再推进' }[action.type];
  const department = action.type === 'idea' ? 'lab' : action.type === 'publish' || action.type === 'topics' ? 'operations'
    : projectDepartment(actionProject(action)) ?? (action.type === 'work' || action.type === 'review' ? 'engineering' : null);
  // Jobs come newest first. Older actions carry no job id, so a work order falls back to its project and goal; a review never guesses.
  const jobs = snapshot.team?.jobs ?? [];
  const job = action.jobId ? jobs.find(item => item.id === action.jobId)
    : action.type === 'work' ? jobs.find(item => item.projectId === action.projectId && item.goal?.trim() === action.goal?.trim()) : undefined;
  const worker = directive ? undefined : teamMember(job?.employeeId) ?? (department ? teamLead(department) : undefined);
  const tool = agents[job?.runtime ?? job?.requestedRuntime];
  const doing = action.type === 'work' ? (job ? (jobStates[job.state] ?? job.state) : '待接单')
    : action.type === 'review' ? '收到你的评审' : action.type === 'publish' ? '上传草稿' : action.type === 'topics' ? '出选题'
    : action.type === 'idea' ? '只记原话，不调研' : '';
  const project = actionProject(action);
  const title = action.type === 'idea' ? '想法' : project ? projectName(project) : '';
  const outcome = action.status === 'denied' ? 'denied' : action.status === 'proposed' ? 'proposed'
    : action.status === 'done' && job && liveJobStates.has(job.state) ? 'live'
    : action.status === 'done' && job?.state === 'interrupted' ? 'stalled' : action.status === 'done' ? 'done' : 'off';
  const handed = { work:'派工', review:'转达评审', publish:'交运营', topics:'交运营', idea:'交实验室' }[action.type] ?? directive ?? '';
  return { department, worker, tool, doing, title, outcome, handed, directive,
    label:headline(action.label, 60), reason:action.reason ? humanize(action.reason) : '' };
}

function relayStop(tone, face, name, role, extra) {
  const stop = node('div', undefined, 'relay-stop');
  stop.style.setProperty('--tone', tone);
  const avatar = node('div', undefined, 'relay-face');
  if (face.startsWith('<svg')) avatar.innerHTML = face; else avatar.textContent = face;
  stop.append(avatar, node('strong', name), node('small', role));
  if (extra) stop.append(node('span', extra, 'relay-tool'));
  stop.append(node('span', '', 'relay-state'));
  return stop;
}
function relayLink(label) {
  const link = node('div', undefined, 'relay-link');
  link.append(node('i', '', 'relay-line'), node('i', '', 'relay-fill'), node('i', '', 'relay-dot'), node('i', '', 'relay-back'), node('span', label, 'relay-label'));
  return link;
}

function relayCard(flow) {
  const card = node('section', undefined, 'relay');
  const tone = relayTones[flow.department] ?? 'var(--accent)';
  card.style.setProperty('--tone', tone);
  const head = node('button', undefined, 'relay-head');
  head.type = 'button';
  const chain = node('span', undefined, 'relay-chain');
  const people = [['你', 'var(--blue)'], [initial(secretaryName()), 'var(--accent)']];
  if (flow.department && flow.outcome !== 'denied') people.push([relayIcons[flow.department] ?? '', tone]);
  if (flow.worker && flow.outcome !== 'denied') people.push([initial(flow.worker.name), tone]);
  people.forEach(([face, color], index) => {
    if (index) chain.append(node('em'));
    const chip = node('i'); chip.style.setProperty('--tone', color);
    if (face.startsWith('<svg')) chip.innerHTML = face; else chip.textContent = face;
    chain.append(chip);
  });
  // The status is filled in by relayStates, so a reused card follows the job as it finishes or stops.
  head.append(node('span', '▾', 'relay-toggle'), chain, node('strong', flow.title || flow.handed, 'relay-title'), node('span', flow.label, 'relay-summary'),
    node('span', '', 'relay-status'));
  const track = node('div', undefined, 'relay-track');
  const stops = [relayStop('var(--blue)', '你', '你', '老板'), relayStop('var(--accent)', initial(secretaryName()), secretaryName(), '秘书')];
  const links = [relayLink('你的话')];
  if (flow.department && flow.outcome !== 'denied') {
    links.push(relayLink(flow.handed));
    stops.push(relayStop(tone, relayIcons[flow.department] ?? '', departments[flow.department], flow.directive ? '记入项目' : '找承办人'));
  }
  if (flow.worker && flow.outcome !== 'denied') {
    links.push(relayLink(flow.directive ? '' : '承办'));
    stops.push(relayStop(tone, initial(flow.worker.name), flow.worker.name, rolesText(flow.worker), flow.tool));
  }
  stops.forEach((stop, index) => { if (index) track.append(links[index - 1]); track.append(stop); });
  card.append(head, track);
  head.onclick = () => { card.classList.toggle('compact'); relayOpen.set(card.dataset.key, !card.classList.contains('compact')); };
  return card;
}

// States are written straight onto the stops, so a refresh updates a running hand-off without replaying it.
const relayStatusWords = { done:'✓ 已交出', live:'进行中', stalled:'中断了', denied:'没办成', proposed:'等你说一声', off:'' };
function relayStates(card, flow) {
  const status = card.querySelector('.relay-status');
  status.textContent = relayStatusWords[flow.outcome];
  status.className = 'relay-status ' + flow.outcome;
  status.hidden = !status.textContent;
  const stops = card.querySelectorAll('.relay-stop'), last = stops.length - 1;
  const words = ['', flow.outcome === 'denied' ? flow.reason || '没办成' : flow.outcome === 'proposed' ? '等你说一声再办' : flow.handed];
  if (stops.length > 2) words.push(flow.worker ? '牵头：' + flow.worker.name : flow.directive ?? '');
  if (stops.length > 3) words.push(flow.outcome === 'stalled' ? '执行被中断' : flow.doing);
  stops.forEach((stop, index) => {
    stop.querySelector('.relay-state').textContent = words[index] ?? '';
    stop.classList.toggle('busy', index === last && flow.outcome === 'live');
    // Until the Owner says yes, nothing has left the secretary: only "you" is done, she waits, the rest stays idle.
    const reached = flow.outcome === 'proposed' ? index < 1 : index < last || flow.outcome === 'done';
    stop.classList.toggle('done', reached);
    stop.classList.toggle('waiting', flow.outcome === 'proposed' && index === 1);
    stop.classList.toggle('idle', flow.outcome === 'proposed' && index > 1);
    stop.classList.toggle('stalled', flow.outcome === 'stalled' && index === last);
    stop.classList.toggle('stopped', index === 1 && flow.outcome === 'denied');
  });
  card.classList.toggle('denied', flow.outcome === 'denied');
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function relayPlay(card, flow) {
  card.classList.add('playing');
  const stops = [...card.querySelectorAll('.relay-stop')], links = [...card.querySelectorAll('.relay-link')];
  stops.forEach(stop => stop.classList.add('dim'));
  stops[0].classList.remove('dim');
  for (let index = 0; index < links.length; index++) {
    links[index].classList.add('go');
    pulseTeam(index === 1 ? flow.department : index === 2 ? flow.worker?.id : null);
    await pause(560);
    stops[index + 1].classList.remove('dim');
    stops[index + 1].classList.add('arrive');
    await pause(420);
  }
  if (flow.outcome === 'done') for (const link of links.slice().reverse()) { link.classList.add('back'); await pause(300); }
  card.classList.remove('playing');
}

// One card per thing she handed on. The newest reply's cards stay open; earlier ones fold into a one-line receipt.
function relays(message) {
  const flows = (message.actions ?? []).map(relayOf).filter(Boolean);
  if (!flows.length) return [];
  // Both sides of the comparison are the daemon's clock, so a skewed client clock neither hides nor replays a hand-off.
  const fresh = relaySeenUpTo !== null && (message.answeredAt ?? 0) > relaySeenUpTo;
  const motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  return flows.map((flow, index) => {
    const key = message.id + ':' + index;
    let card = relayNodes.get(key);
    if (!card || card.dataset.shape !== JSON.stringify([flow.department, flow.worker?.id, flow.outcome === 'denied'])) {
      card = relayCard(flow);
      card.dataset.key = key;
      card.dataset.shape = JSON.stringify([flow.department, flow.worker?.id, flow.outcome === 'denied']);
      relayNodes.set(key, card);
    }
    relayStates(card, flow);
    card.classList.toggle('compact', !(relayOpen.get(key) ?? message.id === relayLatest));
    if (fresh && motion && !relayPlayed.has(key)) { relayPlayed.add(key); void relayPlay(card, flow); }
    relayPlayed.add(key);
    return card;
  });
}

// Who is at work right now, by department, from the jobs and drafts the daemon recorded.
// A hand-off names its writer: she is at work only while the draft is pending or running in the write stage, not when blocked or under review.
const draftActive = new Set(['pending','running']);
/** Who is at work right now, per active employee: one reading shared by 公司此刻 and 进行中 so they never disagree. */
function workNow() {
  const people = snapshot.team?.employees ?? [];
  const jobs = snapshot.team?.jobs ?? [], drafts = snapshot.team?.drafts ?? [];
  // Ordinary articles are content jobs: the author is at work while it is written, the reviewer while it is reviewed.
  // A draft whose missed turn DSH still runs counts as at work too.
  const articles = snapshot.operations?.jobs ?? [];
  const stillRunning = new Set((snapshot.operations?.drafts ?? []).filter(item => item.turnRunning).map(item => item.directiveId));
  const ideas = snapshot.lab?.ideas ?? [];
  const articleFor = person => articles.find(item => (draftActive.has(item.state) || stillRunning.has(item.draftId))
    && (item.stage === 'write' ? item.leadEmployeeId : item.reviewerEmployeeId) === person.id);
  return people.filter(person => person.status === 'active').map(person => {
    const job = jobs.find(item => item.employeeId === person.id && jobWorking(item));
    const draft = drafts.find(item => item.employeeId === person.id && item.stage === 'write' && draftActive.has(item.state));
    const article = draft ? undefined : articleFor(person);
    // Lab research runs as an exploration attempt, not a team job: its researcher is at work while the research is in
    // progress or queued; research whose outcome is unknown and not running is stuck, not work.
    const research = job || draft || article ? undefined : ideas.find(idea => idea.employeeId === person.id
      && (idea.status === 'in_progress' || ['queued', 'claimed', 'launch_committed'].includes(idea.attemptState)));
    const doing = job ? headline(job.goal, 14) + (job.runtime ? ' · ' + agents[job.runtime] : '') : draft ? '写稿' + (draft.runtime ? ' · ' + agents[draft.runtime] : '')
      : article ? (article.stage === 'write' ? '写稿' : '审稿') + (article.actualRuntime ? ' · ' + agents[article.actualRuntime] : '')
      : research ? (research.status === 'in_progress' ? '研究 · ' : '排队研究 · ') + headline(research.text, 12) : '空闲';
    return { person, doing, working: Boolean(job || draft || article || research) };
  });
}
function renderTeamNow() {
  const work = workNow();
  const sections = ['engineering', 'operations', 'lab'].map(department => {
    const members = work.filter(item => item.person.department === department);
    if (!members.length) return null;
    const row = node('div', undefined, 'team-now-row');
    row.dataset.department = department;
    row.style.setProperty('--tone', relayTones[department]);
    const head = node('div', undefined, 'team-now-head');
    const icon = node('span'); icon.innerHTML = relayIcons[department];
    const grid = node('div', undefined, 'team-now-grid');
    let busy = 0;
    for (const { person, doing, working } of members) {
      if (working) busy++;
      const mate = node('a', undefined, 'team-now-mate' + (working ? ' working' : ''));
      mate.href = '#/employees/' + person.id;
      mate.dataset.employee = person.id;
      const text = node('span');
      text.append(node('strong', person.name), node('small', doing));
      mate.append(node('i', initial(person.name)), text);
      grid.append(mate);
    }
    head.append(icon, node('span', departments[department]), node('small', busy ? busy + ' 人在做' : '都空闲'));
    row.append(head, grid);
    return row;
  }).filter(Boolean);
  fill('team-now', sections, '还没有部门成员。');
}
function pulseTeam(key) {
  if (!key) return;
  const value = CSS.escape(key);
  const target = byId('team-now')?.querySelector(`[data-department="${value}"], [data-employee="${value}"]`);
  if (!target) return;
  target.classList.remove('pulse'); void target.offsetWidth; target.classList.add('pulse');
  target.closest('.team-now-row')?.classList.add('pulse');
  setTimeout(() => { target.classList.remove('pulse'); target.closest('.team-now-row')?.classList.remove('pulse'); }, 1400);
}

// ---- 选题：one round's full candidate list, what was recommended and why, what was left out, and what became an article.
// Rounds arrive in the order they were made, which is not the order of their days when a backlog is caught up,
// so every user of this list gets them newest day first.
function topicReports() {
  return [...(snapshot.topicRounds?.rounds ?? [])].sort((left, right) => topicDay(right).localeCompare(topicDay(left)));
}
function topicDay(report) { return report.factKey.slice('wechat-topics-'.length, 'wechat-topics-'.length + 10); }
const dayLabel = day => { const [y, m, d] = day.split('-').map(Number); return m + '/' + d + ' ' + new Intl.DateTimeFormat('zh-CN', { weekday: 'short' }).format(new Date(y, m - 1, d)); };
// One line per round: still to choose, what the chosen article is doing now, or left to expire.
function topicStatus(report) {
  if (report.state === 'open') return ['待你选', 'open'];
  if (report.state === 'expired') return ['过期', 'expired'];
  const draft = (snapshot.operations?.drafts ?? []).find(item => item.reportId === report.reportId && (!report.chosenOptionId || item.optionId === report.chosenOptionId));
  if (!draft) return [report.state === 'answered' ? '已选' : '只是汇报', 'answered'];
  const facts = articleFacts(draft.directiveId);
  const cancellation = articleCancellation(facts);
  if (cancellation) return [cancellation, 'answered'];
  const progress = articleProgress(facts);
  return [articleProgressLabel(progress, true), progress.stuck ? 'stuck' : 'answered'];
}
// The round's summary is the only record of the readings left out; each is "name（reason）" separated by "；".
function topicLeftOut(summary) {
  const match = /没写成候选的\s*\d+\s*条：([\s\S]*)$/.exec(summary ?? '');
  if (!match) return [];
  return match[1].replace(/。\s*$/, '').split(/；/).map(item => /^(.*?)（([^（）]*)）$/.exec(item.trim()) ?? [null, item.trim(), '']).filter(item => item[1])
    .map(([, name, why]) => ({ name, why }));
}
function renderTopics(reportId) {
  const all = topicReports();
  // Without a day in the address the page opens on the newest round, which is today's when today has one.
  const report = reportId ? all.find(item => item.reportId === reportId) : all[0];
  // Each WeChat project has its own rounds for the same days, so the strip and the picker follow one project at a time.
  const channel = report?.projectId ?? all[0]?.projectId;
  const rounds = all.filter(item => item.projectId === channel);
  const channels = [...new Set(all.map(item => item.projectId))];
  const page = byId('topics-body');
  const switcher = channels.length > 1 ? [node('span', undefined, 'topic-channels')] : [];
  for (const projectId of channels.length > 1 ? channels : []) {
    const link = node('a', projectName(projectId), 'topic-channel');
    link.href = '#/topics/' + encodeURIComponent(all.find(item => item.projectId === projectId).reportId);
    if (projectId === channel) link.setAttribute('aria-current', 'page');
    switcher[0].append(link);
  }
  byId('topic-days').replaceChildren(...switcher, ...rounds.slice(0, 14).map(item => {
    const [label, tone] = topicStatus(item);
    const chip = node('a', undefined, 'topic-day ' + tone);
    chip.href = '#/topics/' + encodeURIComponent(item.reportId);
    if (item === report) chip.setAttribute('aria-current', 'page');
    chip.append(node('strong', dayLabel(topicDay(item))), node('small', label));
    return chip;
  }));
  const pick = byId('topic-day-pick');
  pick.dataset.project = channel ?? '';
  if (rounds.length) { pick.min = topicDay(rounds.at(-1)); pick.max = topicDay(rounds[0]); }
  if (report && document.activeElement !== pick) pick.value = topicDay(report);
  if (!report) {
    byId('topics-title').textContent = '选题'; byId('topics-meta').replaceChildren();
    page.replaceChildren(node('p', rounds.length ? '找不到这轮选题。' : '还没有选题。', 'muted'));
    byId('topics-talk').hidden = true;
    return;
  }
  const day = topicDay(report);
  byId('topics-title').textContent = day + ' 的选题';
  const round = snapshot.operations?.topicRounds?.find(item => item.reportId === report.reportId);
  const drafts = (snapshot.operations?.drafts ?? []).filter(item => item.reportId === report.reportId);
  const options = report.decision?.options ?? [];
  const recommended = option => option.id === report.decision?.recommendedOptionId || option.cost?.startsWith('推荐');
  const read = /读了[^，。]*?(\d+)\s*条/.exec(report.summary ?? '')?.[1], unread = /(\d+)\s*条没读到正文/.exec(report.summary ?? '')?.[1];
  const meta = byId('topics-meta');
  meta.replaceChildren();
  const fact = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), typeof value === 'string' ? document.createTextNode(value) : value); meta.append(item); };
  fact('收录', read ? read + ' 条' : report.evidenceRefs.length + ' 条');
  fact('没读到正文', unread ? unread + ' 条' : '');
  fact('候选', options.length + ' 个');
  fact('推荐', options.filter(recommended).length + ' 个');
  fact('工具', round?.actualRuntime ? agents[round.actualRuntime] ?? round.actualRuntime : '');
  fact('状态', report.state === 'open' ? '等你选 · ' + date(report.decision.expiresAt) + ' 前' : report.state === 'answered' ? '已决定' : report.state === 'expired' ? '已过期，搁置' : '');

  const grid = node('div', undefined, 'topic-grid');
  options.forEach((option, index) => {
    const draft = drafts.find(item => item.optionId === option.id);
    const picked = report.chosenOptionId === option.id || Boolean(draft);
    const card = node('article', undefined, 'topic-card' + (recommended(option) ? ' recommended' : '') + (picked ? ' chosen' : ''));
    const head = node('div', undefined, 'topic-card-head');
    head.append(node('span', String(index + 1).padStart(2, '0'), 'topic-no'));
    if (picked) head.append(node('span', '已选', 'topic-badge chosen'));
    else if (recommended(option)) head.append(node('span', '推荐', 'topic-badge'));
    card.append(head, node('h3', option.label), node('p', option.consequence));
    const basis = option.cost?.replace(/^推荐\s*·\s*/, '');
    if (basis) card.append(node('small', basis, 'muted'));
    if (draft) {
      // The chosen topic carries its article's progress, and the whole strip opens the article.
      const facts = articleFacts(draft.directiveId), progress = articleProgress(facts);
      const cancellation = articleCancellation(facts);
      const strip = node('a', undefined, 'topic-draft' + (!cancellation && progress.stuck ? ' stuck' : ''));
      strip.href = '#/article/' + encodeURIComponent(draft.directiveId);
      const bar = node('span', undefined, 'draft-steps');
      articleSteps.forEach((step, at) => bar.append(node('i', '', at < progress.at ? 'done' : at === progress.at ? 'current' : '')));
      const where = articleProgressLabel(progress);
      const top = node('span', undefined, 'topic-draft-top');
      top.append(node('strong', facts.title), node('span', '看稿 →'));
      strip.append(top);
      if (!cancellation) strip.append(bar);
      strip.append(node('small', cancellation || where));
      card.append(strip);
    } else if (picked) {
      card.append(node('small', '已选，还没开始写。', 'muted'));
    } else if (report.state === 'open') {
      card.append(button('就写这个', () => { const say = byId('topics-say'); say.value = '选题就写「' + option.label + '」'; say.focus(); }, 'secondary small'));
    }
    grid.append(card);
  });
  const parts = [grid];
  const leftOut = topicLeftOut(report.summary);
  if (leftOut.length) {
    const list = node('ul', undefined, 'topic-left');
    for (const item of leftOut) { const row = node('li'); row.append(node('strong', item.name), node('span', item.why)); list.append(row); }
    const section = node('section', undefined, 'topic-left-section');
    section.append(node('h3', '没写成候选的 ' + leftOut.length + ' 条'), list);
    parts.push(section);
  }
  page.replaceChildren(...parts);
  byId('topics-talk').hidden = report.state !== 'open';
}
byId('topic-day-pick').onchange = event => {
  const day = event.target.value, channel = event.target.dataset.project;
  const round = topicReports().find(item => topicDay(item) === day && (!channel || item.projectId === channel));
  if (round) location.hash = '#/topics/' + encodeURIComponent(round.reportId);
  else if (day) notice('这天没有选题。');
}

// ---- 看稿：one article on its own page, read as text or as the WeChat layout, with the review and a line to the secretary.
const articleSteps = ['选题', '写稿', '审稿（可选）', '你确认', '草稿箱', '发表'];
// The active stage names the next step, not necessarily a running action.
function articleProgressLabel({ at, stuck, label }, compact = false) {
  if (stuck) return '卡在' + articleSteps[at] + (compact ? '' : '：' + stuck);
  if (at >= articleSteps.length) return '已发表';
  if (label) return label;
  if (at === 4) return '上传状态待核对';
  if (at === 3) return '等你确认';
  if (at === 2) return '审稿中';
  return articleSteps[at] + '中';
}
const reviewCriteria = { factual_support: '事实有据', scope: '不越出选题', uncertainty: '不确定处写明', readability: '好读', editorial_style: '空话与重复' };
const reviewVerdicts = { pass: ['通过', 'pass'], revise: ['要改', 'revise'], unknown: ['没有结论', 'unknown'] };
const articleCache = new Map();
let articleMode = 'read', articleShown = null, articleQuote = '';
let articleLifecycle = null, articleLifecycleRevision = 0;

function cancelledDraft(draft, job) {
  return draft?.status === 'cancelled' || job?.cancellationState === 'cancelled' || job?.reason === 'cancelled';
}

function draftExitPending(job) {
  return ['draining', 'unknown'].includes(job?.cancellationState) || job?.reason === 'cancellation_pending';
}

function articleCancellation({draft, job}) {
  return cancelledDraft(draft, job) ? '已取消' : draftExitPending(job) ? '取消中 · 等待确认已停止' : '';
}

function readableArticleTitle(draft, job, confirmation, markdownText, source) {
  // A failed draft's detail is also used to store an internal execution reason.
  const heading = (markdownText ?? '').trimStart().split(/\r?\n/, 1)[0]
    ?.match(/^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/)?.[1]?.trim().slice(0, 160);
  const saved = draft?.detail?.trim();
  const isExecutionCode = draft?.state === 'failed'
    && (saved === job?.reason || /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|pending|interrupted|cancelled|failed)$/i.test(saved ?? ''));
  return heading || job?.title || confirmation?.title || (isExecutionCode ? '' : saved) || source?.title || '稿件';
}

function articleFacts(draftId) {
  const operations = snapshot.operations ?? {};
  const confirmation = operations.confirmedPublications?.find(item => item.draftId === draftId);
  const draft = operations.drafts?.find(item => item.directiveId === draftId)
    ?? (confirmation ? { state: 'written', detail: confirmation.title, publicationConfirmedAt: confirmation.confirmedAt ?? confirmation.publishedAt } : undefined);
  const job = operations.jobs?.find(item => item.draftId === draftId);
  const review = operations.contentReviews?.find(item => item.draftId === draftId);
  const publication = operations.publications?.find(item => item.draftId === draftId);
  return { draft, job, review, publication, confirmation, title: readableArticleTitle(draft, job, confirmation) };
}

// Where the article is in 选题 → 发表; a stuck step says why.
function articleProgress({ draft, job, review, publication }) {
  if (draft?.publicationConfirmedAt || publication?.phase === 'public_published') return { at: articleSteps.length, stuck: '' };
  if (publication && !(job?.stage === 'write' && job.state !== 'complete')) {
    if (publication.phase === 'draft_uploaded') return { at: 5, stuck: '', label: '在草稿箱，等你群发' };
    if (publication.phase === 'revising') return { at: 1, stuck: '', label: '改稿中' };
    if (publication.phase === 'uploading_draft') return { at: 4, stuck: '', label: '上传草稿中' };
    const at = { waiting_review: 2, awaiting_upload_approval: 3 }[publication.phase] ?? 4;
    if (publication.phase === 'upload_outcome_unknown') return { at, stuck: '上传结果待核对' };
    return { at, stuck: ['failed', 'held'].includes(publication.phase) ? (publication.phase === 'held' ? '暂缓上传' : '上传失败') : '' };
  }
  if (job?.stage === 'write') return { at: 1, stuck: job.state === 'blocked' ? humanize(job.reason ?? '') || '需要处理' : '' };
  if (job?.stage === 'review' && job.reason === 'revision_finalization') return { at: 3, stuck: '' };
  if (job?.stage === 'review' && job.state !== 'complete') return { at: 2, stuck: job.state === 'blocked' ? humanize(job.reason ?? '') || '需要处理' : '' };
  if (review?.result?.verdict === 'pass' || review?.state === 'passed') return { at: 3, stuck: '' };
  return { at: draft?.state === 'written' ? 3 : 1, stuck: '' };
}

// The WeChat layout is shown as the reader's phone would, without running anything in it: only text, layout tags,
// inline styles (copied through CSSOM) and embedded pictures survive; scripts, links and remote resources are dropped.
const layoutTags = new Set(['SECTION','DIV','P','SPAN','STRONG','EM','B','I','U','S','BR','HR','IMG','H1','H2','H3','H4','H5','H6','BLOCKQUOTE',
  'UL','OL','LI','FIGURE','FIGCAPTION','TABLE','THEAD','TBODY','TFOOT','TR','TD','TH','COLGROUP','COL','PRE','CODE','SUP','SUB','A','BODY']);
const droppedTags = new Set(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','TITLE','META','LINK','HEAD','TEMPLATE','NOSCRIPT','SVG','MATH','FORM','INPUT','BUTTON','TEXTAREA','SELECT','VIDEO','AUDIO']);
function layoutPreview(html, images = {}) {
  const copy = source => {
    if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.data);
    if (source.nodeType !== Node.ELEMENT_NODE || droppedTags.has(source.tagName.toUpperCase())) return null;
    const children = [...source.childNodes].map(copy).filter(Boolean);
    if (!layoutTags.has(source.tagName)) { const group = document.createDocumentFragment(); group.append(...children); return group; }
    const element = document.createElement(source.tagName === 'A' ? 'span' : source.tagName === 'BODY' ? 'div' : source.tagName.toLowerCase());
    const style = source.getAttribute('style');
    if (style) element.style.cssText = style;
    if (source.tagName === 'IMG') {
      // Inline pictures as they are; draft-relative ones only as the data the daemon read from the draft folder.
      const src = source.getAttribute('src') ?? '', local = Object.hasOwn(images, src) ? images[src] : '';
      if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) element.src = src;
      else if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(local)) element.src = local;
      element.alt = source.getAttribute('alt') ?? '';
      if (!element.style.maxWidth) element.style.maxWidth = '100%';
    }
    for (const name of ['colspan', 'rowspan']) if (/^\d{1,2}$/.test(source.getAttribute(name) ?? '')) element.setAttribute(name, source.getAttribute(name));
    element.append(...children);
    return element;
  };
  return copy(new DOMParser().parseFromString(html, 'text/html').body) ?? document.createTextNode('');
}

// A failed read is retried on the next refresh after a short pause, on reopening the article, or from its retry button.
const articleRetryMs = 10_000;
function loadArticle(draftId, version, retry = false) {
  const cached = articleCache.get(draftId);
  if (cached?.loading) return cached;
  if (cached && cached.version === version && (!cached.error || (!retry && Date.now() - cached.failedAt < articleRetryMs))) return cached;
  const entry = { version, loading: true, data: cached?.data ?? null, error: null };
  articleCache.set(draftId, entry);
  const session = generation;
  request('/v1/operations/drafts/' + encodeURIComponent(draftId) + '/article')
    .then(data => { entry.data = data; entry.error = null; })
    .catch(error => { entry.missing = error.code === 'draft_text_not_found'; entry.error = entry.missing ? '还没写出稿子。' : error.message; entry.failedAt = Date.now(); })
    .finally(() => { entry.loading = false; if (session === generation && selectRoute().draftId === draftId) render(); });
  return entry;
}

// The dashboard is a bounded recent view. Only an authenticated per-ID response can enable article actions.
function loadArticleLifecycle(draftId) {
  if (articleLifecycle?.draftId === draftId && articleLifecycle.revision === articleLifecycleRevision
    && articleLifecycle.session === generation) return articleLifecycle;
  const entry = { draftId, revision: articleLifecycleRevision, session: generation, data: null, error: false };
  articleLifecycle = entry;
  request('/v1/operations/drafts/' + encodeURIComponent(draftId) + '/lifecycle')
    .then(data => { if (data.draft?.directiveId === draftId) entry.data = data; else entry.error = true; })
    .catch(() => { entry.error = true; })
    .finally(() => {
      if (articleLifecycle === entry && entry.session === generation && selectRoute().draftId === draftId) render();
    });
  return entry;
}

function activeArticleLifecycle(draftId) {
  return articleLifecycle?.draftId === draftId && articleLifecycle.session === generation
    && articleLifecycle.revision === articleLifecycleRevision && articleLifecycle.data && !articleCancellation(articleLifecycle.data)
    ? articleLifecycle.data : null;
}

const articlePrefix = title => '关于稿件《' + title + '》：';
function confirmArticlePublication(draftId, title, sourceCard) {
  approve('确认《' + title + '》已经在公众号公开发表？这里只记录结果并收尾，不会发布文章。', async () => {
    const session = generation;
    if (sourceCard) {
      // The card may have moved or lost eligibility while the confirmation dialog was open.
      const state = boardState;
      await loadBoard(true);
      const current = state.cards?.find(card => card.key === sourceCard.key);
      if (state !== boardState || state.loading || state.error || !current?.canConfirmPublication
        || current.status !== 'in_review' || current.recordId !== draftId || current.title !== title
        || current.updatedAt !== sourceCard.updatedAt) throw new Error('无法核实原工单状态，请刷新后重新确认。');
    }
    await post('/v1/operations/confirm-publication', { draftId });
    if (session === generation) invalidateBoard();
  });
}

function reconcileArticleUpload(draftId, title, pending) {
  const dialog = byId('upload-check-dialog'), form = byId('upload-check-form'), fields = form.elements;
  const source = pending.attempt;
  const error = byId('upload-check-error'), submit = form.querySelector('button[type="submit"]');
  const session = generation;
  form.reset();
  submit.disabled = false;
  error.hidden = true;
  byId('upload-check-scope').textContent = '《' + title + '》' + (source
    ? '第 ' + (source.revision + 1) + ' 版 · 摘要 ' + source.digest.slice(0,12) + ' · 主机 ' + source.host
    : ' · 缺少原上传的版本凭据，不能登记为已写入。');
  fields.outcome.querySelector('option[value="applied"]').disabled = !source;
  fields.accountId.value = source?.accountId ?? pending.accountId ?? '';
  fields.accountId.readOnly = Boolean(fields.accountId.value);
  fields.mediaId.value = source?.mediaId ?? pending.mediaId ?? '';
  fields.mediaId.readOnly = Boolean(fields.mediaId.value);
  fields.outcome.onchange = () => {
    const required = fields.outcome.value === 'applied';
    byId('upload-check-media').hidden = !required;
    fields.mediaId.required = required;
    fields.mediaId.disabled = !required;
  };
  fields.outcome.onchange();
  byId('upload-check-cancel').onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (session !== generation || !form.reportValidity()) return;
    const input = { draftId,reportId:pending.reportId,accountId:fields.accountId.value.trim(),
      outcome:fields.outcome.value,evidence:fields.evidence.value.trim(),checkedRemoteAfterExit:true };
    if (input.outcome === 'applied') input.mediaId = fields.mediaId.value.trim();
    submit.disabled = true;
    try {
      await post('/v1/operations/reconcile-upload', input);
      if (session !== generation) return;
      dialog.close();
      articleLifecycleRevision++;
      invalidateBoard();
      render();
    } catch (failure) {
      const messages = { upload_attempt_not_awaiting_reconciliation:'状态已更新，请关闭并重新打开稿件。',
        upload_reconciliation_conflict:'这次上传已经登记了另一条核对结果。', upload_account_mismatch:'公众号 AppID 与原上传不一致。',
        upload_revision_not_proven:'没有足够证据匹配上传版本。', upload_media_id_mismatch:'媒体 ID 与原草稿不一致。',
        upload_media_already_linked:'该媒体 ID 已关联另一篇稿件。' };
      error.textContent = messages[failure.code] ?? '未能登记核对结果，请检查输入或重新打开稿件。';
      error.hidden = false;
    } finally { submit.disabled = false; }
  };
  dialog.showModal();
}

function renderArticleSources(source) {
  const container = byId('article-sources');
  const links = (source?.urls ?? []).flatMap(raw => {
    let url;
    try { url = new URL(raw); } catch { return []; }
    if (!['https:', 'http:'].includes(url.protocol)) return [];
    const label = url.hostname + url.pathname;
    const link = node('a', label.length <= 108 ? label : label.slice(0, 105) + '…');
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return [link];
  });
  container.hidden = !links.length;
  container.replaceChildren(...(links.length ? [node('span', '原始素材 · '), ...links.flatMap((link, index) => index ? [' · ', link] : [link])] : []));
}

async function retryArticleWriting(draftId, expectedStoppedWriteUpdatedAt) {
  const lifecycle = activeArticleLifecycle(draftId);
  if (lifecycle?.stoppedWriteUpdatedAt !== expectedStoppedWriteUpdatedAt) return;
  const session = generation;
  try {
    const result = await post('/v1/operations/retry-draft', { draftId, expectedStoppedWriteUpdatedAt });
    if (session === generation) notice(result.stage === 'review' ? '已把现稿排入审稿队列。' : '已在原稿单安排重试写稿。');
  } finally {
    if (session === generation) {
      articleLifecycleRevision++;
      invalidateBoard();
      render();
      await refresh();
    }
  }
}

const channelDraftLabels = { juejin:'掘金', zhihu:'知乎', xiaohongshu:'小红书长文' };
// draftId → platform this page has asked to save and is still waiting on.
const channelDraftsSaving = new Map();
let channelDraftRecheck;
function renderChannelDrafts(draftId, lifecycle, ready) {
  const box = byId('article-channel-drafts');
  box.hidden = !lifecycle?.channelDraftsConfigured && !lifecycle?.channelDrafts?.length;
  box.replaceChildren();
  if (box.hidden) return;
  // A save can take minutes. While one runs, say so and offer nothing that would only be refused.
  const saving = channelDraftsSaving.get(draftId) ?? lifecycle.channelDraftSyncing ?? null;
  // A save started before this page was opened: look again until the daemon reports it finished.
  if (saving && !channelDraftsSaving.has(draftId) && !channelDraftRecheck) {
    channelDraftRecheck = setTimeout(() => {
      channelDraftRecheck = undefined;
      if (selectRoute().draftId === draftId) { articleLifecycleRevision++; render(); }
    }, 5000);
  }
  for (const [platform,label] of Object.entries(channelDraftLabels)) {
    const rows = (lifecycle.channelDrafts ?? []).filter(row => row.platform === platform);
    const pending = rows.find(row => row.state === 'pending_receipt');
    const last = pending ?? rows[0];
    if (saving === platform) { box.append(node('span','正在存到' + label + '草稿…','small muted')); continue; }
    if (ready && lifecycle.channelDraftsConfigured && !pending && !saving) {
      box.append(actionButton('存到' + label + '草稿', async () => {
        const session = generation;
        const path = '/v1/operations/drafts/' + encodeURIComponent(draftId) + '/channel-drafts';
        const preview = await request(path + '?platform=' + encodeURIComponent(platform));
        if (session !== generation || selectRoute().draftId !== draftId) return;
        approve('把第 ' + (preview.revision + 1) + ' 版《' + preview.title + '》存到' + label + '草稿？不会公开发布。', async () => {
          channelDraftsSaving.set(draftId, platform);
          if (selectRoute().draftId === draftId) render();
          try {
            await post(path,{ platform, digest:preview.digest, revision:preview.revision });
          } finally {
            channelDraftsSaving.delete(draftId);
            if (session === generation && selectRoute().draftId === draftId) { articleLifecycleRevision++; render(); }
          }
        });
      }, 'secondary small'));
    }
    if (last) {
      const state = { saved:'已存草稿', owner_verified:'已核对有草稿', not_saved:'已核对未存', pending_receipt:'结果待核对' };
      const message = label + ' · 第 ' + (last.revision + 1) + ' 版' + state[last.state] + (last.imageWarning ? ' · 配图需核对' : '');
      const receipt = node(last.url ? 'a' : 'span',message,'small muted');
      if (last.url) { receipt.href = last.url; receipt.target = '_blank'; receipt.rel = 'noopener noreferrer'; }
      box.append(receipt);
      if (pending && !saving) {
        const reconcile = (outcome, caption) => button(caption, () => approve(
          '确认 Wechatsync 这笔同步已结束，并到' + label + '草稿箱查过这一版？只登记核对结果，不会发起同步。', async () => {
            const session = generation;
            await post('/v1/operations/drafts/' + encodeURIComponent(draftId) + '/channel-drafts/reconcile',
              { attemptId:pending.attemptId, outcome, checkedRemoteAndStopped:true });
            if (session === generation && selectRoute().draftId === draftId) { articleLifecycleRevision++; render(); }
          }, caption), 'secondary small');
        box.append(reconcile('owner_verified','确认' + label + '已存'),reconcile('not_saved','确认' + label + '未存'));
      }
    }
  }
}

async function trashArticleTicket(ticketKey, draftId) {
  const session = generation;
  const path = '/v1/tickets/' + encodeURIComponent(ticketKey) + '/trash';
  const preview = await request(path);
  if (session !== generation || selectRoute().draftId !== draftId) return;
  if (preview.status !== 'ready' || typeof preview.confirmation !== 'string') throw new Error('未能核对这张稿单可删除的产物。');
  const files = Number.isInteger(preview.files) ? ' · ' + preview.files + ' 个本地文件' : '';
  approve('删除工单 ' + ticketKey + '「' + preview.title + '」' + files +
    '？工单会移出工作台，本地产物移入恢复区。不删除任何平台上的草稿或文章。',
    async () => {
      const result = await post(path, { confirmation: preview.confirmation });
      if (session !== generation) return;
      if (result.status !== 'archived') throw new Error('未确认稿单已移入恢复区。');
      invalidateBoard();
      location.hash = '#/ops';
      return result;
    });
}

function renderArticleSessions(sessions) {
  const target = byId('article-sessions');
  const card = byId('article-session-card');
  const rows = [...(sessions ?? [])].sort((a, b) => b.startedAt - a.startedAt);
  card.hidden = !rows.length;
  const historyOpen = Boolean(target.querySelector('details[open]'));
  target.replaceChildren();
  const display = (session, label) => {
    const row = entry(label + ' · ' + (agents[session.backend] || session.backend),
      [(ticketSessionLabels[session.state] || session.state), '开始 ' + date(session.startedAt)].join(' · '));
    if (session.attempts?.length) row.append(node('p', '稿件版本 ' + session.attempts.join('、'), 'muted'));
    if (session.nativeSessionId) row.append(node('p', '会话 ID ' + session.nativeSessionId, 'muted'));
    if (session.reason === 'context_or_backend_changed')
      row.append(node('p', '执行上下文变化，另开会话；仍属于这张稿单。', 'muted'));
    return row;
  };
  if (!rows.length) return;
  const active = rows.find(s => s.state === 'busy' || s.state === 'unknown' || s.state === 'prepared') ?? rows[0];
  target.append(display(active, ['busy', 'unknown', 'prepared'].includes(active.state) ? '当前尝试' : '最近一次'));
  const prior = rows.filter(item => item !== active);
  if (prior.length) {
    const details = node('details');
    details.open = historyOpen;
    details.append(node('summary', '历史尝试（' + prior.length + '）'), ...prior.map(s => display(s, '历史')));
    target.append(details);
  }
}

function renderArticle(draftId) {
  const lifecycle = loadArticleLifecycle(draftId);
  const summary = articleFacts(draftId);
  const facts = lifecycle.data ? { ...lifecycle.data, confirmation: summary.confirmation } : summary;
  const { draft, job, review } = facts;
  const version = [draft?.state, draft?.finishedAt, job?.stage, job?.state, job?.revision, review?.reviewId].join('|');
  const loaded = loadArticle(draftId, version, articleShown?.draftId !== draftId), data = loaded.data;
  const title = readableArticleTitle(draft, job, facts.confirmation, data?.text, facts.source);
  renderArticleSources(facts.source);
  byId('article-title').textContent = title;
  if (job?.ticketKey) byId('article-title').prepend(node('span', job.ticketKey, 'ticket-key article-ticket'), ' ');
  byId('article-back').href = '#/ops';

  const text = data?.text ?? '';
  const words = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*`_\-\[\]()|]/g, '').replace(/\s+/g, '').length;
  const pictures = (text.match(/^!\[/gm) ?? []).length;
  const meta = byId('article-meta');
  meta.replaceChildren();
  const fact = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), typeof value === 'string' ? document.createTextNode(value) : value); meta.append(item); };
  if (data) { fact('字数', words.toLocaleString('zh-CN')); fact('配图', pictures + ' 张'); }
  if (job?.leadEmployeeId) fact('执笔', employeeLink(job.leadEmployeeId));
  if (review?.reviewerEmployeeId) fact('审稿', employeeLink(review.reviewerEmployeeId));
  if (job?.actualRuntime) fact('工具', agents[job.actualRuntime] ?? job.actualRuntime);
  fact('更新', draft?.finishedAt ? date(draft.finishedAt) : '');

  const cancellation = articleCancellation(facts);
  const unavailable = !lifecycle.data;
  const status = unavailable ? (lifecycle.error ? '未能核实稿件状态' : '正在核实稿件状态…') : cancellation;
  renderChannelDrafts(draftId,lifecycle.data,!status && data?.name === 'final.md' && job?.stage === 'review' && job?.state === 'complete');
  const attemptActions = byId('article-attempt-actions');
  attemptActions.replaceChildren();
  if (!status && !draft?.publicationConfirmedAt && !lifecycle.data?.pendingUploadCheck
    && (draft?.state === 'written' || draft?.state === 'failed') && ['complete', 'blocked'].includes(job?.state)
    && lifecycle.data?.publication?.state !== 'publishing') {
    attemptActions.append(button('从原材料重写', () =>
      approve('从原材料重写《' + title + '》？不参考现稿或旧审稿报告。旧稿保留，新稿不会自动上传或发表。',
        () => post('/v1/operations/rewrite-draft', { draftId, ...(Number.isInteger(job.revision) ? { expectedRevision: job.revision } : {}) })), 'secondary small'));
  }
  if (lifecycle.data && job?.ticketKey && ['complete', 'blocked'].includes(job.state) && !draftExitPending(job)
      && !draft?.publicationConfirmedAt && !lifecycle.data.pendingUploadCheck && lifecycle.data.publication?.state !== 'publishing') {
    attemptActions.append(actionButton('删除稿单和本地产物', () => trashArticleTicket(job.ticketKey, draftId), 'secondary small'));
  }
  if (lifecycle.data?.rewrite)
    attemptActions.append(node('span', '这是从原材料另写的版本，旧稿文件已保留。', 'muted'));
  renderArticleSessions(lifecycle.data?.sessions);
  const progress = articleProgress(facts);
  byId('article-pipeline').replaceChildren(...(status ? [node('li', status, 'muted')] : articleSteps.map((step, index) => {
    const item = node('li', undefined, index < progress.at ? 'done' : index === progress.at ? (progress.stuck ? 'current stuck' : 'current') : '');
    item.append(node('i'), node('span', step));
    if (index === progress.at && progress.stuck) item.append(node('small', progress.stuck));
    return item;
  })));
  const publicationAction = byId('article-publication-action');
  publicationAction.replaceChildren();
  if (lifecycle.data?.pendingUploadCheck) {
    publicationAction.append(button('核对草稿箱上传结果',
      () => reconcileArticleUpload(draftId,title,lifecycle.data.pendingUploadCheck), 'secondary small'));
  } else if (lifecycle.data?.previousUploadCheck && !draft?.publicationConfirmedAt) {
    const check = lifecycle.data.previousUploadCheck;
    publicationAction.append(node('p', (check.outcome === 'applied' ? '已核对进入草稿箱' : '已核对未写入 · 未安排重推')
      + ' · ' + date(check.recordedAt), 'muted'));
  }
  if (!status && draft?.canConfirmPublication) {
    publicationAction.append(button('确认已发表', () => confirmArticlePublication(draftId, title), 'secondary small'));
  } else if (!status && draft?.publicationConfirmedAt && !facts.confirmation?.articleId && !facts.publication?.publicArticle) {
    publicationAction.append(node('p', '你已确认发表 · 待关联文章 ID 以统计阅读数据', 'muted'));
  }

  // The text is redrawn only when a new version arrives, so a refresh keeps the selection and the reading position.
  const textBox = byId('article-text'), phone = byId('article-phone');
  const stoppedAt = !status ? lifecycle.data?.stoppedWriteUpdatedAt : undefined;
  const waiting = job?.stage === 'write' && ['pending', 'waiting'].includes(job.state);
  const emptyState = stoppedAt !== undefined ? 'stopped' : status || (waiting ? 'queued' : '');
  if (articleShown?.draftId !== draftId || articleShown.data !== data || articleShown.error !== loaded.error
    || articleShown.stoppedAt !== stoppedAt || articleShown.emptyState !== emptyState) {
    if (articleShown?.draftId !== draftId) { articleMode = 'read'; articleQuote = ''; byId('article-say').value = ''; }
    articleShown = { draftId, data, error: loaded.error, stoppedAt, emptyState };
    const failed = node('p', waiting ? '写稿已排队，还没有正文。' : loaded.error ?? '正在读取稿子…', 'muted');
    if (!status && !waiting && loaded.error && !loaded.missing)
      failed.append(' ', button('重新读取正文', () => { loadArticle(draftId, version, true); render(); }, 'secondary small'));
    const retryWriter = stoppedAt === undefined ? null : actionButton('重试这张稿单', () => retryArticleWriting(draftId, stoppedAt), 'secondary small');
    if (!data && retryWriter) {
      failed.textContent = '上次写稿已结束，但没有交付完整稿件。';
      failed.append(' ', retryWriter);
    }
    textBox.replaceChildren(data ? markdown(text, 'article-text', data.images, true) : failed);
    if (data && retryWriter) {
      const recovery = node('p', '下面是上次保留下来的内容，还没有交齐。', 'muted');
      recovery.append(' ', retryWriter);
      textBox.prepend(recovery);
    }
    const screen = byId('article-screen');
    (screen.shadowRoot ?? screen.attachShadow({ mode: 'open' })).replaceChildren(data?.layout ? layoutPreview(data.layout, data.images) : document.createTextNode(''));
  }
  const layoutTab = document.querySelector('.article-modes [data-mode="layout"]');
  layoutTab.disabled = !data?.layout && (Boolean(status) || data?.name !== 'final.md' || job?.stage !== 'review' || job?.state !== 'complete');
  layoutTab.title = data?.layout ? '' : '按当前稿件生成排版预览，不会上传';
  if (!data?.layout) articleMode = 'read';
  for (const tab of document.querySelectorAll('.article-modes [data-mode]')) tab.setAttribute('aria-selected', String(tab.dataset.mode === articleMode));
  textBox.hidden = articleMode !== 'read';
  phone.hidden = articleMode !== 'layout';

  renderArticleReview(facts, status);
  byId('article-form').hidden = Boolean(status);
  if (status) byId('article-quote').hidden = true;
  renderArticleTalk({ ...facts, title }, progress, status);
}

function renderArticleReview({ job, review }, cancellation) {
  const box = byId('article-review');
  if (!review) { box.replaceChildren(node('p', cancellation ? '没有审稿记录。' : job?.stage === 'write' ? '写完后交给独立审稿人。' : '还没审稿。', 'muted')); return; }
  const result = review.result;
  // Since 2026-12 a review is one report for the Owner (version 2); older reviews kept their verdict and checks.
  const report = result?.version === 2 ? result.report : null;
  const [label, tone] = report ? ['审稿报告', 'pass'] : reviewVerdicts[result?.verdict ?? 'unknown'];
  const head = node('div', undefined, 'article-verdict');
  head.append(node('span', label, 'verdict ' + tone));
  const who = node('small', [teamMember(review.reviewerEmployeeId)?.name, agents[review.agent] ?? review.agent, review.finishedAt ? date(review.finishedAt) : ''].filter(Boolean).join(' · '));
  head.append(who);
  const parts = [head];
  if (!result) {
    parts.push(node('p', cancellation ? '这次审稿没有留下报告。' : job?.stage === 'review' && job.reason ? humanize(job.reason) : '这次审稿没有留下报告，需要重新审。', 'muted'));
  } else if (report) {
    parts.push(markdown(report, 'article-report', {}, true));
  } else {
    parts.push(node('p', result.summary));
    const checks = node('ul', undefined, 'article-checks');
    for (const check of result.checks ?? []) {
      const item = node('li', undefined, check.status);
      item.append(node('i', check.status === 'pass' ? '✓' : check.status === 'fail' ? '!' : '?'));
      const words = node('span');
      words.append(node('strong', reviewCriteria[check.criterion] ?? check.criterion), node('small', check.detail));
      item.append(words);
      checks.append(item);
    }
    parts.push(checks);
    if (result.styleFindings?.length) {
      parts.push(node('h3', '逐句删改建议'));
      const edits = node('ol', undefined, 'article-issues');
      for (const finding of result.styleFindings) {
        const item = node('li');
        item.append(node('blockquote', finding.quote), node('p', finding.reason), node('p', finding.edit));
        edits.append(item);
      }
      parts.push(edits);
    }
    if (result.issues?.length) {
      parts.push(node('h3', '要改的地方'));
      const issues = node('ol', undefined, 'article-issues');
      for (const issue of result.issues) issues.append(node('li', issue));
      parts.push(issues);
    }
  }
  box.replaceChildren(...parts);
}

function renderArticleTalk({ title, review, job }, progress, cancellation) {
  const prefix = articlePrefix(title);
  const said = (snapshot.secretaryChat?.messages ?? []).filter(message => message.text.includes('《' + title + '》')).slice(-3);
  byId('article-thread').replaceChildren(...said.map(message => {
    const turn = node('div', undefined, 'article-turn');
    turn.append(node('p', message.text.startsWith(prefix) ? message.text.slice(prefix.length) : message.text, 'mine'));
    if (message.state === 'thinking') turn.append(node('p', '秘书在处理…', 'muted'));
    else if (message.reply) turn.append(markdown(message.reply, 'theirs'));
    return turn;
  }));
  const chips = [];
  if (!cancellation && progress.at < articleSteps.length) {
    if (progress.at === 3) chips.push('可以，传到草稿箱');
    if (review?.result?.report || review?.result?.issues?.length || review?.result?.styleFindings?.length) chips.push('按审稿意见改一版');
    if (job?.state === 'blocked' && job.stage === 'review') chips.push('重新审一遍');
    chips.push('这篇先放着');
  }
  byId('article-chips').replaceChildren(...chips.map(words => button(words, () => {
    const say = byId('article-say');
    say.value = say.value.trim() ? say.value.trim() + '；' + words : words;
    say.focus();
  }, 'secondary small')));
  const quoted = byId('article-quoted');
  quoted.hidden = !articleQuote;
  quoted.querySelector('span').textContent = articleQuote ? '「' + (articleQuote.length > 60 ? articleQuote.slice(0, 60) + '…' : articleQuote) + '」' : '';
  pollSecretary();
}

for (const tab of document.querySelectorAll('.article-modes [data-mode]')) tab.onclick = async () => {
  const draftId = selectRoute().draftId;
  const cached = articleCache.get(draftId);
  if (tab.dataset.mode === 'layout' && !cached?.data?.layout) {
    const session = generation;
    tab.disabled = true;
    tab.textContent = '正在排版…';
    try {
      const data = await post('/v1/operations/drafts/' + encodeURIComponent(draftId) + '/layout', {});
      if (session !== generation || selectRoute().draftId !== draftId) return;
      if (articleCache.get(draftId) !== cached || !data?.layout) return;
      cached.data = data;
    } catch (error) {
      if (session === generation && selectRoute().draftId === draftId) notice(error.message,true);
      return;
    } finally {
      tab.textContent = '公众号排版';
      if (session === generation && selectRoute().draftId === draftId) render();
    }
  }
  articleMode = tab.dataset.mode;
  render();
};
byId('article-quoted').querySelector('button').onclick = () => { articleQuote = ''; render(); };
// Selecting a passage offers to talk about exactly that passage.
byId('article-text').addEventListener('mouseup', () => {
  const selection = getSelection(), words = selection?.toString().trim() ?? '';
  const quote = byId('article-quote');
  if (!activeArticleLifecycle(selectRoute().draftId) || words.length < 2 || words.length > 800 || !byId('article-text').contains(selection.anchorNode)) { quote.hidden = true; return; }
  const box = selection.getRangeAt(0).getBoundingClientRect();
  quote.style.left = Math.max(12, box.left + box.width / 2 - 44) + 'px';
  quote.style.top = Math.max(12, box.top - 42) + 'px';
  quote.hidden = false;
  quote.onclick = () => { articleQuote = words; quote.hidden = true; selection.removeAllRanges(); render(); byId('article-say').focus(); };
});
document.addEventListener('mousedown', event => { if (event.target !== byId('article-quote')) byId('article-quote').hidden = true; });
window.addEventListener('scroll', () => { byId('article-quote').hidden = true; }, { passive: true });

function renderSecretaryRecovery() {
  const waiting = snapshot.secretaryChat?.waiting;
  const pending = (snapshot.secretaryChat?.messages ?? []).some(message => message.state === 'thinking');
  byId('secretary-recovery').hidden = !(secretaryReadUnavailable || (waiting && pending));
  setStatusText(byId('secretary-recovery-title'), secretaryReadUnavailable ? '暂时读不到秘书状态' : '秘书队列在等待');
  setStatusText(byId('secretary-recovery-detail'), secretaryReadUnavailable
    ? '下面保留的是上次读到的记录。先刷新确认，不用把原消息再发一遍。'
    : waiting ?? '');
}

let chatPoll;
const isSecretaryPending = message => message.state === 'thinking' || message.delegationPending === true;
function pollSecretary(delay = 2000) {
  if (chatPoll || !(snapshot.secretaryChat?.messages ?? []).some(isSecretaryPending)) return;
  const session = generation;
  chatPoll = setTimeout(async () => {
    chatPoll = undefined;
    try {
      const result = await request('/v1/secretary/messages');
      if (session !== generation) return;
      snapshot.secretaryChat = result;
      secretaryReadUnavailable = false;
      // A finished turn may have changed projects, ideas, work or memory through the secretary's tools.
      if (result.messages.some(isSecretaryPending)) render();
      else await refresh();
    } catch {
      if (session !== generation) return;
      const wasUnavailable = secretaryReadUnavailable;
      secretaryReadUnavailable = true;
      if (!wasUnavailable && selectRoute().page === 'secretary') {
        // Reserve the next check before rendering, so rendering cannot replace it with the fast poll.
        pollSecretary(5000);
        render();
      } else pollSecretary(5000);
    }
  }, delay);
}
byId('secretary-check-status').onclick = () => refresh();

const subjectInfo = key => snapshot.inbox?.designRoster?.subjects?.[key] || {name:'比较方案',question:'有哪些明确选项和取舍？',seats:['product','experience','architecture']};
const subjectKeys = () => [...Object.keys(snapshot.inbox?.designRoster?.subjects ?? {}),'compare'];
const topicIcons = {
  strategy:'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18ZM15.5 8.5l-2 5-5 2 2-5Z',
  idea:'M9 18h6M10 21h4M9 15c0-3-4-3-4-7a7 7 0 0 1 14 0c0 4-4 4-4 7Z',
  content:'M4 20h4L20 8l-4-4L4 16ZM13 7l4 4M4 5h6M4 9h3',
  growth:'M3 18l6-7 4 4 8-10M14 5h7v7M3 21h18',
  upkeep:'M14 6a5 5 0 0 0-6 7l-5 5 3 3 5-5a5 5 0 0 0 7-6l-4 3-3-3Z',
  product:'M3 4h18v16H3ZM3 9h18M10 9v11',
  compare:'M3 5h7v14H3ZM14 5h7v14h-7Z',
};
function topicIcon(key) {
  const icon=node('span',undefined,'topic-mark');
  icon.dataset.topic=key;
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  path.setAttribute('d',topicIcons[key]||topicIcons.compare);
  svg.append(path);icon.append(svg);
  return icon;
}
const discussionUrl=row=>'#/discussions/'+encodeURIComponent(row.room);
const meetingLink=(row,title)=>{
  const link=node('a',title);
  link.href=discussionUrl(row);return link;
};
function discussionList(rooms) {
  const wrapper=node('div',undefined,'discussion-home');
  wrapper.append(node('h2','想聊点什么？'),node('p','从一个念头开始，也可以围绕已有项目展开。','muted'));
  const types=node('div',undefined,'discussion-types');
  for(const key of subjectKeys()) {
    const info=subjectInfo(key);
    const tile=button('',()=>openDesign(undefined,undefined,key),'discussion-type');
    tile.append(topicIcon(key),node('strong',info.name),node('small',info.question));
    types.append(tile);
  }
  const eligible=snapshot.inbox.designRoster.people.filter(p=>p.kind).slice(0,5);
  const roster=eligible.length>=2?eligible:[...eligible,undefined,undefined].slice(0,3);
  const entry=node('div',undefined,'rt-welcome');
  const start=i=>openDesign(undefined,undefined,'idea',i==null || !roster[i] ? undefined : {people:[roster[i]]});
  const table=Roundtable.scene(roster,{pick:start});
  const launch=button('＋  召集一场讨论',()=>start(),'rt-start');
  table.wrap.append(launch);
  entry.append(table.wrap,node('p','可邀请的同事 · 点击人物请他主持，或从下方选择话题。','rt-welcome-note'));
  const due=rooms.filter(r=>r.reviewDue);
  if(due.length){
    const box=node('section',undefined,'ws-due-list');
    box.append(node('h3','到期复盘 · '+due.length));
    for(const row of due){const link=meetingLink(row,shortChoice(row.question,58));link.className='discussion-row';box.append(link);}
    wrapper.append(box);
  }
  wrapper.append(entry,types,node('h3','最近讨论'));
  if(!rooms.length) wrapper.append(node('p','开会后，发言回放和纪要会保存在这里。','muted'));
  for(const row of [...rooms].sort((a,b)=>b.updated-a.updated)) {
    const link=meetingLink(row);
    link.className='discussion-row';
    const info=node('span');
    info.append(node('strong',shortChoice(row.question,58)),node('small',[row.project?projectName(row.project):'独立话题',...row.members].join(' · ')));
    link.append(topicIcon(row.subject||'compare'),info,node('span',designStatus(row),'room-label'));
    wrapper.append(link);
  }
  return wrapper;
}
const ticketKinds={
  lab:{name:'调研',goal:'想验证什么？',criteria:'说明证据来源、主要发现、反例和仍不能确定的部分。',hint:'实验室会登记想法并启动调研，不自动开发原型。'},
  engineering:{name:'研发实施',goal:'要实现什么？',criteria:'提交实现、验收结果、未覆盖的风险及回退方法。',hint:'确认后创建研发工单，进入工程执行队列。'},
  operations:{name:'写稿',goal:'文章的角度和素材',criteria:'交付可供审阅的初稿，列明待核实的事实和来源。',hint:'内容创作部按原创稿件开单，不自动发布。'},
};
let conversion;
function ticketDestinations(row) {
  const entries=node('div',undefined,'meeting-links');
  for(const item of row.linked??[]) {
    const link=ticketLink(item.ticket,ticketKinds[item.kind].name+' · '+item.ticket+' ↗');
    link.title=projectName(item.project);
    entries.append(link);
  }
  return entries;
}
function ticketFromDiscussion(row) {
  const group=node('div',undefined,'actions discussion-transfer');
  const existing=new Set(row.linked.filter(t=>t.revision===row.revision).map(t=>t.kind));
  if(existing.size<3 && !row.error) group.append(button('转为工单',()=>{
    conversion=row;
    const kinds=byId('convert-kind');
    kinds.replaceChildren(...Object.entries(ticketKinds).filter(([kind])=>!existing.has(kind)).map(([kind,spec])=>new Option(spec.name,kind)));
    const suggested=['content','growth'].includes(row.subject)?'operations':['upkeep','product'].includes(row.subject)?'engineering':'lab';
    if(!existing.has(suggested)) kinds.value=suggested;
    const minutes=row.rounds?.at(-1)?.minutes;
    byId('convert-title').value=row.question.slice(0,160);
    const brief=minutes ? [minutes.takeaway,...minutes.directions,...(minutes.unknowns.length?['待确认：'+minutes.unknowns.join('；')]:[]),minutes.next].join('\n')
      : row.materials.at(-1);
    byId('convert-brief').value=brief;
    const briefSize=()=>{
      const length=byId('convert-brief').value.length;
      byId('brief-size').textContent=length>1700?'请精简工单说明，还需减少 '+(length-1700)+' 字':length+' / 1700';
      byId('convert-brief').setCustomValidity(length>1700?'请先精简到 1700 字以内。':'');
    };
    byId('convert-brief').oninput=briefSize;
    briefSize();
    byId('convert-units').value='3';
    const criteriaDrafts=new Map();
    let priorKind;
    kinds.onchange=()=>{
      if(priorKind) criteriaDrafts.set(priorKind,byId('convert-criteria').value);
      const kind=kinds.value,spec=ticketKinds[kind];
      const menu=byId('convert-project');
      const choices=projects().filter(p=>p.state==='active' && p.departmentStatus?.stoppedAt==null &&
        (p.departmentStatus?.department || 'engineering')===kind);
      menu.replaceChildren(new Option('请选择接收项目',''));
      for(const project of choices) {
        const option=new Option(project.title,project.id);
        option.dataset.version=String(project.version);
        menu.add(option);
      }
      if(choices.some(p=>p.id===row.project)) menu.value=row.project;
      byId('convert-limit').hidden=kind!=='lab';
      byId('convert-units').disabled=kind!=='lab';
      byId('convert-purpose').textContent=spec.goal;
      byId('convert-hint').textContent=spec.hint;
      byId('convert-criteria').value=criteriaDrafts.get(kind)??spec.criteria;
      priorKind=kind;
      for(const tile of byId('convert-targets').children) tile.setAttribute('aria-pressed',String(tile.dataset.kind===kind));
      byId('convert-error').textContent=choices.length?'':'还没有可接收此类工单的进行中项目。';
      byId('convert-submit').disabled=!choices.length;
    };
    const targets=byId('convert-targets');
    targets.replaceChildren(...[...kinds.options].map(option=>{
      const kind=option.value;
      const tile=button('',()=>{kinds.value=kind;kinds.onchange();},'transfer-tile');
      tile.dataset.kind=kind;
      tile.append(topicIcon(({lab:'idea',engineering:'product',operations:'content'})[kind]),
        node('strong',option.textContent),node('small',({lab:'实验室',engineering:'研发部',operations:'内容创作部'})[kind]));
      return tile;
    }));
    kinds.onchange();
    byId('convert-dialog').showModal();
  },''));
  group.append(ticketDestinations(row));
  return group;
}
byId('convert-close').onclick=()=>byId('convert-dialog').close();
byId('convert-form').onsubmit=async event=>{
  event.preventDefault();
  const row=conversion,session=generation,submit=byId('convert-submit'),menu=byId('convert-project');
  if(!row || submit.disabled || !menu.value) return;
  const kind=byId('convert-kind').value;
  const payload={room:row.room,version:row.version,revision:row.revision,kind,project:menu.value,
    projectVersion:Number(menu.selectedOptions[0].dataset.version),title:byId('convert-title').value.trim(),
    brief:byId('convert-brief').value.trim(),criteria:byId('convert-criteria').value.trim(),
    ...(kind==='lab'?{units:Number(byId('convert-units').value)}:{}),confirmed:true};
  submit.disabled=true;
  try {
    const response=await post('/v1/designs/tickets',payload);
    if(session!==generation)return;
    byId('convert-dialog').close();
    notice('已登记'+ticketKinds[kind].name+'工单 '+response.ticket);
    await refreshTask;
    if(session===generation)await refresh();
  }catch(error){if(session===generation)byId('convert-error').textContent=error.message;}
  finally{submit.disabled=false;}
};
function roundNotes(row,round) {
  const group=node('section',undefined,'round-notes');
  const {frame,voices,challenge,minutes}=round;
  if(round.number>1)group.append(node('p','你补充了 · '+round.message,'round-input'));
  if(minutes) {
    const outcome=node('div',undefined,'thought-outcome');
    outcome.append(node('small','目前的判断'),node('h3',minutes.takeaway));
    group.append(outcome);
  }
  if(frame){
    const goal=node('details',undefined,'thought-frame');
    goal.dataset.key=row.room+'-frame-'+round.number;
    goal.append(node('summary','最初的问题和假设'),node('p',row.request),node('p',frame.goal));
    for(const item of frame.assumptions)goal.append(node('p','假设 · '+item));
    group.append(goal);
  }
  const ideas=node('div',undefined,'thought-voices');
  for(const [index,person] of row.panel.entries()){
    const voice=voices.find(v=>v.seat===index)?.value;
    const cell=node('article',undefined,'thought-person');
    const title=node('header'),label=node('div');
    label.append(node('strong',person.name),node('small',(index===0?'主持 · ':'')+person.perspective+' · '+agents[person.kind]));
    title.append(seatBadge(person,index),label);
    cell.append(title,node('p',index===0 ? frame?.goal || '正在梳理问题…' : voice?.insight || '等待独立观点'));
    if(voice){
      const detail=node('details');
      detail.dataset.key=row.room+'-voice-'+round.number+'-'+index;
      detail.append(node('summary','理由与追问'),node('p',voice.reason),node('p',voice.question));
      cell.append(detail);
    }
    ideas.append(cell);
  }
  const recap=node('details',undefined,'rt-recap');
  recap.dataset.key=row.room+'-speeches-'+round.number;
  recap.append(node('summary','查看每个人的发言与追问'),ideas);
  group.append(recap);
  if(challenge){
    const tension=node('div',undefined,'thought-tension');
    tension.append(node('strong','换个角度看 · '+row.panel[1].name),node('p',challenge.tension),node('p',challenge.alternative,'muted'));
    recap.append(tension);
  }
  if(minutes){
    const columns=node('div',undefined,'thought-columns');
    for(const [title,values] of [['可探索的方向',minutes.directions],['还不确定',minutes.unknowns]]){
      if(!values.length)continue;
      const col=node('div'),list=node('ul');
      for(const value of values)list.append(node('li',value));
      col.append(node('strong',title),list);columns.append(col);
    }
    group.append(columns,node('p','下一步建议 · '+minutes.next,'thought-next'));
  }
  return group;
}
function openRoom(row) {
  if(row.workshop) return workshopRoom(row);
  const card=node('article',undefined,'open-room');
  const header=node('div',undefined,'proposal-heading');
  header.append(node('small',subjectInfo(row.subject).name+' · '+(row.project?projectName(row.project):'独立话题')+' · 第 '+row.roundCount+' 轮'),
    node('span',designStatus(row),'proposal-phase'));
  const round=row.rounds.at(-1);
  header.lastChild.dataset.phase=row.stage;
  card.append(header,node('h2',shortChoice(row.question,110)));
  card.append(Roundtable.discussion(row,round));
  if(row.stage==='concluded' && !row.error) card.append(ticketFromDiscussion(row));
  card.append(roundNotes(row,round));
  if(row.error)card.append(node('p',designProblems[row.error],'proposal-rejection'));
  if(row.stage==='concluded' && !row.error){
    const form=node('form',undefined,'followup-form'),field=node('textarea');
    field.rows=2;field.placeholder='补充一个细节，或问一个新问题…';field.maxLength=1200;field.required=true;
    field.setAttribute('aria-label','继续讨论');
    for(const q of round.minutes.questions) form.append(button(q,()=>{field.value=q;field.focus();},'secondary small'));
    const send=node('button','继续讨论');send.type='submit';
    form.append(field,send,node('small','本轮最多 '+(row.panel.length+2)+' 次调用','muted'));
    form.onsubmit=async e=>{
      e.preventDefault();
      if(!field.value.trim() || send.disabled)return;
      send.disabled=true;
      try {await mutation('/v1/designs/actions',{kind:'followup',room:row.room,version:row.version,message:field.value.trim()},'已交给原班成员继续讨论。');}
      catch(err){notice(err.message,true);}
      finally{send.disabled=false;}
    };
    card.append(form);
  }else card.append(ticketDestinations(row));
  if(row.rounds.length>1) {
    const history=node('details',undefined,'rounds-history');
    history.dataset.key=row.room+'-history';
    history.append(node('summary','之前的讨论 · '+(row.rounds.length-1)+' 轮'));
    for(const past of row.rounds.slice(0,-1).reverse()) history.append(node('h3','第 '+past.number+' 轮'),roundNotes(row,past));
    card.append(history);
  }
  const controls=node('div',undefined,'actions');
  const act=kind=>post('/v1/designs/actions',{kind,room:row.room,version:row.version});
  if(!row.active && ['budget','invalid','failed','quota','expired'].includes(row.error))
    controls.append(button('继续本轮',()=>approve(row.remaining?'继续本轮讨论，期限延长至 24 小时后？':'增加 8 次调用并继续本轮？',()=>act('resume'))));
  if(row.stage!=='cancelled') {
    if(!row.active) controls.append(button('调整话题或人员',()=>openDesign(row.project,row,row.subject)));
    controls.append(button('结束讨论',()=>approve('结束讨论并保留记录？已转出的工单不受影响。',()=>act('cancel'))));
  }
  card.append(controls);
  return card;
}
// Workshop v2: one shared floor, a whiteboard and separate detailed plans.
// Model text and names are always text nodes. Only the owner's own words are sent back.
let workshopPane='table';
const seatName=(row,i)=>row.panel[i]?.name ?? '成员';
const seatNames=(row,list)=>list.map(i=>seatName(row,i)).join('、');
function workshopRecord(row,round) {
  const list=node('ol',undefined,'ws-record');
  const anchors=new Map();
  round.record.forEach((entry,index)=>{
    const item=node('li');
    item.id='ws-'+row.room.slice(0,8)+'-'+round.number+'-'+index;
    const who=entry.seat!=null?seatName(row,entry.seat):'你';
    let label,text,extra;
    if(entry.kind==='frame') [label,text,extra]=['开场',entry.value.goal,entry.value.assumptions.join(' · ')];
    else if(entry.kind==='voice') [label,text,extra]=['独立观点',entry.value.insight,entry.value.reason+'\n'+entry.value.question];
    else if(entry.kind==='facilitate') [label,text,extra]=[entry.value.action==='call'?'请 '+seatNames(row,entry.value.seats)+' 回应':entry.value.action==='ask'?'问你':'准备收尾',
      entry.value.question,entry.value.reason];
    else if(entry.kind==='reply') [label,text,extra]=[(entry.value.pass?'无新增':'公开回应')+' · 第 '+entry.round+' 轮',entry.value.pass?entry.value.reason:entry.value.point,entry.value.pass?'':entry.value.reason];
    else if(entry.kind==='summary') [label,text,extra]=['本轮小结',entry.value.takeaway,entry.value.next];
    else if(entry.kind==='called') [label,text]=['点名 '+seatNames(row,entry.seats)+' · 第 '+entry.round+' 轮',entry.message||'请回应目前的讨论'];
    else [label,text]=[{note:'插话',call:'点名（未生效）',wrap:'要求收尾'}[entry.note],entry.message||(entry.note==='wrap'?'请整理纪要':'')];
    item.dataset.kind=entry.kind;
    const head=node('div',undefined,'ws-who');
    head.append(node('strong',who),node('small',label));
    item.append(head,node('p',text));
    if(extra) item.append(node('p',extra,'muted'));
    if(entry.kind==='reply' && entry.value.to.length) {
      const refs=node('div',undefined,'ws-refs');
      for(const seat of entry.value.to) {
        const target=seat===entry.seat?undefined:anchors.get(seat);
        if(!target) continue;
        refs.append(button('↩ '+seatName(row,seat)+' 的原话',()=>{
          const el=document.getElementById(target);
          el?.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
          el?.classList.add('ws-flash');setTimeout(()=>el?.classList.remove('ws-flash'),1200);
        },'link small'));
      }
      item.append(refs);
    }
    if(entry.seat!=null) anchors.set(entry.seat,item.id);
    list.append(item);
  });
  return list;
}
function workshopBoard(row,round) {
  const box=node('section',undefined,'ws-board');
  const last=[...round.record].reverse().find(e=>(e.kind==='facilitate' && e.value.action==='call') || e.kind==='called');
  const heading=node('div',undefined,'ws-board-head');
  heading.append(node('strong','白板'),node('small',(row.workshop.used?'第 '+row.workshop.used+' / '+row.workshop.max+' 轮':'独立发言')+
    (last?' · 获邀 '+seatNames(row,last.kind==='called'?last.seats:last.value.seats):'')));
  box.append(heading);
  const board=round.board;
  if(!board) { box.append(node('p','独立发言收齐后，主持人会在这里梳理。','muted')); return box; }
  for(const [key,title] of [['agreed','已有共识'],['split','仍有分歧'],['verify','待查证']]) {
    const zone=node('div',undefined,'ws-zone');
    zone.dataset.zone=key;
    zone.append(node('small',title));
    if(!board[key].length) zone.append(node('p','—','muted'));
    else { const ul=node('ul'); for(const v of board[key]) ul.append(node('li',v)); zone.append(ul); }
    box.append(zone);
  }
  const next=node('div',undefined,'ws-zone');
  next.dataset.zone='next';
  next.append(node('small','下一问'),node('p',board.next));
  box.append(next,node('p','主持人整理，不代表你的决定。','ws-board-note'));
  return box;
}
// Clear the field before the refresh re-renders it, and put the words back if the send fails.
async function sendClearing(field,send) {
  const text=field.value;
  field.value='';
  try { await send(text); } catch(err) { field.value=text; notice(err.message,true); }
}
function workshopLive(row) {
  const live=node('form',undefined,'ws-live');
  const floor=row.workshop;
  if(row.stage==='clarify') {
    const ask=node('div',undefined,'ws-ask');
    ask.append(node('small',seatName(row,0)+' 问你'),node('strong',floor.ask||''));
    live.append(ask);
  }
  const field=node('textarea');
  field.rows=2;field.maxLength=1200;field.name='ws-note';
  field.placeholder=row.stage==='clarify'?'回答主持人，或点名请人继续':'补充约束或新信息，下一位发言时读到';
  field.setAttribute('aria-label','插话');
  const picks=new Set();
  const seats=node('div',undefined,'ws-seats');
  seats.setAttribute('role','group');seats.setAttribute('aria-label','点名');
  row.panel.forEach((person,i)=>{
    if(!i)return;
    const chip=button(person.name,()=>{
      if(picks.has(i))picks.delete(i); else if(picks.size<2)picks.add(i);
      for(const b of seats.children)b.setAttribute('aria-pressed',String(picks.has(Number(b.dataset.seat))));
      callButton.disabled=!picks.size || floor.used>=floor.max;
    },'chip');
    chip.dataset.seat=i;chip.setAttribute('aria-pressed','false');
    seats.append(chip);
  });
  const say=(kind,extra)=>{
    const payload={kind,room:row.room,...extra};
    const source=stableRequestId(live,payload,'note');
    const send=()=>mutation('/v1/designs/actions',{...payload,source},kind==='wrap'?'已请主持人收尾。':kind==='call'?'已点名。':'已加入讨论记录。')
      .then(()=>{delete live.dataset.notePayload;});
    return kind==='wrap' ? send().catch(err=>notice(err.message,true)) : sendClearing(field,send);
  };
  const send=node('button',row.stage==='clarify'?'回答':'插话');send.type='submit';
  const callButton=button('点名回应',()=>say('call',{seats:[...picks],message:field.value.trim()}),'secondary');
  callButton.disabled=true;
  live.onsubmit=e=>{e.preventDefault();if(field.value.trim())say('note',{message:field.value.trim()});};
  const tools=node('div',undefined,'ws-tools');
  tools.append(send,callButton,seats);
  const meta=node('div',undefined,'ws-meta');
  meta.append(node('small','公开回应 '+floor.used+'/'+floor.max+' 轮 · 剩余 '+row.remaining+' 次调用','muted'));
  const act=kind=>mutation('/v1/designs/actions',{kind,room:row.room,version:row.version},kind==='pause'?'已暂停，进行中的发言会照常记录。':'继续讨论。').catch(err=>notice(err.message,true));
  if(!row.error) meta.append(button(floor.paused?'继续':'暂停',()=>act(floor.paused?'continue':'pause'),'secondary small'));
  meta.append(button('收尾',()=>say('wrap',{}),'secondary small'));
  live.append(field,tools,meta);
  return live;
}
function workshopMinutes(round,row) {
  const group=node('section',undefined,'round-notes');
  if(round.number>1)group.append(node('p','你补充了 · '+round.message,'round-input'));
  const m=round.minutes;
  if(!m) return group;
  const outcome=node('div',undefined,'thought-outcome');
  outcome.append(node('small','目前的判断'),node('h3',m.takeaway));
  const columns=node('div',undefined,'thought-columns');
  for(const [title,values] of [['可探索的方向',m.directions],['还不确定',m.unknowns]]){
    if(!values.length)continue;
    const col=node('div'),list=node('ul');
    for(const value of values)list.append(node('li',value));
    col.append(node('strong',title),list);columns.append(col);
  }
  group.append(outcome,columns,node('p','下一步建议 · '+m.next,'thought-next'));
  if(m.business){
    const money=node('div',undefined,'ws-business');
    money.dataset.verdict=m.business.verdict;
    money.append(node('strong','商业判断 · '+m.business.verdict),node('p','变现路径 · '+m.business.path),
      node('p','第一个客户 · '+m.business.customer),node('p','最小验证成本 · '+m.business.cost));
    group.append(money);
  }
  if(m.lessons?.length){
    const lessons=node('div',undefined,'ws-lessons');
    lessons.append(node('strong','建议记入的经验 · 在方案卡片里确认或作废'));
    for(const l of m.lessons) lessons.append(node('p',(row?.panel[l.seat]?.name ?? '成员')+' · '+l.text));
    group.append(lessons);
  }
  return group;
}
function downloadText(name,text) {
  const link=node('a');
  link.href=URL.createObjectURL(new Blob([text],{type:'text/markdown;charset=utf-8'}));
  link.download=name;
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
const planStatus={working:'撰写或复核中',passed:'复核通过，待你确认',confirmed:'已确认',blocked:'复核未通过',failed:'未生成'};
function planView(row,plan) {
  const card=node('article',undefined,'ws-plan');
  card.dataset.status=plan.status;
  const kinds=snapshot.inbox.designRoster.plans ?? [];
  const head=node('div',undefined,'proposal-heading');
  head.append(node('small',(kinds.find(k=>k.id===plan.kind)?.name ?? plan.kind)+' · 复核 '+seatNames(row,plan.reviewers ?? [])+(plan.brief?' · '+shortChoice(plan.brief,40):'')),node('span',planStatus[plan.status],'proposal-phase'));
  card.append(head);
  if(!plan.versions.length) {
    card.append(node('p',plan.status==='working'?seatName(row,0)+' 正在撰写…':'没有生成可用的版本。','muted'));
    return card;
  }
  const picker=node('select');
  picker.setAttribute('aria-label','方案版本');
  for(const v of plan.versions) picker.append(new Option('第 '+v.number+' 版'+(v.passed?' · 通过':v.audits.length?' · 退回':''),String(v.number-1)));
  const body=node('div');
  const show=index=>{
    const v=plan.versions[index];
    const doc=node('div',undefined,'ws-doc');
    doc.append(node('h3',v.plan.title),node('p',v.plan.goal),node('p','边界 · '+v.plan.scope,'muted'));
    for(const [key,title] of [['tradeoffs','关键取舍'],['steps','具体步骤'],['risks','风险'],['validation','验证办法'],['open','未决问题'],['confirmed','已确认事项'],['basis','讨论依据']]) {
      if(!v.plan[key].length)continue;
      const list=node(key==='steps'?'ol':'ul');
      for(const item of v.plan[key]) list.append(node('li',item));
      doc.append(node('h4',title),list);
    }
    const audits=node('div',undefined,'ws-audits');
    for(const a of v.audits) {
      const item=node('div',undefined,'ws-audit');
      item.dataset.accepted=String(a.accepted);
      item.append(node('strong',seatName(row,a.seat)+(a.accepted?' · 通过':' · 退回')),node('p',a.reason));
      for(const issue of a.issues) item.append(node('p','· '+issue,'muted'));
      audits.append(item);
    }
    if(!v.audits.length && plan.status==='working') audits.append(node('p','等待 '+seatName(row,row.workshop.reviewer)+' 独立复核。','muted'));
    body.replaceChildren(doc,audits);
  };
  picker.onchange=()=>show(Number(picker.value));
  picker.value=String(plan.versions.length-1);
  show(plan.versions.length-1);
  const latest=plan.versions.at(-1);
  const tools=node('div',undefined,'actions');
  tools.append(picker);
  if(plan.markdown) tools.append(button('导出 Markdown',()=>downloadText(latest.plan.title.replace(/[\\/:*?"<>|]/g,'_').slice(0,60)+'.md',plan.markdown),'secondary small'));
  if(plan.status==='passed') tools.append(button('确认此版',()=>approve('确认第 '+latest.number+' 版方案？30 天后提醒复盘。确认不会启动执行。',
    ()=>mutation('/v1/designs/actions',{kind:'confirmPlan',room:row.room,plan:plan.id,digest:latest.digest,review:30},'方案已确认，30 天后复盘。'))));
  if(plan.confirmed && !plan.reviewed && !plan.reviewing) {
    tools.append(node('small','复盘日 '+new Date(plan.reviewAt).toLocaleDateString(),plan.reviewDue?'ws-due':'muted'));
    if(row.stage==='concluded' && !row.error) tools.append(button(plan.reviewDue?'开始复盘':'提前复盘',()=>approve('召集原班成员复盘这项决定？会读取当前项目记录，结论记入成员经验。',
      ()=>mutation('/v1/designs/actions',{kind:'review',room:row.room,version:row.version,plan:plan.id},'已开始复盘。')),plan.reviewDue?'':'secondary small'));
  }
  if(plan.reviewing) tools.append(node('small','复盘中','muted'));
  if(plan.outcome) card.append(node('p',(plan.reviewed?'复盘结论 · ':'上次复盘结论 · ')+plan.outcome,'thought-next'));
  if(plan.lessons?.length) {
    // Lessons are a model's judgment until the owner confirms them; voided ones are forgotten.
    const box=node('div',undefined,'ws-lessons');
    box.append(node('strong','复盘经验'));
    for(const lesson of plan.lessons) {
      const item=node('div',undefined,'ws-lesson');
      item.dataset.state=lesson.state;
      const who=row.panel.find(p=>p.id===lesson.employee)?.name ?? '成员';
      item.append(node('p',who+' · '+(lesson.text ?? '已作废')),node('small',{pending:'未确认，只作参考',confirmed:'你已确认',void:'已作废，不再使用'}[lesson.state],'muted'));
      const judge=verdict=>mutation('/v1/designs/actions',{kind:'lesson',room:row.room,employee:lesson.employee,memory:lesson.memory,verdict},
        verdict==='confirm'?'已确认，记为可靠经验。':'已作废。').catch(err=>notice(err.message,true));
      if(lesson.state==='pending') item.append(button('确认',()=>judge('confirm'),'secondary small'));
      if(lesson.state!=='void') item.append(button('作废',()=>judge('void'),'secondary small'));
      box.append(item);
    }
    card.append(box);
  }
  if(plan.confirmed && plan.confirmed!==latest.digest) tools.append(node('small','旧版曾确认，当前版需要重新确认','muted'));
  card.append(tools,body);
  for(const f of plan.feedback) card.append(node('p','你要求修改 · '+f.message,'round-input'));
  if(['passed','blocked','confirmed'].includes(plan.status) && row.stage==='concluded' && !row.error && plan.revision===row.revision) {
    const form=node('form',undefined,'followup-form'),field=node('textarea');
    field.rows=2;field.maxLength=1200;field.required=true;field.name='plan-fix-'+plan.id;
    field.placeholder='要改哪里？';field.setAttribute('aria-label','要求修改方案');
    const send=node('button','要求修改','secondary');send.type='submit';
    form.append(field,send,node('small','最多 '+row.workshop.planCalls+' 次调用','muted'));
    form.onsubmit=async e=>{
      e.preventDefault();
      const payload={kind:'revisePlan',room:row.room,version:row.version,plan:plan.id,digest:latest.digest,message:field.value.trim()};
      const source=stableRequestId(form,payload,'fix');
      await sendClearing(field,()=>mutation('/v1/designs/actions',{...payload,source},'已请主持人修订。'));
    };
    card.append(form);
  }
  return card;
}
function workshopPlans(row) {
  const box=node('section',undefined,'ws-plans');
  box.append(node('h3','详细方案'));
  const plans=[...(row.plans??[])].reverse();
  const busy=plans.some(p=>p.status==='working');
  const round=row.rounds.at(-1);
  if(row.stage==='concluded' && round.minutes && !row.error && !busy) {
    const kinds=snapshot.inbox.designRoster.plans ?? [];
    const form=node('form',undefined,'ws-plan-form');
    const kind=node('select');kind.setAttribute('aria-label','方案类型');
    for(const k of kinds) kind.append(new Option(k.name,k.id));
    kind.value=kinds.find(k=>k.subjects.includes(row.subject))?.id ?? kinds[0]?.id;
    const hint=node('small','','muted');
    const brief=node('textarea');brief.rows=2;brief.maxLength=1200;brief.name='plan-brief';
    brief.setAttribute('aria-label','方案要求');
    const second=node('input');second.type='checkbox';
    const secondLabel=node('label',undefined,'ws-second');secondLabel.append(second,node('span','加一位复核'));
    secondLabel.hidden=row.panel.length<3;
    const describe=()=>{
      const k=kinds.find(x=>x.id===kind.value);brief.placeholder='要求（可选）· '+(k?.hint??'');
      second.checked=['rfc','roadmap'].includes(kind.value);count();
    };
    const count=()=>{const n=second.checked && row.panel.length>2?2:1;
      hint.textContent='最多 '+(2+2*n)+' 次调用 · '+(n>1?'两位成员':seatName(row,row.workshop.reviewer))+' 独立复核 · 不会派工';};
    kind.onchange=describe;second.onchange=count;describe();
    const go=node('button','写详细方案');go.type='submit';
    form.append(kind,brief,go,secondLabel,hint);
    form.onsubmit=async e=>{
      e.preventDefault();
      const payload={kind:'plan',room:row.room,revision:row.revision,plan:kind.value,brief:brief.value.trim(),second:second.checked};
      const source=stableRequestId(form,payload,'plan');
      await sendClearing(brief,()=>mutation('/v1/designs/actions',{...payload,version:row.version,source},'已请主持人撰写方案。'));
    };
    box.append(form);
  } else if(!plans.length) box.append(node('p','纪要完成后可以写详细方案。','muted'));
  for(const plan of plans) box.append(planView(row,plan));
  return box;
}
function followupForm(row,round,calls) {
  const form=node('form',undefined,'followup-form'),field=node('textarea');
  field.rows=2;field.placeholder='补充一个细节，或问一个新问题…';field.maxLength=1200;field.required=true;field.name='followup';
  field.setAttribute('aria-label','继续讨论');
  for(const q of round.minutes?.questions ?? []) form.append(button(q,()=>{field.value=q;field.focus();},'secondary small'));
  const send=node('button','继续讨论');send.type='submit';
  form.append(field,send,node('small','本轮最多 '+calls+' 次调用','muted'));
  form.onsubmit=async e=>{
    e.preventDefault();
    if(!field.value.trim() || send.disabled)return;
    send.disabled=true;
    const message=field.value.trim();
    try {await sendClearing(field,()=>mutation('/v1/designs/actions',{kind:'followup',room:row.room,version:row.version,message},'已交给原班成员继续讨论。'));}
    finally{send.disabled=false;}
  };
  return form;
}
function workshopRoom(row) {
  const card=node('article',undefined,'open-room workshop');
  const round=row.rounds.at(-1);
  const header=node('div',undefined,'proposal-heading');
  header.append(node('small',subjectInfo(row.subject).name+' · '+(row.project?projectName(row.project):'独立话题')+' · 第 '+row.roundCount+' 轮'),
    node('span',row.workshop.paused&&!row.error?'已暂停':designStatus(row),'proposal-phase'));
  header.lastChild.dataset.phase=row.stage;
  card.append(header,node('h2',shortChoice(row.question,110)));
  const tabs=node('div',undefined,'ws-tabs');
  tabs.setAttribute('role','tablist');
  const panes=node('div',undefined,'ws-panes');
  panes.dataset.pane=workshopPane;
  for(const [key,label] of [['table','圆桌'],['board','白板'],['plan','方案']]) {
    const tab=button(label,()=>{
      workshopPane=key;panes.dataset.pane=key;
      for(const t of tabs.children)t.setAttribute('aria-selected',String(t.dataset.pane===key));
    },'');
    tab.setAttribute('role','tab');tab.dataset.pane=key;tab.setAttribute('aria-selected',String(key===workshopPane));
    tabs.append(tab);
  }
  const table=node('section',undefined,'ws-pane');table.dataset.pane='table';
  table.append(Roundtable.discussion(row,round));
  if(round.minutes) table.append(workshopMinutes(round,row));
  else if(round.number>1) table.append(node('p','你补充了 · '+round.message,'round-input'));
  const running=!['concluded','cancelled'].includes(row.stage) && !planStage(row.stage);
  if(running && !row.error) table.append(workshopLive(row));
  if(row.error) table.append(node('p',designProblems[row.error],'proposal-rejection'));
  const record=node('details',undefined,'ws-record-box');
  record.dataset.key=row.room+'-record-'+round.number;
  record.append(node('summary','完整记录 · '+round.record.length+' 条'),workshopRecord(row,round));
  table.append(record);
  const board=node('section',undefined,'ws-pane');board.dataset.pane='board';
  board.append(workshopBoard(row,round));
  const plan=node('section',undefined,'ws-pane');plan.dataset.pane='plan';
  plan.append(workshopPlans(row));
  panes.append(table,board,plan);
  card.append(tabs,panes);
  const after=node('section',undefined,'ws-after');
  if(row.stage==='concluded' && !row.error) after.append(ticketFromDiscussion(row),followupForm(row,round,row.workshop.roundCalls));
  else after.append(ticketDestinations(row));
  if(row.rounds.length>1) {
    const history=node('details',undefined,'rounds-history');
    history.dataset.key=row.room+'-history';
    history.append(node('summary','之前的讨论 · '+(row.rounds.length-1)+' 轮'));
    for(const past of row.rounds.slice(0,-1).reverse()) {
      const old=node('details');old.dataset.key=row.room+'-past-'+past.number;
      old.append(node('summary','第 '+past.number+' 轮 · '+(past.minutes?.takeaway ?? '')),workshopMinutes(past,row),workshopRecord(row,past));
      history.append(old);
    }
    after.append(history);
  }
  const controls=node('div',undefined,'actions');
  const act=kind=>post('/v1/designs/actions',{kind,room:row.room,version:row.version});
  if(!row.active && ['budget','invalid','failed','quota','expired'].includes(row.error))
    controls.append(button('继续本轮',()=>approve(row.remaining?'继续本轮讨论，期限延长至 24 小时后？':'增加 8 次调用并继续本轮？',()=>act('resume'))));
  if(row.stage!=='cancelled') {
    if(!row.active) controls.append(button('调整话题或人员',()=>openDesign(row.project,row,row.subject)));
    controls.append(button('结束讨论',()=>approve('结束讨论并保留记录？已转出的工单不受影响。',()=>act('cancel'))));
  }
  after.append(controls);
  card.append(after);
  return card;
}
const planStage=stage=>stage==='compose'||stage==='amend'||/^audit\d$/.test(stage);
let discussionView;
function renderDiscussion(room) {
  const target=byId('discussion-content'),inbox=snapshot.inbox;
  if(!room){
    delete target.dataset.room;
    discussionView=undefined;
    target.replaceChildren(discussionList(inbox?.designs??[]));
    return;
  }
  const status=inbox?.designs?.find(r=>r.room===room);
  const key=JSON.stringify([room,status?.version,status?.error,status?.linked]);
  if(discussionView?.key===key)return;
  const view=discussionView={key};
  const back=node('a','← 全部讨论','article-back');
  back.href='#/discussions';
  if(target.dataset.room!==room)target.replaceChildren(back,node('p','读取讨论中…'));
  target.dataset.room=room;
  request('/v1/designs?room='+encodeURIComponent(room)).then(({rooms})=>{
    if(discussionView!==view)return;
    const row=rooms[0];
    if(!row)return target.replaceChildren(back,node('p','找不到这次讨论。'));
    if(!row.error && !['concluded','decide','sent','ready','unresolved','cancelled','clarify'].includes(row.stage)){
      const poll=async()=>{
        if(discussionView!==view || !token || selectRoute().roomId!==room)return;
        if(!document.hidden){
          try {
            const next=await request('/v1/designs?room='+encodeURIComponent(room));
            if(discussionView!==view)return;
            if(row.version!==next.rooms[0]?.version || row.error!==next.rooms[0]?.error) {
              await refreshTask;
              if(discussionView===view) await refresh();
              if(discussionView!==view)return;
            }
          } catch { /* Keep the last receipt visible until the next successful read. */ }
        }
        if(discussionView===view)setTimeout(poll,2500);
      };
      setTimeout(poll,2500);
    }
    const expanded=new Set([...target.querySelectorAll('details[open]')].map(d=>d.dataset.key));
    // Keep what the owner was typing across live refreshes.
    const typed=new Map([...target.querySelectorAll('textarea')].map((t,i)=>[t.name||'#'+i,t.value]));
    const card=row.subject?openRoom(row):workCard(row);
    target.replaceChildren(back,card);
    [...card.querySelectorAll('textarea')].forEach((t,i)=>{const v=typed.get(t.name||'#'+i);if(v)t.value=v;});
    for(const details of card.querySelectorAll('details'))if(expanded.has(details.dataset.key))details.open=true;
  }).catch(()=>{
    if(discussionView!==view)return;
    target.replaceChildren(back,button('读取失败，重新加载',()=>{discussionView=undefined;renderDiscussion(room);}));
  });
}

const designSteps = {
  frame:'梳理问题', voice1:'独立观点',voice2:'独立观点',voice3:'独立观点',voice4:'独立观点',
  challenge:'交叉讨论',synthesize:'整理纪要',concluded:'已有纪要',
  facilitate:'主持梳理',reply1:'公开回应',reply2:'公开回应',reply3:'公开回应',reply4:'公开回应',summary:'整理纪要',clarify:'等你回答',
  compose:'撰写方案',audit1:'独立复核',audit2:'独立复核',audit3:'独立复核',audit4:'独立复核',amend:'修订方案',
  draft:'负责人拟定方案', repair:'负责人修复阻塞', first:'独立初审', second:'独立初审', rebut:'核对分歧', fact:'核验事实',
  resolve:'整理取舍', decide:'待你决定', revise:'负责人修订', checkA:'独立复核', checkB:'独立复核',
  ready:'复核通过', authorized:'等待交接', sent:'已交接', cancelled:'已结束', unresolved:'证据不足',
};
const designProblems = {
  changed:'项目权限、责任人或参与者已变化。请按当前范围重新发起。',
  invalid:'回复格式或材料不符合要求。可重新请求本次评审。',
  unknown:'执行结果尚未确认。为防止重复扣费，已停止自动重试。',
  failed:'这一步没有完成。请检查执行工具或交接条件。',
  session:'评审会话重复或缺少凭据，未采纳。',
  expired:'已到截止时间，未自动通过。', budget:'已用完本轮调用次数，尚未完成。',
  quota:'执行额度不足，恢复后可以继续。',
};
const designCards = () => [...(snapshot.inbox?.decisionPreview ?? []),
  ...(snapshot.inbox?.designs ?? []).flatMap(row => row.decision ? [row.decision] : [])];
let meetingSeats = [], meetingRoster, selectedSeat = 0;
const seatTitles = ['主持人','讨论者 1','讨论者 2','讨论者 3','讨论者 4'];
const shortChoice = (value,max=48) => {
  const clean = value.replace(/^(?:选项\s*)?[01AB][.、：:\s]+/,'').trim();
  if(clean.length<=max) return clean;
  const sentence=clean.split(/[。；;]/)[0];
  return sentence.length<=max ? sentence : clean.slice(0,max)+'…';
};
function seatBadge(person, index) {
  const badge=node('span',person ? initial(person.name) : '+','seat-badge');
  badge.dataset.seat=index;
  badge.setAttribute('aria-hidden','true');
  return badge;
}
function inviteAt(index,id) {
  const {people}=meetingRoster;
  if(!people.some(p=>p.id===id && p.kind))return;
  const taken=meetingSeats.findIndex(s=>s.id===id);
  if(taken===index)return;
  if(taken>=0) meetingSeats[taken].id=meetingSeats[index].id;
  meetingSeats[index].id=id;
  for(const slot of meetingSeats) slot.auto=false;
  const unfilled=meetingSeats.findIndex(s=>!s.id);
  selectedSeat=unfilled<0?index:unfilled;
  paintSeats();
}
function paintSeats() {
  const {people,perspectives}=meetingRoster;
  const names=meetingSeats.map(slot=>people.find(p=>p.id===slot.id));
  const count=names.filter(Boolean).length;
  const desk=byId('design-seats');
  const pick=i=>{
    selectedSeat=i;
    paintSeats();
    byId('design-seats').querySelectorAll('.rt-person')[i].focus({preventScroll:true});
  };
  const table=Roundtable.scene(names,{selected:selectedSeat,pick,drop:inviteAt});
  table.buttons.forEach((b,i)=>{
    b.classList.add('meeting-seat');
    b.setAttribute('aria-label',seatTitles[i]+'，'+(names[i]?.name||'空位'));
    if(names[i]) {
      b.draggable=true;
      b.ondragstart=event=>event.dataTransfer.setData('application/x-perpetua-seat',names[i].id);
    }
  });
  desk.replaceChildren(table.wrap);
  const active=meetingSeats[selectedSeat];
  const label=names[selectedSeat]?.name||seatTitles[selectedSeat];
  byId('rt-focus-title').textContent=label+' · '+(selectedSeat?'讨论者':'主持人');
  const lenses=byId('rt-lenses');
  const display=()=>{
    byId('design-lens').textContent=perspectives.find(p=>p.id===active.focus).description;
    for(const chip of lenses.children)chip.setAttribute('aria-pressed',String(chip.dataset.focus===active.focus));
  };
  lenses.replaceChildren(...perspectives.map(item=>{
    const chip=button(item.name,()=>{active.focus=item.id;display();},'');
    chip.dataset.focus=item.id;
    chip.title=item.description;
    return chip;
  }));
  display();
  byId('design-count').textContent=count+' / '+meetingSeats.length;
  byId('design-who').textContent=(names[selectedSeat]?'替换 '+label+'，或点其他人交换位置':'选择'+seatTitles[selectedSeat])+' · 也可以拖到座位上';
  const list=byId('design-list');
  list.replaceChildren(...people.map(person=>{
    const taken=meetingSeats.findIndex(slot=>slot.id===person.id);
    const item=button('',()=>{
      inviteAt(selectedSeat,person.id);
      list.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
    },'roster-member');
    const swap=taken>=0 && taken!==selectedSeat && count===meetingSeats.length;
    item.disabled=(taken>=0 && !swap) || !person.kind;
    item.setAttribute('aria-label',swap?'与'+person.name+'交换席位':'邀请'+person.name+(taken>=0?'，已入会':''));
    item.draggable=Boolean(person.kind);
    item.ondragstart=event=>event.dataTransfer.setData('application/x-perpetua-seat',person.id);
    item.title=item.getAttribute('aria-label');
    const name=node('span');
    const title=(person.roles??[]).map(r=>memberRoles[r]?.[0]).filter(Boolean)[0];
    const tool=person.kind?agents[person.kind]+(person.standIn?' · 代 '+agents[person.standIn]:''):'工具不可用';
    name.append(node('strong',person.name),node('small',[title,tool].filter(Boolean).join(' · ')));
    const face=Roundtable.portrait(Roundtable.faceIndex(person));
    face.classList.add('rt-mini');
    item.append(face,name,node('span',swap?'⇄':taken>=0?'✓':person.kind?'+':'—','roster-sign'));
    return item;
  }));
  const error=byId('design-error');
  const comparison=byId('design-subject').value==='compare';
  const shortage=people.filter(p=>p.kind).length<meetingSeats.length;
  byId('seat-less').hidden=byId('seat-more').hidden=comparison;
  byId('seat-less').disabled=meetingSeats.length<=2;
  byId('seat-more').disabled=meetingSeats.length>=5 || meetingSeats.length>=people.filter(p=>p.kind).length;
  byId('rt-rounds-field').hidden=comparison;
  byId('meeting-limit').textContent=comparison?'最多 12 次调用 · 24 小时后暂停':'本轮最多 '+roundCalls(meetingSeats.length,Number(byId('design-rounds').value))+' 次调用 · 只讨论，不开单';
  error.textContent=shortage?'可用成员不足，请减少人数或检查团队的工具设置。':'';
  byId('design-confirm').disabled=count!==meetingSeats.length;
}
// Seat the default team out of the box: by the topic's role order first, then anyone else
// who can take part. The secretary organises the meeting and is not seated by default.
function castSeats(only) {
  const {people}=meetingRoster;
  const subject=byId('design-subject').value;
  const order=subject==='compare'?['engineer','qa','researcher']:subjectInfo(subject).cast??[];
  const taken=new Set(meetingSeats.map(s=>s.id).filter(Boolean));
  const ready=people.filter(p=>p.kind && !taken.has(p.id) && !(p.roles??[]).every(r=>r==='secretary'));
  const pool=[...order.flatMap(role=>ready.filter(p=>p.roles?.includes(role))),...ready];
  meetingSeats.forEach((slot,i)=>{
    if(slot.id || (only!==undefined && i!==only))return;
    const next=pool.find(p=>!taken.has(p.id));
    if(next){slot.id=next.id;slot.auto=true;taken.add(next.id);}
  });
}
function startSeats(previous) {
  meetingRoster=snapshot.inbox.designRoster;
  selectedSeat=0;
  const defaults=subjectInfo(byId('design-subject').value).seats;
  meetingSeats=(previous?.panel.map((p,i)=>p.focus || defaults[i]) ?? defaults).map((fallback,i)=>{
    const old=previous?.panel?.[i];
    return {id:meetingRoster.people.find(p=>p.kind && p.id===old?.id)?.id,focus:old?.focus ?? fallback};
  });
  if(!previous)castSeats();
  selectedSeat=Math.max(0,meetingSeats.findIndex(slot=>!slot.id));
  paintSeats();
}
byId('seat-more').onclick=()=>{
  if(meetingSeats.length>=5)return;
  selectedSeat=meetingSeats.length;
  const more=subjectInfo(byId('design-subject').value).more??[];
  meetingSeats.push({focus:more[meetingSeats.length-3]??(meetingSeats.length===3?'risk':'operations')});
  castSeats(meetingSeats.length-1);
  paintSeats();
};
byId('seat-less').onclick=()=>{
  if(meetingSeats.length<=2)return;
  meetingSeats.splice(selectedSeat>0?selectedSeat:meetingSeats.length-1,1);
  const unfilled=meetingSeats.findIndex(m=>!m.id);
  selectedSeat=unfilled<0?Math.min(selectedSeat,meetingSeats.length-1):unfilled;
  paintSeats();
};
function meetingOverview(row) {
  const view=node('div',undefined,'meeting-overview');
  const steps=[['拟案','draft','repair'],['讨论','first','second','rebut','fact','resolve','unresolved'],['取舍','decide'],['修订','revise'],['复核','checkA','checkB'],['结论','ready','authorized','sent']];
  const at=steps.findIndex(([, ...stages])=>stages.includes(row.stage));
  const progress=node('ol',undefined,'meeting-steps');
  progress.setAttribute('aria-label','协商进度');
  steps.forEach(([label],index)=>{
    const step=node('li');
    const skipped=index===2 && at>2 && !row.chosen;
    const done=index<at || ['ready','sent'].includes(row.stage);
    step.dataset.state=skipped?'skipped':done?'done':index===at?(row.error || row.rejection || row.stage==='unresolved'?'hold':'current'):'later';
    if(index===at) step.setAttribute('aria-current','step');
    step.append(node('span',skipped?'–':done?'✓':String(index+1)),node('small',skipped?'未上报':label));
    progress.append(step);
  });
  if(at>=0) view.append(progress);
  const compare=row.comparison;
  const all=row.panel;
  const room=Roundtable.discussion(row,{
    frame:compare ? {goal:row.question,assumptions:compare.options} : undefined,
    voices:(compare?.opinions??[]).map(op=>({seat:op.seat,value:{
      insight:'我建议 '+(op.choice?'B':'A')+'。'+op.evidence,reason:op.blocker,question:''}})),
    challenge:row.rejection && compare?.rejectedBy!=null?{seat:compare.rejectedBy,tension:row.rejection}:undefined,
    minutes:row.stage==='ready'?{takeaway:shortChoice(row.materials.at(-1),100)}:undefined,
  });
  view.append(room);
  if(!compare)return view;
  const split=new Set(compare.opinions.map(o=>o.choice)).size>1;
  const summary=node('div',undefined,'comparison-head');
  summary.append(node('strong',compare.opinions.length<2?'备选方案':split?'意见有分歧':'两人都建议 '+(compare.opinions[0].choice?'B':'A')),
    node('small',compare.opinions.length<2?'收齐后公开意见':'初审意见 · 非授权'));
  view.append(summary);
  const options=node('div',undefined,'meeting-options');
  compare.options.forEach((value,index)=>{
    const side=node('div',undefined,'meeting-option');
    side.dataset.option=index;
    const supporters=compare.opinions.filter(o=>o.choice===index);
    const title=node('div',undefined,'option-caption');
    title.append(node('b',index?'B':'A'),node('strong',shortChoice(value,44)));
    side.append(title);
    const full=node('details');
    full.dataset.key=row.room+'-option-'+index;
    full.append(node('summary','查看依据'),node('p',value));
    if(compare.risks?.[index]) full.append(node('p','风险 · '+compare.risks[index]));
    for(const op of supporters) {
      const person=all[op.seat];
      const line=node('div',undefined,'option-person');
      line.append(seatBadge(person,op.seat),node('span',person.name));
      side.append(line);
      full.append(node('strong',person.name),node('p',op.evidence));
      if(op.blocker) full.append(node('p','待解决 · '+op.blocker));
    }
    if(!supporters.length) side.append(node('small',compare.opinions.length?'暂无人建议':'独立审阅后显示','muted'));
    side.append(full);
    options.append(side);
  });
  view.append(options);
  if(row.materials.length>1) {
    const revisions=node('div',undefined,'review-strip');
    row.materials.forEach((body,index)=>{
      const changes=row.history.filter(h=>h.version===index+1);
      const reject=changes.find(h=>h.kind==='reject');
      const checks=changes.filter(h=>h.kind==='verify').length;
      const label=reject?reject.actor+' 退回':checks===2?'两人通过':index===0?'初审':checks===1?'一人通过':'待复核';
      const entry=node('details');
      entry.dataset.key=row.room+'-revision-'+index;
      entry.dataset.result=reject?'rejected':checks===2?'passed':'open';
      const head=node('summary');
      head.append(node('small','第 '+(index+1)+' 版'),node('strong',label));
      entry.append(head);
      const content=node('div',undefined,'review-text');
      if(reject) content.append(node('strong',reject.detail));
      content.append(node('p',body,'design-body'));
      entry.append(content);
      revisions.append(entry);
    });
    view.append(revisions);
  }
  if(row.rejection) {
    const rejected=all[compare.rejectedBy];
    const alert=node('div',undefined,'meeting-alert');
    alert.append(node('strong',rejected?rejected.name+' 退回 · 待主笔修订':'上轮退回原因'),node('p',row.rejection));
    view.append(alert);
  }
  return view;
}

let replacingDesign,invitationDraft;
const roundCalls=(size,rounds)=>size+2+3*rounds;
byId('design-rounds').onchange=()=>paintSeats();
function openDesign(project,previous,key='idea',invite) {
  const subject=byId('design-subject'),menu=byId('design-project'),field=byId('design-request');
  replacingDesign=previous;
  invitationDraft=invite?.source;
  byId('design-rounds').value=String(previous?.workshop?.max ?? 3);
  subject.value=previous?(previous.subject||'compare'):key;
  const available=projects().filter(p=>p.state==='active' && p.departmentStatus?.stoppedAt==null);
  menu.value=project||'';
  const projectButton=byId('rt-link-project'),picker=byId('rt-project-picker'),search=byId('rt-project-search');
  const setProject=id=>{
    menu.value=id;
    projectButton.textContent=id?'◈ '+projectName(id):'＋ 关联项目';
    picker.hidden=true;
  };
  const results=()=>{
    const matches=available.filter(p=>p.title.toLowerCase().includes(search.value.trim().toLowerCase()));
    byId('rt-projects').replaceChildren(...[{id:'',title:'不关联项目'},...matches].map(item=>{
      const b=button(item.title,()=>setProject(item.id),'');
      b.setAttribute('aria-pressed',String(item.id===menu.value));
      return b;
    }));
  };
  projectButton.disabled=Boolean(previous);
  setProject(menu.value);
  projectButton.onclick=()=>{
    picker.hidden=!picker.hidden;
    if(!picker.hidden){search.value='';results();search.focus();}
  };
  search.oninput=results;
  search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();byId('rt-projects').querySelectorAll('button')[1]?.click();}};
  const topics=byId('rt-subjects');
  const describe=()=>{
    field.placeholder=subjectInfo(subject.value).question;
    field.minLength=subject.value==='compare'?5:1;
    for(const btn of topics.children)btn.setAttribute('aria-pressed',String(btn.dataset.subject===subject.value));
  };
  topics.replaceChildren(...subjectKeys().map(k=>{
    const btn=button(subjectInfo(k).name,()=>{
      if(subject.value===k)return;
      if(k==='compare' && meetingSeats.length>3 && meetingSeats.slice(3).some(s=>s.id)){
        byId('design-error').textContent='比较方案限三位，请先移除多余席位。';
        return;
      }
      subject.value=k;
      describe();
      const old=meetingSeats;
      const defaults=subjectInfo(k).seats;
      meetingSeats=Array.from({length:k==='compare'?3:old.length},(_,i)=>({id:old[i]?.auto?undefined:old[i]?.id,focus:defaults[i]||old[i]?.focus||'risk'}));
      if(!previous)castSeats();
      selectedSeat=Math.max(0,meetingSeats.findIndex(m=>!m.id));
      paintSeats();
    },'');
    btn.dataset.subject=k;
    btn.disabled=Boolean(previous);
    return btn;
  }));
  describe();
  startSeats(previous);
  const hint=byId('rt-invitation');
  hint.hidden=!invite?.source;
  if(invite) {
    const size=Math.min(5,Math.max(2,invite.people.length||3));
    const defaults=subjectInfo(subject.value).seats;
    meetingSeats=Array.from({length:size},(_,i)=>({id:invite.people[i]?.id,focus:defaults[i]||['risk','operations'][i-3]}));
    // Named people keep their seats; with no unmatched names the rest come from the default team.
    if(!invite.unknown?.length && !invite.ambiguities?.length)castSeats();
    selectedSeat=Math.max(0,meetingSeats.findIndex(m=>!m.id));
    paintSeats();
    const issue=(invite.people.length>5?'最多五人，以下仅列出前五位。':'')+
      (invite.ambiguities?.length?'需核对同名或不可用成员：'+invite.ambiguities.join('、')+'。':'')+
      (invite.unknown?.length?'请核对未匹配的名字：'+invite.unknown.join('、')+'。':'');
    hint.textContent=issue+'按姓名匹配了 '+invite.people.length+' 位同事，请核对出席名单、主持人和议题。';
  }
  const draft=selectRoute().page==='discussions'?'':byId(selectRoute().page==='project'?'project-say':'secretary-text').value;
  field.value=previous?.request ?? invite?.topic ?? draft;
  byId('design-note').textContent=previous?'调整会结束原讨论，旧授权不会沿用。':'只分享议题文字。点桌边的人可以换座或换视角。';
  byId('design-dialog').showModal();
  field.focus({preventScroll:true});
}
byId('design-new').onclick = () => openDesign();
byId('design-project-new').onclick = () => openDesign(selectRoute().projectId);
byId('design-close').onclick = () => byId('design-dialog').close();
byId('design-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, session = generation, submit = form.querySelector('button[type=submit]');
  if (submit.disabled) return;
  const subject = byId('design-subject').value==='compare'?undefined:byId('design-subject').value;
  const project = byId('design-project').value || null, request = byId('design-request').value.trim();
  if (request.length < (subject?1:5)) { byId('design-error').textContent = '请写下具体问题。'; return; }
  const previous = replacingDesign;
  const panel=meetingSeats.map(({id,focus})=>{
    const {version,kind}=meetingRoster.people.find(p=>p.id===id);
    return {id,focus,version,kind};
  });
  const rounds = subject ? Number(byId('design-rounds').value) : undefined;
  const source = stableRequestId(form,{project,subject,request,panel,rounds,previous:previous?.room});
  submit.disabled = true;
  try {
    const result = previous ? await post('/v1/designs/actions',{kind:'replace',room:previous.room,version:previous.version,source,request,panel,
        ...(subject ? {rounds} : {})})
      : await post('/v1/designs',{project,source,request,panel,subject,rounds,calls:subject?roundCalls(panel.length,rounds):12});
    if (session !== generation) return;
    byId('design-dialog').close();
    const origin = byId(selectRoute().page==='secretary' ? 'secretary-text' : 'project-say');
    if (!previous && selectRoute().page!=='discussions' && (origin.value.trim()===request || origin.value.trim()===invitationDraft)) { origin.value=''; origin.dispatchEvent(new Event('input')); }
    delete form.dataset.requestPayload;
    await refreshTask;
    if (session !== generation) return;
    await refresh();
    if (session === generation) location.hash = subject || !project || selectRoute().page==='discussions' ? discussionUrl(result) : '#/project/' + encodeURIComponent(project);
  } catch (error) {
    if (session === generation) byId('design-error').textContent = error.message;
  } finally { submit.disabled = false; }
};

function designStatus(row) {
  if (row.error) return '已暂停';
  return row.rejection && row.stage === 'revise' ? '复核退回' : designSteps[row.stage];
}
function designSummary() {
  const rooms = snapshot.inbox?.designs;
  byId('design-new').hidden = !rooms;
  const panel = byId('design-progress');
  panel.hidden = !rooms?.length;
  if (!rooms) { panel.replaceChildren(); return; }
  const sorted = [...rooms].sort((a,b)=>Number(Boolean(b.decision))-Number(Boolean(a.decision)) || b.updated-a.updated);
  const details = node('details');
  details.open = Boolean(panel.querySelector('details[open]'));
  const due = rooms.reduce((n,r)=>n+(r.reviewDue||0),0);
  details.open ||= due>0;
  details.append(node('summary','战略委员会 · ' + rooms.length + (due ? ' · ' + due + ' 项待复盘' : '')));
  for (const row of sorted) {
    const link = node('a',undefined,'design-link');
    link.href = discussionUrl(row);
    link.append(node('strong',shortChoice(row.question,48)),node('small',(row.project?projectName(row.project):'独立话题')+' · '+row.lead+' · '+designStatus(row)));
    details.append(link);
  }
  panel.replaceChildren(details);
}

function workCard(row) {
  if(row.subject) {
    const link=meetingLink(row);
    link.className='discussion-row';
    const summary=node('span');
    summary.append(node('strong',shortChoice(row.question,54)),node('small',shortChoice(row.takeaway||row.members.join('、'),64)));
    link.append(topicIcon(row.subject),summary,node('span',designStatus(row),'room-label'));
    return link;
  }
  const card = node('article',undefined,'card proposal-track');
  const heading = node('div',undefined,'proposal-heading');
  const status = node('span',designStatus(row),'proposal-phase');
  status.dataset.phase = row.stage;
  const version = row.materials.length ? '第 '+row.materials.length+' 版 · ' : '';
  heading.append(node('small','方案协商 · '+(version || '')+row.calls+' 次调用'),status);
  card.append(heading,node('h3',shortChoice(row.question,90)),meetingOverview(row));
  if (row.previousRequest) card.append(node('p','原问题 · '+row.previousRequest,'muted'));
  if (row.chosen) card.append(node('p','你的选择 · '+row.chosen,'proposal-selection'));
  const finished = ['sent','cancelled'].includes(row.stage);
  const action = (kind,extra={}) => post('/v1/designs/actions',{kind,room:row.room,version:row.version,...extra});
  const controls = node('div',undefined,'actions');
  if (row.ticket) {
    const link = node('a','查看工单 '+row.ticket);
    link.href='#/tickets/'+encodeURIComponent(row.ticket);
    card.append(link);
  } else if (row.error) {
    card.append(node('p',designProblems[row.error],row.rejection?'muted':'proposal-rejection'));
    if (!row.active && !row.granted && ['budget','quota','invalid','expired','failed'].includes(row.error))
      controls.append(button('继续协商',()=>approve('继续当前方案，期限延长到 24 小时后。'+(row.remaining ? '剩余 '+row.remaining+' 次调用。':'追加 8 次调用。'),()=>action('resume'))));
  } else if (row.decision) {
    controls.append(button('比较方案并选择',()=>{
      byId('decision-list').replaceChildren(decisionCard(row.decision));
      byId('decision-title').textContent='待你决定';
      byId('decision-result').textContent='';
      decisionCenter.showModal();
    },''));
  } else if (row.stage==='ready') {
    card.append(node('p','两人已复核。需要推进时，可另行确认工单。','proposal-next'),ticketFromDiscussion(row));
  } else if(row.stage==='unresolved') card.append(node('p',row.reason || '尚有未解决的事实问题，请补充依据后重新评审。','proposal-rejection'));
  else if (!finished && row.stage==='authorized') card.append(node('p','已授权，正在交接。','proposal-next'));
  if(row.granted && !finished) controls.append(button('撤回实施授权',()=>approve('撤回尚未交接的授权？',()=>action('withdraw'))));
  if (!finished) {
    card.append(node('small','剩余 '+row.remaining+' 次 · '+date(row.due)+' 到期','muted'));
    if (!row.active) controls.append(button('调整议题或人员',()=>openDesign(row.project,row)));
    controls.append(button('结束协商',()=>approve('结束本次协商？已发生的调用会保留，后续回复不会再推进方案。',()=>action('cancel'))));
  }
  card.append(controls);
  const detail=node('details',undefined,'proposal-history');
  detail.dataset.key=row.room;
  detail.append(node('summary','查看方案与评审记录'),node('p','原始问题 · '+row.request));
  if(row.acceptance) detail.append(node('p','验收要求 · '+row.acceptance));
  if(row.materials.length>1) {
    const delta=node('details');
    delta.dataset.key=row.room+'-changes';
    delta.append(node('summary','对比最近两版'));
    const [before,after]=row.materials.slice(-2).map(body=>body.split(/(?<=[。！？])|\n/).map(s=>s.trim()).filter(Boolean));
    for(const [title,lines,other] of [['上一版',before,after],['这一版',after,before]]) {
      const change=node('section',undefined,'design-diff');
      change.append(node('strong',title),node('p',lines.filter(line=>!other.includes(line)).join(' ') || '没有变化'));
      delta.append(change);
    }
    detail.append(delta);
  }
  if(row.materials.length===1) row.materials.forEach((body,index)=>{
    const entry=node('details');
    entry.dataset.key=row.room+'-'+index;
    entry.open=false;
    entry.append(node('summary','第 '+(index+1)+' 版'),node('p',body,'design-body'));
    detail.append(entry);
  });
  const usage = (row.usage ?? []).reduce((sum,u)=>sum+Number(u.input_tokens||0)+Number(u.output_tokens||0),0);
  detail.append(node('p','已调用 '+row.calls+' 次 · '+(usage ? '已记录 '+usage.toLocaleString()+' 个输入及输出 token' : '暂无用量回执'),'muted'));
  const list=node('ol');
  for(const event of [...(row.history ?? [])].reverse()) {
    const item=node('li');
    item.dataset.kind=event.kind;
    const line=node('details');
    line.dataset.key=row.room+'-event-'+list.children.length+'-'+event.version+'-'+event.kind;
    line.append(node('summary',event.actor+' · '+historyNames[event.kind]),node('p',event.detail));
    item.append(node('small','第 '+event.version+' 版','proposal-version'),line);
    list.append(item);
  }
  detail.append(list);
  card.append(detail);
  return card;
}

const decisionCenter = byId('decision-center');
let decisionSignature;
function waitingCount() {
  const inbox = snapshot.inbox;
  return (snapshot.secretary?.pendingCount ?? 0) + (inbox ? inbox.pendingDecisions.length + inbox.pendingSupportReviews.length
    + inbox.pendingOwnerMessages.filter(message => message.proposal).length
    + designCards().filter(card => card.selected == null).length : 0);
}

function decisionCard(item) {
  const { terms, escalation, selected, lead } = item;
  const card = node('article', undefined, 'choice-card');
  const due = escalation.due ? ' · ' + date(escalation.due) + ' 前' : '';
  card.append(node('small', (item.project ? projectName(item.project) : '独立话题') + ' · 第 ' + item.version + ' 版 · ' + lead + ' 负责' + due, 'muted'), node('h3', terms.question));
  if (selectRoute().page === 'secretary') {
    const link = node('a',item.workVersion?'查看讨论记录 →':'查看项目协商记录 →','choice-project');
    link.href = item.workVersion ? discussionUrl({room:item.key}) : '#/project/' + encodeURIComponent(item.project);
    link.onclick = () => decisionCenter.close();
    card.append(link);
  }
  if (selected != null) {
    const next = { revising: '等' + lead + '修订', verification: '等待独立复核', ready: '复核通过，实施需另行授权' };
    card.append(node('strong', '已选「' + terms.options[selected] + '」'), node('p', next[item.phase]));
    if (item.rejection) card.append(node('p', '上次复核未通过 · ' + item.rejection));
    return card;
  }
  if (item.previous) {
    const prior = item.previous.terms;
    const changes = {question:'问题', scope:'范围', options:'选项', acceptance:'验收要求', evidence:'依据'};
    const changed = Object.keys(changes).filter(key => JSON.stringify(terms[key]) !== JSON.stringify(prior[key]));
    card.append(node('p', '上次选了「' + prior.options[item.previous.selection] + '」。'
      + (changed.map(key => changes[key]).join('、') || '方案版本') + '已变化，请重新选择。', 'choice-change'));
    for (const key of changed) card.append(node('p', changes[key] + ' · ' + [prior[key]].flat().join(' / ')
      + ' → ' + [terms[key]].flat().join(' / '), 'muted'));
  }
  card.append(node('p', item.discussionEvidence));
  const form = node('form'), choices = node('div', undefined, 'choice-options');
  const submit = node('button', '确认选择，交给' + lead + '修订');
  submit.disabled = true;
  terms.options.forEach((option, index) => {
    const label = node('label'), radio = node('input');
    radio.type = 'radio';
    radio.name = 'selection';
    radio.value = String(index);
    radio.required = true;
    radio.onchange = () => { submit.disabled = false; };
    label.append(radio, node('strong', option), node('span', item.reviews.find(review => review.choice === index)?.evidence, 'muted'));
    choices.append(label);
  });
  const detail = node('details');
  detail.append(node('summary', '查看依据与适用范围'), node('p', terms.scope + ' · ' + terms.acceptance), node('p', terms.evidence));
  for (const reply of item.rebuttals) detail.append(node('p', reply.reviewer + ' 补充 · ' + reply.evidence));
  const status = node('div');
  status.setAttribute('role', 'status');
  form.append(choices, node('p', lead + '建议「' + terms.options[escalation.recommended] + '」 · ' + escalation.reason, 'choice-advice'),
    node('p', '暂不决定 · ' + escalation.consequence, 'muted'), detail,
    node('small', '只记录本次取舍，不启动实施。', 'muted'), submit, status);
  form.onsubmit = async event => {
    event.preventDefault();
    const session = generation;
    const selection = Number(new FormData(form).get('selection'));
    for (const control of form.elements) control.disabled = true;
    status.textContent = '正在保存…';
    try {
      if (item.workVersion) await post('/v1/designs/actions',{kind:'decide',room:item.key,version:item.workVersion,revision:item.revision,issue:item.issue,selection});
      else await post('/v1/secretary/decision-preview', {key:item.key, revision:item.revision, issue:item.issue, selection});
      if (session !== generation) return;
      if (selectRoute().page !== 'secretary') decisionCenter.close();
      status.textContent = '已记录，正在更新进展…';
      byId('decision-result').textContent = '已选「' + terms.options[selection] + '」，等待' + lead + '修订。';
    } catch (error) {
      if (session !== generation) return;
      if (error.code === 'decision_changed' || error.code === 'design_changed') {
        byId('decision-result').textContent = '方案已更新，原选择未提交。请核对最新内容。';
      } else {
        status.textContent = '未能确认保存结果，请重试。';
        for (const control of form.elements) control.disabled = false;
        return;
      }
    }
    await refreshTask;
    if (session === generation) await refresh();
  };
  card.append(form);
  return card;
}

function renderDecisions() {
  const cards = designCards();
  const targets = () => [...byId('secretary-feed').querySelectorAll('.decision, .topic-report.open')];
  const entries = targets().map(target => {
    const title = target.querySelector('h3,strong')?.textContent || '待确认事项';
    const detail = target.querySelector('p')?.textContent;
    return {title:detail ? title + ' · ' + headline(detail, 55) : title, due:Number(target.dataset.due) || null};
  });
  const signature = JSON.stringify([cards, entries]);
  if (decisionSignature === signature) return;
  decisionSignature = signature;
  // Resolve against the current feed, in feed order. Sorting the index must never redirect a jump.
  const pending = entries.map(({title, due}, index) => {
    const jump = button(title + '  →', () => {
      const target = targets()[index];
      if (!target) return;
      decisionCenter.close();
      if (!secretaryWide.matches && byId('secretary').dataset.panel === 'open') {
        secretaryPanelOpen = false;
        renderSecretaryPanel();
      }
      if (!target.matches('a')) target.tabIndex = -1;
      target.focus({preventScroll:true});
      target.scrollIntoView({block:'start'});
    }, 'secondary choice-jump');
    if (due) jump.append(node('small', '截止 ' + date(due)));
    return {due, element:jump};
  });
  for (const card of cards) {
    if (card.selected == null) pending.push({due:card.escalation.due, element:decisionCard(card)});
  }
  const list = byId('decision-list');
  pending.sort((a,b) => (a.due || Infinity) - (b.due || Infinity));
  list.replaceChildren(...pending.map(row => row.element), ...cards.filter(c => c.selected != null).map(decisionCard));
  if (!list.childElementCount) list.append(node('p', '暂无待决定事项。'));
  byId('decision-title').textContent = waitingCount() ? '待你决定 · ' + waitingCount() : '方案进展';
}
byId('decision-open').onclick = () => {
  decisionSignature = undefined;
  byId('decision-result').textContent = '';
  renderDecisions();
  decisionCenter.showModal();
};
byId('decision-close').onclick = () => decisionCenter.close();

function renderSecretary(active) {
  const inbox = snapshot.inbox;
  if (relaySeenUpTo === null && snapshot.secretaryChat) relaySeenUpTo = Math.max(0, ...(snapshot.secretaryChat?.messages ?? []).map(message => message.answeredAt ?? 0));
  // Cards of messages no longer in the conversation are dropped, so the caches stay as long as the chat.
  const shownIds = new Set((snapshot.secretaryChat?.messages ?? []).map(message => message.id + ':'));
  for (const cache of [relayNodes, relayOpen]) for (const key of cache.keys()) if (!shownIds.has(key.slice(0, key.lastIndexOf(':') + 1))) cache.delete(key);
  for (const key of relayPlayed) if (!shownIds.has(key.slice(0, key.lastIndexOf(':') + 1))) relayPlayed.delete(key);
  relayLatest = (snapshot.secretaryChat?.messages ?? []).filter(message => message.actions?.some(relayOf)).at(-1)?.id ?? null;
  renderSecretaryRecovery();
  const timeline = [...secretaryTimeline(), ...secretaryChat()];
  pollSecretary();
  const receipts = latestBy([...(snapshot.messages?.messages ?? []), ...(inbox?.pendingOwnerMessages ?? [])], item => item.messageId);
  for (const message of receipts) {
    const text = ownText.get(message.messageId);
    if (text) timeline.push([message.createdAt, node('p', text, 'owner-message')]);
    if (message.state === 'awaiting_confirmation') {
      const item = entry('需要你确认', describe(message), 'reply card decision');
      item.dataset.due = message.expiresAt;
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
  designSummary();
  const preview = Boolean(inbox?.decisionPreview);
  byId('secretary-form').hidden = preview;
  byId('secretary-text').placeholder = '告诉' + secretaryName() + '你想做什么，或说「开个研讨会，邀请小林、阿禾讨论新选题」';
  if (!timeline.length && (preview || snapshot.secretaryChat)) {
    const intro = node('section', undefined, 'secretary-welcome');
    const heading = preview ? (waitingCount() ? '有方案需要你定方向' : '查看方案的下一步') : '今天想推进什么？';
    intro.append(node('h2', heading));
    if (preview) {
      intro.append(node('p', '隔离演示 · 使用示例数据，关闭服务后清空。不会发送消息或派工。', 'muted'));
      if (inbox.decisionPreview.length) intro.append(button(inbox.decisionPreview[0].terms.question, () => byId('decision-open').click()));
    } else {
      intro.append(node('p', '选一个开头，补充后再发送。', 'muted'));
      for (const [title, draft] of [['查进度','帮我整理当前项目的进展，列出需要我决定的事。'],
        ['记想法','帮我记一个想法：'], ['一起想想','帮我理清这个想法，先不用执行。']]) {
        intro.append(button(title, () => {
          const input = byId('secretary-text');
          if (title==='一起想想' && inbox?.designs) { openDesign(); return; }
          if (!input.value.trim()) input.value = draft;
          input.focus();
          fitComposer();
        }));
      }
    }
    byId('secretary-feed').replaceChildren(intro);
  }
  if (decisionCenter.open) renderDecisions();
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
  // Department work (research, writing, reviews, engineering jobs) is in progress too, as 公司此刻 shows it.
  for (const { person, doing } of workNow().filter(item => item.working))
    running.push(entry(departments[person.department] + ' · ' + person.name, doing));
  fill('running', running, '暂无进行中的任务。');
  renderNotifications();
  renderTeamNow();
  renderOverview(active, running.length, schedule);
  // The conversation reads oldest to newest; land on the latest turn once, not on every 30-second refresh.
  if (!secretaryLanded && timeline.length) {
    secretaryLanded = true;
    requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
  }
}

let secretaryLanded = false;
let secretaryLeft = null;
function renderOverview(active, runningCount, schedule) {
  const waiting = waitingCount();
  const hour = new Date().getHours();
  byId('overview-greeting').textContent = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  byId('overview-line').textContent = (waiting ? waiting + ' 件事等你决定' : '今天没有要你决定的事')
    + (active.length ? '，' + active.length + ' 个项目在授权范围内继续推进。' : '。');
  let next = null;
  if (schedule) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: schedule.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date());
    const now = Number(parts.find(part => part.type === 'hour').value) * 60 + Number(parts.find(part => part.type === 'minute').value);
    const slots = [['早报', schedule.morningMinute], ['日报', schedule.eveningMinute]].filter(([, minute]) => minute != null).sort((a, b) => a[1] - b[1]);
    next = slots.find(([, minute]) => minute > now) ?? (slots[0] ? [slots[0][0], slots[0][1], '明天'] : null);
  }
  const stat = (label, value, tone, note) => {
    const item = node('div', undefined, 'stat ' + tone);
    item.append(node('span', label, 'stat-label'), node('strong', String(value), 'stat-value'));
    if (note) item.append(node('span', note, 'stat-note'));
    return item;
  };
  byId('overview-stats').replaceChildren(
    stat('等你决定', waiting, waiting ? 'attn' : 'calm', waiting ? '点击页头查看' : '没有积压'),
    stat('进行中', runningCount, 'green', runningCount ? '员工正在执行' : '暂时空闲'),
    stat('推进中项目', active.length, 'blue', '授权范围内'),
    stat('下次汇报', next ? time(next[1]) : '—', 'purple', next ? (next[2] ? next[2] + ' ' : '') + next[0] : '未设置'),
  );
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
    if (['failed', 'unknown'].includes(item.state)) row.append(node('p', '要重发就跟秘书说一声。', 'muted'));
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
// A person runs on their own tool, or follows their department step until one is set.
const memberSteps = { secretary:'secretary', product:'secretary', business_lead:'secretary', product_operator:'secretary', engineer:'engineering', qa:'engineering', editor:'operations.writer',
  reviewer:'operations.reviewer', channel_operator:'operations.topics', researcher:'lab' };
function personAgent(person, explain) {
  if (person.runtime) return agents[person.runtime];
  const step = snapshot.agents?.roles.find(item => item.role === memberSteps[person.role]);
  if (!step) return '';
  return agents[step.agent] + (explain ? '（跟随' + (departments[step.department] ?? '') + step.label + '设置）' : '');
}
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
  return button('续接会话', () => {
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

const deliveryStates = jobStates;
// What waits on the 老板 first (In Review, Blocked, anything to confirm), then fresh results, then work in motion, then
// parked Backlog. Everything else folds away.
const deliveryTiers = { offered: 'needs', interrupted: 'needs', unknown_start: 'needs', blocked: 'needs', in_review: 'needs', done: 'done',
  queued: 'working', running: 'working', awaiting_resource: 'working', awaiting_worker: 'working', draining: 'working', backlog: 'parked' };
const tierLabels = { needs: '需要你', done: '刚完成', working: '进行中', parked: 'Backlog' };
const tierOrder = ['needs', 'done', 'working', 'parked'];
const recentSessionMs = dayMs, recentResultMs = 3 * dayMs;

function lastSessionAt(found) {
  const times = [found?.continuation?.lastActiveAt, ...(found?.sessions ?? []).map(session => session.lastActiveAt)].filter(value => value != null);
  return times.length ? Math.max(...times) : null;
}

function projectTier(project, delivery, sessionAt, now) {
  if (project.departmentStatus?.stoppedAt != null) return null;
  const tier = delivery && deliveryTiers[delivery.state];
  if (tier === 'needs' || tier === 'working' || tier === 'parked') return tier;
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
  if (delivery) parts.push(headline(delivery.goal) + ' · ' + (deliveryStates[delivery.state] || delivery.state) + '。');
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
    // The project shows its open tickets; the one needing him most sets its tier.
    const open = (snapshot.engineering?.deliveries ?? []).filter(item => item.projectId === project.id && item.ticketKey && !closedTicket(item))
      .sort((a, b) => tierOrder.indexOf(deliveryTiers[a.state]) - tierOrder.indexOf(deliveryTiers[b.state]) || ticketOrder.indexOf(a.status) - ticketOrder.indexOf(b.status));
    const found = registered.get(project.id), delivery = open[0] ?? latestDelivery.get(project.id), sessionAt = lastSessionAt(found);
    return { project, found, delivery, open, brief: briefs.get(project.id), sessionAt, tier: projectTier(project, delivery, sessionAt, now) };
  });
  const byRecent = (a, b) => (b.sessionAt ?? -Infinity) - (a.sessionAt ?? -Infinity) || a.project.title.localeCompare(b.project.title);
  const moving = rows.filter(row => row.tier).sort((a, b) => tierOrder.indexOf(a.tier) - tierOrder.indexOf(b.tier) || byRecent(a, b));
  const idle = rows.filter(row => !row.tier).sort(byRecent);
  byId('projects').replaceChildren(...moving.map(({ project, found, delivery, open, brief, tier }) => {
    const row = node('div', undefined, 'project-row');
    row.dataset.project = project.id;
    const main = node('div'), title = node('h3');
    title.append(projectPageLink(project), node('span', tierLabels[tier], 'tier ' + tier));
    main.append(title);
    const design = snapshot.inbox?.designs?.find(item=>item.project===project.id && !['sent','cancelled'].includes(item.stage));
    if (design) {
      const link = node('a', '方案 · '+designStatus(design)+' · '+headline(design.question,40), 'design-project-status');
      link.href = '#/project/' + encodeURIComponent(project.id);
      main.append(link);
    }
    const summary = projectSummary(open.length ? null : delivery, brief, found);
    if (summary) main.append(node('p', summary, 'project-summary'));
    // What stops it, in words, right where the Owner sees that it stopped.
    const stuck = delivery && delivery.state === 'interrupted'
      ? (snapshot.team?.jobs ?? []).find(job => job.id === delivery.reportId)?.detail : null;
    if (stuck) main.append(node('p', '卡在：' + stuckReason(stuck), 'project-stuck'));
    if (tier === 'needs') {
      // Decisions are gathered by the secretary; the department page only points there.
      const link = node('a', '去秘书处处理');
      link.href = '#/secretary';
      main.append(link);
    }
    if (open.length) { const list = node('div', undefined, 'project-tickets-inline'); list.append(...open.slice(0, 5).map(item => ticketRow(item))); main.append(list); }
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
    const title = node('h3'); title.append(projectPageLink(project));
    main.append(title, node('p', (project.departmentStatus?.stoppedAt != null ? '已停止 · ' : '')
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
}

function projectPageLink(project) {
  const link = node('a', project.title, 'project-link');
  link.href = '#/project/' + encodeURIComponent(project.id);
  return link;
}

// The first line of a job's failure in the Owner's words, without the member name.
function stuckReason(detail) {
  return humanize(String(detail)).split('\n')[0].replace(/^[^·：]{1,20} · /, '').trim();
}

const jobSteps = ['Todo', 'In Progress', 'In Review', 'Done'];
// Backlog, an unapproved offer and a shelved job ('closed') have not entered the flow, so they get no bar. Blocked is a
// red marker where In Review would be; an interrupted or unconfirmed run is a red marker at In Progress.
function jobProgress(state) {
  if (['closed', 'backlog', 'offered', 'cancelled'].includes(state)) return { at: -1, stuck: '', shelved: true };
  const at = { queued: 0, awaiting_resource: 0, in_review: 2, blocked: 2, done: 4 }[state] ?? 1;
  const stuck = state === 'blocked' ? 'Blocked' : ['interrupted', 'unknown_start'].includes(state) ? '中断了' : '';
  return { at, stuck, shelved: false };
}

function pipelineSteps(target, steps, at, stuck) {
  target.replaceChildren(...steps.map((step, index) => {
    const item = node('li', undefined, index < at ? 'done' : index === at ? (stuck ? 'current stuck' : 'current') : '');
    item.append(node('i'), node('span', step));
    if (index === at && stuck) item.append(node('small', stuck));
    return item;
  }));
  return target;
}

// The overview carries only the newest deliveries across all projects, so a project page also reads its own.
// Anything in the overview is newer than anything it left out, so its rows (the freshest) come first.
const projectDeliveries = new Map();
const projectDeliveriesMs = 30_000;
function loadProjectDeliveries(projectId) {
  const cached = projectDeliveries.get(projectId);
  if (cached && (cached.loading || Date.now() - cached.at < projectDeliveriesMs)) return;
  const entry = { at: Date.now(), list: cached?.list ?? [], work: cached?.work, loading: true };
  projectDeliveries.set(projectId, entry);
  const session = generation;
  // The overview still shows what it has when either read fails; the next visit retries.
  Promise.allSettled([
    request('/v1/engineering?projectId=' + encodeURIComponent(projectId)).then(result => { entry.list = result.deliveries ?? []; }),
    request('/v1/projects/' + encodeURIComponent(projectId) + '/sessions').then(result => { entry.work = result; }),
  ])
    .finally(() => { entry.loading = false; entry.at = Date.now(); if (session === generation && selectRoute().projectId === projectId) render(); });
}
function projectFacts(projectId) {
  const project = projects().find(item => item.id === projectId);
  const found = (snapshot.discovery?.projects ?? []).find(item => item.registeredProjectId === projectId);
  const recent = (snapshot.engineering?.deliveries ?? []).filter(item => item.projectId === projectId);
  const seen = new Set(recent.map(item => item.reportId));
  const deliveries = [...recent, ...(projectDeliveries.get(projectId)?.list ?? []).filter(item => !seen.has(item.reportId))];
  const jobs = (snapshot.team?.jobs ?? []).filter(item => item.projectId === projectId);
  const brief = (snapshot.briefs?.briefs ?? []).find(item => item.projectId === projectId);
  const delivery = deliveries[0], job = delivery ? jobs.find(item => item.id === delivery.reportId) : jobs[0];
  return { project, found, deliveries, delivery, job, brief, title: project?.title ?? projectId };
}

// The agent's own account is the result; the changed files come from the recorded workspace state.
function deliveryReport(item) {
  if (!['in_review', 'blocked', 'done'].includes(item.state) || (!item.detail && !item.changedFiles?.length)) return null;
  const detail = node('details');
  detail.append(node('summary', '交付说明'));
  if (item.detail) detail.append(node('pre', humanize(String(item.detail)), 'evidence-text'));
  if (item.changedFiles?.length) detail.append(node('p', '改动文件 · ' + item.changedFiles.join('、'), 'muted'));
  return detail;
}

// A ticket's PRs as "#64 已合并" links; the open ones say they wait for his merge.
const pullStates = { merged: '已合并', closed: '已关闭', open: '待合并' };
function pullLinks(pulls) {
  const span = node('span', undefined, 'ticket-pulls');
  for (const pull of pulls ?? []) {
    if (span.childNodes.length) span.append('、');
    const link = node('a', '#' + pull.number + ' ' + (pullStates[pull.state] ?? pull.state), 'pull ' + pull.state);
    link.href = pull.url; link.target = '_blank'; link.rel = 'noreferrer';
    span.append(link);
  }
  return span;
}

// Open tickets first, the busiest first; closed ones newest first.
const ticketOrder = ['in_progress', 'in_review', 'blocked', 'todo', 'backlog'];
const closedTicket = item => ['done', 'cancelled'].includes(item.status);
function ticketRow(item, { project } = {}) {
  const row = node('div', undefined, 'ticket-row');
  const head = node('p', undefined, 'ticket-head');
  head.append(item.ticketKey ? ticketLink(item.ticketKey) : node('span', '无单号', 'muted'), node('span', headline(item.goal, 60), 'ticket-title'));
  const chip = statusChip(item);
  if (chip) head.append(chip);
  row.append(head);
  const facts = node('p', undefined, 'muted ticket-facts');
  const add = value => { if (!value) return; if (facts.childNodes.length) facts.append(' · '); facts.append(value); };
  if (project) add(projectPageLink(project));
  if (item.leadEmployeeId) add(employeeLink(item.leadEmployeeId));
  const at = item.finishedAt ?? item.lastAttempt?.finishedAt ?? item.lastAttempt?.startedAt;
  if (at) add('第 ' + item.attempt + ' 轮 · ' + date(at));
  if (item.pullRequests?.length) add(pullLinks(item.pullRequests));
  if (item.pendingNotes) add('追加 ' + item.pendingNotes + ' 条');
  if (facts.childNodes.length) row.append(facts);
  return row;
}

function renderProjectTickets({ deliveries }) {
  const open = deliveries.filter(item => !closedTicket(item))
    .sort((a, b) => ticketOrder.indexOf(a.status) - ticketOrder.indexOf(b.status));
  const closed = deliveries.filter(closedTicket).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  byId('project-job').replaceChildren(...(open.length ? open.map(item => ticketRow(item))
    : [node('p', deliveries.length ? '没有在办的单。' : '还没有工单。跟秘书说要做什么就行。', 'muted')]));
  byId('project-earlier-panel').hidden = !closed.length;
  byId('project-earlier-summary').textContent = '已收尾（' + closed.length + '）';
  byId('project-earlier').replaceChildren(...closed.map(item => ticketRow(item)));
}

// Ticket pages read their ticket from the daemon; a refresh within a few seconds reuses it.
const ticketDetails = new Map();
const ticketDetailMs = 10_000;
function loadTicket(key) {
  const cached = ticketDetails.get(key);
  if (cached && (cached.loading || Date.now() - cached.at < ticketDetailMs)) return cached;
  const entry = { at: Date.now(), detail: cached?.detail, missing: false, loading: true };
  ticketDetails.set(key, entry);
  const session = generation;
  request('/v1/tickets/' + key)
    .then(detail => { entry.detail = detail; })
    .catch(() => { entry.missing = !entry.detail; })
    .finally(() => { entry.loading = false; entry.at = Date.now(); if (session === generation && selectRoute().ticketKey === key) render(); });
  return entry;
}

const ticketEventLabels = { request: '老板说', start: '开始', handback: '交回', reopen: '重开', pull_request: 'PR',
  closed: '收尾', status: '状态', note: '老板追加', keep_open: '先别收尾', backfill: '历史回填' };
const ticketStatusLabels = { backlog: 'Backlog', todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review',
  done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' };
const ticketActorLabels = { owner: '老板', secretary: '秘书', employee: '员工', system: '系统自动' };
const ticketTransition = (from, to) => (from ? ticketStatusLabels[from] ?? from : '起始') + ' → ' +
  (to ? ticketStatusLabels[to] ?? to : '未知');
const ticketSessionLabels = { prepared: '待启动', busy: '运行中', running: '运行中', available: '空闲',
  done: '已结束', unknown: '待核对', interrupted: '已中断', failed: '失败', closed: '已关闭', unavailable: '不可用' };
function sessionEntry(session) {
  const item = entry(
    (agents[session.backend] || session.backend) + ' · ' + (ticketSessionLabels[session.state] || session.state),
    [session.ticketKey && '工单 ' + session.ticketKey,
      '开始 ' + (session.startedAt == null ? '未记录' : date(session.startedAt))].filter(Boolean).join(' · '),
  );
  item.append(node('p', session.cwd ? 'cwd ' + session.cwd : 'cwd 未记录', 'muted'));
  if (session.nativeSessionId) item.append(node('p', '会话 ID ' + session.nativeSessionId, 'muted'));
  return item;
}
const ticketPrefix = (key, title) => '关于工单 ' + key + '「' + headline(title, 30) + '」：';

function renderTicket(key) {
  scopeComposer('ticket-talk', 'ticket-say', key ?? '');
  const { detail, missing } = loadTicket(key);
  // 内容创作部 and 实验室 tickets are their draft's and idea's own pages.
  if (detail?.recordKind === 'draft') { location.replace('#/article/' + encodeURIComponent(detail.recordId)); return; }
  if (detail?.recordKind === 'exploration' && detail.ideaId) { location.replace('#/lab/' + encodeURIComponent(detail.ideaId)); return; }
  const meta = byId('ticket-meta');
  meta.replaceChildren();
  byId('ticket-title').textContent = detail ? key + ' · ' + headline(detail.title, 60) : key;
  const project = detail && projects().find(item => item.id === detail.projectId);
  const back = byId('ticket-back');
  back.href = project ? '#/project/' + encodeURIComponent(project.id) : '#/dev';
  back.textContent = '← ' + (project?.title ?? '研发部');
  if (!detail) {
    for (const id of ['ticket-job', 'ticket-timeline', 'ticket-sessions', 'ticket-thread']) byId(id).replaceChildren();
    byId('ticket-talk').hidden = true;
    if (missing) meta.append('找不到这张工单。');
    return;
  }
  byId('ticket-talk').hidden = false;
  const fact = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), value); meta.append(item); };
  fact('状态', statusChip(detail));
  fact('负责', detail.leadEmployeeId ? employeeLink(detail.leadEmployeeId) : '');
  fact('项目', project ? projectPageLink(project) : detail.projectId);
  if (detail.keepOpen) fact('', '先不收尾');

  // Where the work is, and the PRs it delivered.
  const job = (snapshot.team?.jobs ?? []).find(item => item.id === detail.reportId);
  const progress = jobProgress(detail.state);
  const items = [];
  if (progress.shelved) items.push(node('p', jobStates[detail.state] || detail.state, 'muted'));
  else items.push(pipelineSteps(node('ol', undefined, 'article-pipeline'), jobSteps, progress.at, progress.stuck));
  const failure = job?.detail || detail.waitReason || detail.detail || '';
  if (failure && progress.stuck) items.push(node('p', '卡在：' + stuckReason(failure), 'project-stuck'));
  const facts = node('p', undefined, 'article-meta');
  const line = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), value); facts.append(item); };
  line('分支', detail.branch ?? '');
  line('工作区', detail.worktree ? detail.worktree + (detail.worktreeRemovedAt ? '（已清理）' : detail.worktreeKept ? '（保留：' + detail.worktreeKept + '）' : '') : '');
  line('PR', detail.pullRequests?.length ? pullLinks(detail.pullRequests) : '');
  const tool = detail.lastAttempt?.agent;
  line('工具', tool ? agents[tool] || tool : '');
  if (detail.receiptCheck) {
    const check=detail.receiptCheck;
    line('原回执', check.nextCheckAt ? '下次自动核对：'+date(check.nextCheckAt) : '自动核对已停止，结果仍待确认');
    const recheck=button('核对原回执',async()=>{
      recheck.disabled=true;
      try {
        await post('/v1/engineering/recheck-receipt',{reportId:detail.reportId,attempt:detail.attempt});
        ticketDetails.delete(key);
        render();
      } catch (error) { notice(String(error.message||error),true); }
      finally { recheck.disabled=false; }
    });
    facts.append(recheck);
  }
  if (detail.pendingNoteTexts?.length) line('等这一轮交回', detail.pendingNoteTexts.join('；'));
  if (facts.childNodes.length) items.push(facts);
  const report = deliveryReport(detail);
  if (report) items.push(report);
  if (job) { const actions = node('div', undefined, 'job-actions'); actions.append(...jobActions(job)); if (actions.childNodes.length) items.push(actions); }
  const box = byId('ticket-job');
  const opened = box.dataset.ticket === key ? new Set([...box.querySelectorAll('details[open] > summary')].map(summary => summary.textContent)) : new Set();
  box.dataset.ticket = key;
  box.replaceChildren(...items);
  for (const summary of box.querySelectorAll('details > summary')) if (opened.has(summary.textContent)) summary.parentElement.open = true;

  // What was asked, each round and how it ended, newest at the bottom.
  const timeline = byId('ticket-timeline');
  const fresh = timeline.dataset.ticket !== key || timeline.childElementCount !== detail.events.length;
  timeline.dataset.ticket = key;
  timeline.replaceChildren(...detail.events.map(event => {
    const item = node('li', undefined, 'ticket-event ' + event.kind + (event.to ? ' to-' + event.to : ''));
    const head = node('p', undefined, 'ticket-event-head');
    const label = event.kind === 'start' || event.kind === 'handback'
      ? ticketEventLabels[event.kind] + ' · 第 ' + event.attempt + ' 轮' + (event.agent ? ' · ' + (agents[event.agent] || event.agent) : '')
      : event.kind === 'status' ? '状态 · ' + ticketTransition(event.from, event.to) : ticketEventLabels[event.kind] ?? event.kind;
    head.append(node('strong', label), node('span', date(event.at), 'muted'));
    if ((event.kind === 'start' || event.kind === 'handback') && event.from) head.append(node('span', ticketTransition(event.from, event.to), 'ticket-transition'));
    if (event.actor) head.append(node('span', ticketActorLabels[event.actor] ?? event.actor, 'muted'));
    if (event.kind === 'start' && event.finishedAt) head.append(node('span', '用时 ' + duration(event.finishedAt - event.at), 'muted'));
    item.append(head);
    if (event.kind === 'handback') {
      const text = humanize(String(event.text));
      // The agent's own first sentence, not the line that introduces its account.
      const marker = text.indexOf('下面是 agent 的说明。');
      const own = marker >= 0 ? text.slice(marker + '下面是 agent 的说明。'.length) : text;
      const first = own.split('\n').find(row => row.trim()) ?? text.split('\n').find(row => row.trim()) ?? '';
      item.append(node('p', headline(first, 120)));
      if (event.to === 'blocked' && event.reason) item.append(node('p', '为什么：' + humanize(event.reason), 'project-stuck'));
      if (text.trim() !== first.trim()) { const more = node('details'); more.append(node('summary', '完整说明'), node('pre', text, 'evidence-text')); item.append(more); }
    } else if (event.kind === 'status') {
      if (event.historyMissing) item.append(node('p', '历史缺失：这张单早期的状态没有留下完整记录。', 'muted'));
      // The first line says what happened; anything after it is his own words (a revision note) and is shown in full.
      const [summary, ...words] = String(event.text || '').split('\n');
      if (summary.trim()) item.append(node('p', (event.to === 'blocked' ? '为什么：' : '') + humanize(summary),
        event.to === 'blocked' ? 'project-stuck' : undefined));
      if (words.join('\n').trim()) item.append(node('blockquote', words.join('\n').trim()));
    } else if (event.kind === 'backfill') {
      item.append(node('p', event.historyMissing ? headline(humanize(event.text), 400) : '按现有记录回填。', 'muted'));
    } else if (event.kind === 'note' || event.kind === 'keep_open') {
      item.append(event.kind === 'note' ? node('blockquote', event.text) : node('p', event.text || ''));
    } else if (event.text) item.append(event.kind === 'request' ? node('blockquote', event.text) : node('p', event.text));
    return item;
  }));
  if (fresh) requestAnimationFrame(() => timeline.lastElementChild?.scrollIntoView({ block: 'nearest' }));

  const sessions = byId('ticket-sessions');
  const records = detail.sessions ?? [];
  sessions.replaceChildren(...(records.length ? records.map(sessionEntry) : [node('p', '还没有会话', 'muted')]));

  const prefix = ticketPrefix(key, detail.title);
  const said = (snapshot.secretaryChat?.messages ?? []).filter(message => message.text.startsWith('关于工单 ' + key)).slice(-3);
  byId('ticket-thread').replaceChildren(...said.map(message => {
    const turn = node('div', undefined, 'article-turn');
    turn.append(node('p', message.text.startsWith(prefix) ? message.text.slice(prefix.length) : message.text, 'mine'));
    if (message.state === 'thinking') turn.append(node('p', '秘书在处理…', 'muted'));
    else if (message.reply) turn.append(markdown(message.reply, 'theirs'));
    return turn;
  }));
  pollSecretary();
}

// Show the same two queues as the sidebar badge first, without reclassifying department records.
const boardColumns = [['in_review', '待确认'], ['blocked', '受阻'], ['in_progress', '进行中'],
  ['todo', '待办'], ['backlog', '暂存'], ['done', '已收尾']];
const boardRefreshMs = 10_000;
function invalidateBoard() {
  // A read started before this mutation cannot overwrite its result or postpone the next read.
  boardState = { ...newBoard(), project: boardState.project, department: boardState.department, status: boardState.status };
}
async function loadBoard(force = false) {
  const state = boardState;
  if (state.loading || (!force && Date.now() - state.at < boardRefreshMs)) return;
  state.loading = true;
  try {
    const { cards } = await request('/v1/tickets');
    if (!Array.isArray(cards)) throw new Error('Missing ticket list');
    state.cards = cards;
    state.updated = Date.now();
    state.error = false;
  } catch {
    state.error = true;
  } finally {
    state.loading = false;
    state.at = Date.now();
    if (state === boardState) {
      boardBadge();
      if (selectRoute().page === 'board') renderBoard();
    }
  }
}
function boardBadge() {
  const { cards, error } = boardState;
  count('board', error ? null : cards?.filter(card => statusTier(card) === 'needs').length || null);
}
function boardHref(card) {
  if (card.recordKind === 'draft') return '#/article/' + encodeURIComponent(card.recordId);
  if (card.recordKind === 'exploration') return card.ideaId ? '#/lab/' + encodeURIComponent(card.ideaId) : '#/lab';
  return '#/tickets/' + card.key;
}
function boardCard(card, projectTitle = projectName(card.projectId), allowConfirmation = false) {
  const item = node('a', undefined, 'board-card ' + statusTier(card));
  item.href = boardHref(card);
  const head = node('p', undefined, 'board-card-head');
  head.append(node('span', card.key, 'ticket-key'), node('span', departments[card.department] ?? card.department, 'board-department ' + card.department));
  if (closedTicket(card)) head.append(node('span', card.status === 'cancelled' ? '已取消' : '已完成', 'board-closed-state'));
  item.append(head, node('p', card.title, 'board-card-title'));
  if (card.statusNote) item.append(node('p', card.statusNote, 'board-card-note'));
  const facts = node('p', undefined, 'board-card-facts');
  const add = text => { if (!text) return; if (facts.childNodes.length) facts.append(' · '); facts.append(text); };
  add(projectTitle);
  const person = card.leadEmployeeId && snapshot.team?.employees?.find(person => person.id === card.leadEmployeeId);
  add(person ? person.name : '');
  add(new Date(card.updatedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }));
  item.append(facts);
  if (card.pullRequests?.length) item.append(node('p', card.pullRequests.map(pull => '#' + pull.number + ' ' + (pullStates[pull.state] ?? pull.state)).join('、'), 'board-card-pulls'));
  if (!allowConfirmation || !card.canConfirmPublication || card.recordKind !== 'draft' || card.status !== 'in_review') return item;
  const group = node('div', undefined, 'board-card-with-action');
  const confirm = button('确认已发表', () => confirmArticlePublication(card.recordId, card.title, card), 'secondary small');
  confirm.setAttribute('aria-label', '确认 ' + card.key + ' 已发表');
  group.append(item, confirm);
  return group;
}
const boardQuery = byId('board-query'), boardProject = byId('board-project');
const boardPriorities = byId('board-priorities').querySelectorAll('button');
for (const chip of boardPriorities) chip.onclick = () => { boardState.status = chip.dataset.filter; renderBoard(); };
for (const id of ['', 'engineering', 'operations', 'lab']) {
  const chip = button(departments[id] || '全部', () => { boardState.department = id; renderBoard(); }, 'secondary small chip');
  chip.dataset.filter = id;
  byId('board-departments').append(chip);
}
boardQuery.oninput = () => renderBoard();
boardProject.onchange = () => { boardState.project = boardProject.value; renderBoard(); };
byId('board-refresh').onclick = () => { boardState.at = 0; renderBoard(); };
byId('board-clear').onclick = () => {
  boardQuery.value = boardState.project = boardState.department = boardState.status = '';
  renderBoard();
  boardQuery.focus();
};

function renderBoard() {
  void loadBoard();
  const { cards, project, department, status, updated, loading, error } = boardState;
  const choices = new Map(projects().map(item => [item.id, item.title]));
  for (const card of cards ?? []) if (!choices.has(card.projectId)) choices.set(card.projectId, card.projectId);
  if (project && !choices.has(project)) choices.set(project, project);
  const optionsKey = JSON.stringify([...choices]);
  if (boardProject.optionsKey !== optionsKey) {
    boardProject.optionsKey = optionsKey;
    boardProject.replaceChildren(new Option('全部项目', ''), ...[...choices].map(([id, title]) => new Option(title, id)));
  }
  boardProject.value = project;
  for (const chip of byId('board-departments').children) chip.setAttribute('aria-pressed', String(chip.dataset.filter === department));
  const q = boardQuery.value.trim().toLowerCase();
  const matching = (cards ?? []).filter(card => (!project || card.projectId === project)
    && (!department || card.department === department)
    && (!q || card.key.toLowerCase().includes(q) || card.title.toLowerCase().includes(q)));
  for (const chip of boardPriorities) {
    const filter = chip.dataset.filter;
    chip.setAttribute('aria-pressed', String(status === filter));
    if (filter) setStatusText(chip.querySelector('span'), cards ? String(matching.filter(card => card.status === filter).length) : '—');
  }
  const board = byId('ticket-board');
  const time = updated ? new Date(updated).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  byId('board-refresh').disabled = loading;
  setStatusText(byId('board-updated'), loading ? '刷新中…' : error ? '' : time + ' 更新');
  const warning = byId('board-warning');
  warning.hidden = !error;
  setStatusText(warning, !error ? '' : cards ? '刷新失败。显示的是 ' + date(updated) + ' 的记录，请刷新后再确认。'
    : '未能读取工单，请刷新重试。');
  const shown = status ? matching.filter(card => card.status === status) : matching;
  const filtered = Boolean(project || department || status || q);
  byId('board-empty').hidden = !cards || shown.length > 0;
  byId('board-clear').hidden = !filtered;
  setStatusText(byId('board-empty-text'), filtered ? '看板里没有匹配的工单。' : '暂无工单。');
  board.classList.toggle('focused', Boolean(status));
  // Polling should not replace the focused link or erase the owner's search.
  const contentKey = JSON.stringify([Boolean(cards), error, status, shown.map(card => [card, choices.get(card.projectId), teamMember(card.leadEmployeeId)?.name])]);
  if (board.contentKey === contentKey) return;
  board.contentKey = contentKey;
  if (!cards) { board.replaceChildren(); return; }
  const columns = boardColumns.filter(([id]) => !status || id === status);
  board.replaceChildren(...columns.map(([id, label]) => {
    const column = node('section', undefined, 'board-column ' + id);
    const donePreview = id === 'done';
    const inColumn = shown.filter(card => donePreview ? closedTicket(card) : card.status === id);
    const head = node('h2', label);
    head.append(node('span', (donePreview ? '全局近期预览 · ' : '') + inColumn.length, 'board-column-count'));
    column.append(head, ...inColumn.map(card => boardCard(card, choices.get(card.projectId), !error)));
    if (!inColumn.length) {
      if (donePreview) column.append(node('p', '全局近期预览中没有匹配项，可在「查看历史」查询全部记录。', 'board-empty'));
      else column.hidden = true;
    }
    return column;
  }));
}

function newTicketHistory(projectId = '', department = '') {
  return { generation, filters: { projectId, department, status: '', q: '' }, projects: [], cards: null,
    page: 0, cursors: [null], loading: false, error: false };
}

byId('board-history-link').onclick = event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  ticketHistoryState = newTicketHistory(boardState.project, boardState.department);
  ticketHistoryState.filters.q = boardQuery.value.trim();
};

async function loadTicketHistory(state, page) {
  if (state.loading) return;
  state.loading = true;
  state.error = false;
  renderTicketHistory();
  try {
    const query = new URLSearchParams(Object.entries(state.filters).filter(([, value]) => value));
    if (state.cursors[page]) query.set('after', state.cursors[page]);
    const result = await request('/v1/tickets/history?' + query);
    if (state !== ticketHistoryState || state.generation !== generation) return;
    state.page = page;
    state.cards = result.cards;
    state.projects = result.projects;
    state.cursors.length = page + 1;
    if (result.nextCursor) state.cursors.push(result.nextCursor);
  } catch {
    state.error = true;
  } finally {
    state.loading = false;
    if (state === ticketHistoryState && state.generation === generation && selectRoute().page === 'history') renderTicketHistory();
  }
}

function renderTicketHistory() {
  if (!ticketHistoryState || ticketHistoryState.generation !== generation) ticketHistoryState = newTicketHistory();
  const state = ticketHistoryState;
  const form = byId('ticket-history-filters');
  const project = byId('history-project');
  if (form.historyState !== state) {
    form.historyState = state;
    byId('history-department').value = state.filters.department;
    byId('history-status').value = state.filters.status;
    byId('history-query').value = state.filters.q;
  }
  const selected = form.projectState === state ? project.value : state.filters.projectId;
  const choices = new Map([...projects(), ...state.projects].map(item => [item.id, item.title]));
  if (selected && !choices.has(selected)) choices.set(selected, selected);
  const optionKey = JSON.stringify([...choices]);
  // Background refreshes must not rebuild an open selector or erase an unapplied filter.
  if (form.projectState !== state || form.historyProjects !== optionKey) {
    form.projectState = state;
    form.historyProjects = optionKey;
    project.replaceChildren(new Option('全部项目', ''), ...[...choices].map(([id, title]) => new Option(title, id)));
    project.value = selected;
  }
  const summary = byId('history-summary');
  summary.textContent = state.loading ? '正在读取历史…' : state.error ? '读取历史失败，请重试筛选或翻页。'
    : state.cards?.length ? '第 ' + (state.page + 1) + ' 页 · ' + state.cards.length + ' 条' : '没有符合条件的工单。';
  const historyCards = byId('history-cards');
  const cards = state.cards ?? [];
  const projectTitle = card => choices.get(card.projectId) ?? card.projectId;
  const employeeNames = new Map((snapshot.team?.employees ?? []).map(person => [person.id, person.name]));
  // A timer/focus refresh can redraw the shell without changing this page. Keep the focused link in
  // the DOM unless the cards, their order, or displayed project/employee names actually changed.
  const contentKey = JSON.stringify(cards.map(card => [card, projectTitle(card), employeeNames.get(card.leadEmployeeId)]));
  if (historyCards.contentKey !== contentKey) {
    historyCards.replaceChildren(...cards.map(card => boardCard(card, projectTitle(card))));
    historyCards.contentKey = contentKey;
  }
  byId('history-prev').disabled = state.loading || state.page === 0;
  byId('history-next').disabled = state.loading || !state.cursors[state.page + 1];
  if (!state.loading && state.cards === null && !state.error) void loadTicketHistory(state, 0);
}

byId('ticket-history-filters').onsubmit = event => {
  event.preventDefault();
  const filters = { projectId: byId('history-project').value, department: byId('history-department').value,
    status: byId('history-status').value, q: byId('history-query').value.trim() };
  ticketHistoryState = { ...newTicketHistory(), filters, projects: ticketHistoryState?.projects ?? [] };
  void loadTicketHistory(ticketHistoryState, 0);
};
byId('history-prev').onclick = () => void loadTicketHistory(ticketHistoryState, ticketHistoryState.page - 1);
byId('history-next').onclick = () => void loadTicketHistory(ticketHistoryState, ticketHistoryState.page + 1);

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? minutes + ' 分钟' : Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分' : '');
}

// The id keeps two projects with the same title apart, for the thread and for the secretary.
const projectPrefix = (title, projectId) => '关于项目「' + title + '」（' + projectId + '）：';
// An unsent instruction belongs to the page it was typed on: moving to another project or idea clears it,
// so it can never be sent under the wrong name.
function scopeComposer(formId, sayId, target) {
  const form = byId(formId);
  if (form.dataset.target === target) return;
  form.dataset.target = target;
  byId(sayId).value = '';
  delete form.dataset.messagePayload;
}

const phaseNames = {
  independentReview:'独立评审中', discussion:'核对分歧中', awaitingOwner:'待你决定',
  revising:'等待修订', verification:'独立复核中', ready:'复核通过',
};
const historyNames = {
  freeze:'冻结方案', repair:'修复阻塞', review:'独立意见', rebut:'补充证据', closeDiscussion:'核对分歧',
  decide:'决定', revise:'提交修订', verify:'复核通过', reject:'退回修订', withdraw:'撤回授权', authorizeImplementation:'实施授权',
};

function timelineCard(item, simulation) {
  const card = node('article', undefined, 'card proposal-track');
  const tag = node('span', item.rejection && item.phase === 'revising' ? '复核退回' : phaseNames[item.phase], 'proposal-phase');
  tag.dataset.phase = item.phase;
  const heading = node('div', undefined, 'proposal-heading');
  heading.append(node('small', '方案协商  /  第 ' + item.version + ' 版  ·  ' + item.lead + ' 负责'), tag);
  card.append(heading, node('h3', item.question));
  if (item.choice) card.append(node('p', '你的选择 · ' + item.choice, 'proposal-selection'));
  const next = {
    independentReview:'两位评审分别检查同一版方案。收齐后再公开意见。',
    discussion:'评审正在核对证据，暂时无需你处理。',
    awaitingOwner:'团队已核对事实，剩下一项取舍需要你决定。',
    revising:item.lead + (item.rejection ? '需要修复以下问题。原选择仍有效。' : '将根据你的选择修订方案。'),
    verification:'已通过 ' + item.verificationCount + ' / 2 项独立复核。',
    ready:item.authorized ? '已单独记录实施授权。' : '两人均已复核。实施仍需单独授权，尚未派工。',
  };
  card.append(node('p', next[item.phase], 'proposal-next'));
  if (item.rejection && item.phase === 'revising') card.append(node('p', item.rejection, 'proposal-rejection'));
  if (item.phase === 'awaitingOwner') {
    card.append(button('比较两个方案', () => {
      const target = snapshot.inbox?.decisionPreview?.find(row => row.key === item.key && row.revision === item.revision);
      if (!target) { void refresh(); return; }
      byId('decision-list').replaceChildren(decisionCard(target));
      byId('decision-title').textContent = '待你决定';
      byId('decision-result').textContent = '';
      decisionCenter.showModal();
    }, ''));
  }
  if (simulation && item.phase === 'revising') {
    const step = button(item.rejection ? '模拟修正并重新复核' : '模拟修订与复核', async () => {
      const session = generation;
      step.disabled = true;
      try {
        await post('/v1/secretary/decision-preview/simulate',{key:item.key,sequence:item.sequence});
      } catch (error) {
        if (session === generation) notice(error.code === 'decision_changed' ? '进度已变化，正在重新读取。' : '未能确认复核结果，请刷新。',true);
      } finally {
        await refreshTask;
        if (session === generation) await refresh();
        step.disabled = false;
      }
    }, '');
    card.append(step);
  }
  const history = node('details', undefined, 'proposal-history');
  history.dataset.key = item.key;
  history.append(node('summary', '协商记录 · ' + item.history.length + ' 条'));
  const list = node('ol');
  let version;
  for (const event of [...item.history].reverse()) {
    const row = node('li');
    if (version !== event.version) {
      version = event.version;
      row.append(node('small', '第 ' + version + ' 版', 'proposal-version'));
    }
    const title = node('strong', event.actor + ' · ' + historyNames[event.kind]);
    row.dataset.kind = event.kind;
    row.append(title,node('p', event.detail));
    list.append(row);
  }
  history.append(list);
  card.append(history);
  return card;
}

let timelineRequest;
function renderTimelines(projectId) {
  const panel = byId('project-deliberations');
  const inbox = snapshot.inbox;
  const live = Boolean(projectId && inbox?.designs);
  byId('design-project-new').hidden = !live || projects().find(p=>p.id===projectId)?.state!=='active';
  const enabled = Boolean(projectId && (inbox?.decisionPreview || live));
  byId('project').classList.toggle('preview-project',enabled && !live);
  if (!enabled || timelineRequest?.projectId !== projectId) {
    panel.hidden = true;
    panel.replaceChildren();
    timelineRequest = undefined;
  }
  if (!enabled || timelineRequest?.inbox === inbox) return;
  const pending = timelineRequest = {projectId,inbox};
  const active = () => timelineRequest === pending && selectRoute().projectId === projectId && snapshot.inbox === inbox;
  request((live ? '/v1/designs?project=' : '/v1/secretary/decision-preview?project=') + encodeURIComponent(projectId)).then(result => {
    if (!active()) return;
    const expanded = new Map([...panel.querySelectorAll('details')].map(detail => [detail.dataset.key,detail.open]));
    const priority = row => row.decision ? 0 : ['cancelled','sent'].includes(row.stage) ? 2 : 1;
    const items = live ? result.rooms.sort((a,b)=>priority(a)-priority(b) || b.updated-a.updated).map(workCard) : result.timelines.map(item => timelineCard(item,result.simulation));
    panel.replaceChildren(...items);
    for (const detail of panel.querySelectorAll('details')) if (expanded.has(detail.dataset.key)) detail.open = expanded.get(detail.dataset.key);
    panel.hidden = !items.length;
  }).catch(error => {
    if (!active()) return;
    panel.hidden = error.code === 'not_found';
    panel.replaceChildren(node('p','暂时读不到协商记录。'),button('重新读取', () => {
      timelineRequest = undefined;
      renderTimelines(projectId);
    }));
  });
}

function renderProject(projectId) {
  scopeComposer('project-talk', 'project-say', projectId ?? '');
  if (projectId) loadProjectDeliveries(projectId);
  const facts = projectFacts(projectId), { project, found, deliveries, delivery, job, brief, title } = facts;
  renderTimelines(project?.id);
  const back = byId('project').querySelector('.article-back');
  back.textContent = snapshot.inbox?.decisionPreview ? '← 秘书 · 隔离演示' : '← 研发部';
  back.href = snapshot.inbox?.decisionPreview ? '#/secretary' : '#/dev';
  byId('project-title').textContent = title;
  const meta = byId('project-meta');
  meta.replaceChildren();
  const fact = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), value); meta.append(item); };
  if (!project) {
    fact('', '找不到这个项目。');
    for (const id of ['project-job', 'project-earlier', 'project-brief', 'project-sessions', 'project-thread']) byId(id).replaceChildren();
    byId('project-earlier-panel').hidden = byId('project-brief-panel').hidden = byId('project-talk').hidden = true;
    return;
  }
  byId('project-talk').hidden = false;
  const sessionAt = lastSessionAt(found), tier = projectTier(project, delivery, sessionAt, Date.now());
  fact('状态', project.departmentStatus?.stoppedAt != null ? '已停止' : tier ? tierLabels[tier] : '安静');
  fact('目录', found?.workspace ?? project.workspace ?? '');
  fact('上次会话', sessionAt != null ? date(sessionAt) : '');
  renderProjectTickets(facts);

  byId('project-brief-panel').hidden = !brief;
  if (brief) {
    const items = [node('p', briefText(brief))];
    const due = brief.snapshot.pendingCommitments ?? [];
    if (due.length) { const list = node('ul'); list.append(...due.map(item => node('li', item.commitmentId + ' · ' + date(item.dueAt) + ' 前'))); items.push(list); }
    byId('project-brief').replaceChildren(...items);
  }

  const sessions = byId('project-sessions');
  const wasOpen = sessions.dataset.project === projectId && Boolean(sessions.querySelector('.project-other-sessions[open]'));
  const ticketsOpen = sessions.dataset.project === projectId && Boolean(sessions.querySelector('.project-ticket-sessions[open]'));
  const worktreesOpen = sessions.dataset.project === projectId && Boolean(sessions.querySelector('.project-worktrees[open]'));
  sessions.dataset.project = projectId;
  const next = continuationButton(found);
  const items = [node('p', found ? continuationText(found.continuation) : '还没有会话', 'muted')];
  if (next) items.push(next);
  // The session to continue is above; the others fold away, newest first.
  const current = found?.continuation?.mode === 'resume' ? found.continuation.sessionId : null;
  const others = (found?.sessions ?? []).filter(session => session.sessionId !== current);
  if (others.length) {
    const more = node('details', undefined, 'project-other-sessions');
    more.open = wasOpen;
    more.append(node('summary', '其他会话（' + others.length + '）'));
    for (const session of others.slice(0, 20)) {
      const row = node('div', undefined, 'session-row');
      row.append(node('span', (session.title || '未命名') + ' · ' + agents[session.tool] + ' · ' + date(session.lastActiveAt)));
      const open = continuationButton(found, session);
      if (open) { open.classList.add('small'); open.textContent = '续接'; row.append(open); }
      more.append(row);
    }
    items.push(more);
  }
  // Sessions the tickets ran, each in its ticket's worktree, and the worktrees still on disk.
  const work = projectDeliveries.get(projectId)?.work;
  if (work?.sessions?.length) {
    const more = node('details', undefined, 'project-ticket-sessions');
    more.open = ticketsOpen;
    more.append(node('summary', '工单会话（' + work.sessions.length + '）'));
    for (const session of work.sessions.slice(0, 50)) more.append(sessionEntry(session));
    items.push(more);
  }
  if (work?.worktrees?.length) {
    const more = node('details', undefined, 'project-worktrees');
    more.open = worktreesOpen;
    more.append(node('summary', '工单 worktree（' + work.worktrees.length + '）'));
    for (const tree of work.worktrees) {
      const state = tree.status === 'in_use' ? '在用' : '保留' + (tree.reason ? ' · ' + tree.reason : '');
      const item = entry((tree.ticketKey ?? '旧单') + ' · ' + state, '');
      item.append(node('p', tree.path, 'muted'));
      more.append(item);
    }
    items.push(more);
  }
  sessions.replaceChildren(...items);

  const prefix = projectPrefix(title, projectId);
  // Messages sent before the id was added name the title only; they still belong here when no other project has it.
  const legacy = '关于项目「' + title + '」：';
  const unique = projects().filter(item => item.title === title).length === 1;
  const said = (snapshot.secretaryChat?.messages ?? []).filter(message => message.text.startsWith(prefix) || unique && message.text.startsWith(legacy)).slice(-3);
  byId('project-thread').replaceChildren(...said.map(message => {
    const turn = node('div', undefined, 'article-turn');
    turn.append(node('p', message.text.slice(message.text.startsWith(prefix) ? prefix.length : legacy.length), 'mine'));
    if (message.state === 'thinking') turn.append(node('p', '秘书在处理…', 'muted'));
    else if (message.reply) turn.append(markdown(message.reply, 'theirs'));
    return turn;
  }));
  const state = job?.state ?? delivery?.state;
  const chips = state === 'done' ? ['接着改：']
    : jobProgress(state).stuck ? ['查清卡住的原因，修好后继续'] : ['running', 'queued', 'awaiting_resource'].includes(state) ? ['现在做到哪了？'] : ['接着推进：'];
  chips.push('先停一停');
  byId('project-chips').replaceChildren(...chips.map(words => button(words, () => {
    const say = byId('project-say');
    say.value = say.value.trim() ? say.value.trim() + '；' + words : words;
    say.focus();
  }, 'secondary small')));
  pollSecretary();
}

function channelOperatorLine(item) {
  const line = node('p', '渠道运营 · ', 'muted');
  if (item?.operatorEmployeeId) {
    const link = node('a', item.operatorName || '姓名未记录');
    link.href = '#/employees/' + item.operatorEmployeeId;
    line.append(link);
  } else line.append(document.createTextNode('未记录'));
  const tools = { ...agents, 'wechat-publish': '公众号草稿上传', 'wechat-reader': '公众号统计读取', 'article-followup': '分时复盘规则' };
  line.append(document.createTextNode(' · 实际工具 ' + (tools[item?.operatorRuntime] || item?.operatorRuntime || '未记录')));
  return line;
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
  fill('article-windows', windows.map(item => {
    const row = entry(item.articleId + ' · ' + (item.windowLabel || item.hours + ' 小时'),
      (item.state === 'pending' ? '到期 ' + date(item.dueAt) : '阅读 ' + (item.reads ?? '未知') + ' · 同类基线 ' + (item.baseline ?? '样本不足'))
        + (item.suggestion ? ' · ' + item.suggestion : ''));
    row.append(channelOperatorLine(item));
    return row;
  }), '暂无已关联文章的分时读数。');
  const delivered = [...(snapshot.secretary?.entries ?? []).flatMap(item => item.reports ?? []), ...(snapshot.secretary?.olderPending ?? [])];
  const topics = channel === 'wechat' ? latestBy(delivered.filter(report => report.department === 'operations'
    && report.factKey.startsWith('wechat-topics-')), report => report.reportId).sort((a, b) => b.createdAt - a.createdAt) : [];
  fill('topic-pool', topics.slice(0, 3).map(report => {
    return topicReportCard(report);
  }), '暂无选题。');
  const operations = channel === 'wechat' ? snapshot.operations : null;
  const jobStates = { pending: '等待处理', running: '进行中', waiting: '等待额度恢复', blocked: '需要处理', complete: '已完成审稿' };
  const cancelled = new Set([
    ...(operations?.drafts ?? []).filter(draft => cancelledDraft(draft)).map(draft => draft.directiveId),
    ...(operations?.jobs ?? []).filter(job => cancelledDraft(undefined, job)).map(job => job.draftId),
  ]);
  const workRows = (operations?.jobs ?? []).filter(item => item.state !== 'complete' && !cancelled.has(item.draftId)).map(item => {
    const exitPending = draftExitPending(item);
    const finalizing = item.reason === 'review_finalization';
    const nativeWait=item.state==='running' && (item.nativePhase==='launch_committed' ? '已登记启动，等执行器确认'
      : item.nativePhase==='unknown' ? '执行情况不明，待核对原尝试' : null);
    const reason = exitPending ? '正在核对当前执行是否已停止' : finalizing ? '审稿结论已保留'
      : item.reason === 'project_suspended' ? '等待项目恢复推进' : item.reason;
    // The title opens the article page, which holds the text, the review and the records; the row says only where it is.
    const row = node('div', undefined, 'entry ops-work-row' + (item.state === 'blocked' && !exitPending ? ' stuck' : ''));
    const title = node('a', item.title || projectName(item.projectId), 'ops-work-title');
    title.href = '#/article/' + encodeURIComponent(item.draftId);
    row.append(title, node('p', (item.stage === 'review' ? '审稿' : '写稿') + ' · '
      + (exitPending ? '取消中' : finalizing ? '等待完成审稿后续处理' : nativeWait || jobStates[item.state] || item.state) + (item.revision ? ' · 修订 ' + item.revision : '')
      + (item.retryAt ? ' · 下次 ' + date(item.retryAt) : ''), 'muted'));
    if (reason) row.append(node('p', humanize(reason), 'ops-work-reason'));
    const assigned = item.stage === 'review' ? item.reviewerEmployeeId : item.leadEmployeeId;
    if (assigned) { const member = node('p',item.stage === 'review' ? '审稿 · ' : '执笔 · ','muted'); member.append(employeeLink(assigned)); row.append(member); }
    if (item.state === 'blocked' && !exitPending && item.reason === 'writer_ended_without_verified_package') {
      const open = node('a', '打开稿单重试');
      open.href = title.href;
      row.append(open);
    }
    else if (item.state === 'blocked' && !exitPending) row.append(button('检查后重试', () => approve('已检查「' + (item.title || item.draftId)
      + '」的现有产物和上次执行结果？确认后从保留的作业阶段重试。', () => post('/v1/operations/retry-draft', { draftId: item.draftId, checked: true }))));
    return row;
  });
  const handoffReasons = {
    editorial_project_unavailable: '目标运营项目不可用', editor_unavailable: '没有可接单的编辑',
    independent_reviewer_unavailable: '没有可接单的独立审稿人', engineering_artifact_changed: '研发产物版本已变',
    engineering_artifact_unavailable: '暂未找到可核验的研发产物', engineering_source_not_accepted: '研发交付未获验收',
    assignment_snapshot_unavailable: '暂未取得当前人员的授权记录', editorial_workspace_unavailable: '目标运营工作区不可用',
    handoff_not_authorized: '当前不允许交接', invalid_handoff_scope: '交接范围需要核对',
  };
  for (const item of (operations?.handoffWaits ?? []).slice(0, 10)) {
    const row = node('div', undefined, 'entry ops-work-row');
    row.append(node('h3', '研发交接待核对 · ' + projectName(item.projectId)));
    if (item.ticketKey) row.append(ticketLink(item.ticketKey));
    row.append(node('p', handoffReasons[item.reason] || humanize(item.reason), 'ops-work-reason'));
    if (item.retryAt) row.append(node('p', '下次核对 ' + date(item.retryAt), 'muted'));
    workRows.push(row);
  }
  fill('ops-work', workRows, '暂无进行中的内容。');
  // Every article the team wrote, newest first; each opens on its own reading page.
  const draftStates = { written: '已写完', queued: '排队写稿', running: '写稿中', failed: '没写成' };
  const draftOrder = ['needs', 'working', 'parked', 'done'];
  fill('ops-drafts', [...(operations?.drafts ?? [])].sort((a, b) => draftOrder.indexOf(statusTier(a)) - draftOrder.indexOf(statusTier(b))).map(item => {
    const facts = articleFacts(item.directiveId), progress = articleProgress(facts);
    const isCancelled = cancelled.has(item.directiveId);
    const card = node('a', undefined, 'draft-tile' + (!isCancelled && progress.stuck ? ' stuck' : ''));
    card.href = '#/article/' + encodeURIComponent(item.directiveId);
    if (isCancelled) {
      card.append(node('strong', facts.title), node('small', '已取消'));
      return card;
    }
    const bar = node('span', undefined, 'draft-steps');
    articleSteps.forEach((step, index) => bar.append(node('i', '', index < progress.at ? 'done' : index === progress.at ? 'current' : '')));
    const chip = statusChip(item);
    if (chip) card.append(chip);
    card.append(node('strong', facts.title), bar,
      node('small', articleProgressLabel(progress)
        + ' · ' + (draftStates[item.state] ?? item.state) + ' · ' + date(item.finishedAt ?? item.startedAt)));
    return card;
  }), '还没有稿件。');
  const pending = snapshot.inbox?.pendingDecisions ?? [];
  fill('ops-pending', pending.filter(item => item.channelId === channel).map(item => publicationCard(item, 'card decision')), '暂无待确认内容。');
  const other = channel === 'wechat' ? pending.filter(item => !Object.hasOwn(channels, item.channelId)) : [];
  byId('fixture-publications').hidden = !other.length;
  byId('fixture-pending').replaceChildren(...other.map(item => publicationCard(item, 'card decision')));
  const confirmed = channel === 'wechat' ? operations?.confirmedPublications ?? [] : [];
  const confirmedRows = confirmed.map(item => {
    const row = node('div', undefined, 'entry');
    const title = node('a', item.title, 'ops-work-title');
    title.href = '#/article/' + encodeURIComponent(item.draftId);
    const hasMetrics = item.articleId && latest.some(report => report.articleId === item.articleId && report.accountId === item.accountId);
    const metrics = !item.articleId ? '待关联文章 ID' : hasMetrics ? '已有复盘' : '暂无阅读数据';
    const status = item.confirmedAt != null ? '你已确认发表' : '已关联发表凭据';
    row.append(title, node('p', status + ' · ' + date(item.confirmedAt ?? item.publishedAt) + ' · ' + metrics, 'muted'));
    return row;
  });
  fill('published', [...confirmedRows, ...latest.map(item => button((item.report.target.title || item.articleId) + ' · ' + item.report.windowDays + ' 天', () => {
    reachKey = keyOf(item);
    renderOperations(channel);
    [...byId('published').querySelectorAll('button')].find(option => option.getAttribute('aria-pressed') === 'true')?.focus();
  }, 'secondary'))], '暂无已发布内容的数据。');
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

const labPhases = {captured:'已记录',research:'研究中',review:'等你决定',prototype:'原型验证',conclusion:'等你决定',
  stopped:'研究已停止',closed:'已结题',parked:'暂存',discarded:'已放弃',converted:'已转入项目',triaged:'范围已明确',proposed:'等待决定'};
const labWaits = {execution_unknown:'执行情况不明，实验室在核对',dsh_still_running:'DSH 还在跑，跑完自动取结果',lab_weekly_budget:'本周实验室预算已用完',lab_concurrency:'等待实验室执行名额',
  exploration_budget:'本次探索预算已用完',exploration_attempts:'本次执行次数已用完',reconciled_requires_new_evidence:'已核对退出，等待新证据',agent_unavailable:'执行工具暂不可用',
  no_new_evidence:'尚无新证据',exploration_deadline_expired:'探索授权已到期'};
function labPhaseText(idea) { return labPhases[idea.phase || idea.state] || '待核对进度'; }
function authorizedLabProjects() {
  return projects().filter(project => project.state === 'active' && project.responsibility
    && project.departmentStatus?.department === 'lab' && project.departmentStatus.stoppedAt == null);
}
function labField(form, label, name, type = 'text', value = '', options = {}) {
  const wrapper = node('label', label), input = node(type === 'select' ? 'select' : type === 'textarea' ? 'textarea' : 'input');
  input.name = name;
  if (!['select','textarea'].includes(type)) input.type = type;
  if (type === 'select') for (const [id,title] of options.choices ?? []) input.append(new Option(title,id));
  if (type === 'textarea') input.rows = options.rows ?? 3;
  for (const [key,setting] of Object.entries(options)) if (!['choices','rows'].includes(key)) input[key] = setting;
  if (type === 'checkbox') input.checked = Boolean(value); else input.value = value;
  wrapper.append(input); form.append(wrapper); return input;
}
async function loadLabDetail(ideaId, force = false) {
  if (!force && labDetailTask?.id === ideaId) return labDetailTask.promise;
  const session = generation; labRequestedId = ideaId;
  if (!labDetail || labDetail.id !== ideaId) byId('lab-detail').replaceChildren(node('p','正在读取探索记录…','muted'));
  const task = request('/v1/lab/ideas/' + encodeURIComponent(ideaId)).then(detail => {
    if (session !== generation || selectRoute().ideaId !== ideaId) return;
    if (!detail?.id) throw new Error('这个想法暂不可用。');
    if (snapshot.lab) snapshot.lab.ideas = snapshot.lab.ideas.map(idea => idea.id === ideaId ? {...idea,...detail} : idea);
    labDetail = detail; renderLabDetail(detail);
  }).catch(error => {
    if (session !== generation || selectRoute().ideaId !== ideaId) return;
    byId('lab-detail').replaceChildren(node('p',error.message,'muted'),actionButton('重新读取', () => loadLabDetail(ideaId,true)));
  }).finally(() => { if (session === generation && labDetailTask?.id === ideaId) labDetailTask = undefined; });
  labDetailTask = {id:ideaId,promise:task}; return task;
}
// 想法 → 调研 → 验证 → 等你决定 → 结果: where an idea is, from its recorded phase only.
const labSteps = ['想法', '调研', '验证', '等你决定', '结果'];
const labOutcomes = { parked: '暂存', discarded: '放弃', converted: '已立项', closed: '已结题' };
function labStage(idea) {
  const phase = idea.phase || idea.state || (idea.convertedProjectId ? 'converted' : 'captured');
  const at = Object.hasOwn(labOutcomes, phase) ? 4 : ['conclusion','stopped','proposed'].includes(phase) ? 3
    : ['review','prototype','validation'].includes(phase) || phase === 'research' && idea.mode === 'validation' ? 2 : phase === 'research' ? 1 : 0;
  return { phase, at, wait: at < 4 && phase !== 'stopped' && idea.waitReason ? labWaits[idea.waitReason] || '等待条件满足' : '' };
}
function labRow(idea) {
  const { phase, at, wait } = labStage(idea);
  const row = node('div', undefined, 'lab-row'); row.dataset.ideaId = idea.id;
  const main = node('div'), title = node('h3'), link = node('a', idea.text, 'project-link');
  link.href = '#/lab/' + idea.id; title.append(link);
  const chip = statusChip(idea);
  if (chip) title.append(' ', chip);
  const line = node('p', Object.hasOwn(labOutcomes, phase) ? labOutcomes[phase] : labPhaseText(idea), 'muted');
  if (idea.employeeId) line.append(' · ', employeeLink(idea.employeeId));
  if (idea.reviewAt) line.append(' · 复查 ' + date(idea.reviewAt));
  line.append(' · ' + date(idea.updatedAt ?? idea.createdAt));
  main.append(title, line);
  if (wait) main.append(node('p', wait, 'project-stuck'));
  const bar = node('span', undefined, 'draft-steps lab-progress');
  labSteps.forEach((step, index) => bar.append(node('i', '', index < at ? 'done' : index === at ? (wait ? 'current stuck' : 'current') : '')));
  row.append(main, bar);
  return row;
}
function renderLab(ideas) {
  const ideaId = selectRoute().ideaId;
  byId('lab-home').hidden = Boolean(ideaId);
  byId('lab-page').hidden = !ideaId;
  if (ideaId) byId('page-subtitle').textContent = '';
  // Grouped like the 研发 page: In Review and Blocked need him first, then work in progress, then Backlog.
  const groups = { needs: [], working: [], parked: [], done: [] };
  const byNewest = (a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
  for (const idea of [...ideas].sort(byNewest)) groups[statusTier(idea)].push(labRow(idea));
  const list = [];
  for (const [key, label] of [['needs', '需要你'], ['working', '进行中'], ['parked', '先放着']]) {
    if (!groups[key].length) continue;
    list.push(node('h2', label + ' · ' + groups[key].length, 'lab-group'), ...groups[key]);
  }
  if (groups.done.length) {
    const opened = byId('ideas').querySelector('details.lab-done')?.open ?? false;
    const done = node('details', undefined, 'lab-done'); done.open = opened;
    done.append(node('summary', '已收尾 · ' + groups.done.length), ...groups.done);
    list.push(done);
  }
  fill('ideas', list, '暂无想法。');
  const eligible = authorizedLabProjects();
  byId('lab-access').textContent = !snapshot.lab ? '实验室执行未接入' : !eligible.length ? '还没有授权的实验室项目' : '';
  if (snapshot.lab && !eligible.length) { const link = node('a', '去设置'); link.href = '#/settings/lab'; byId('lab-access').append(' · ', link); }
  byId('lab-access').hidden = Boolean(snapshot.lab && eligible.length);
  byId('idea-form').querySelector('button').disabled = !snapshot.lab;
  byId('lab-summary').textContent = '共 ' + ideas.length + ' 个想法 · 已转入项目 ' + ideas.filter(idea => idea.state === 'converted' || idea.convertedProjectId).length + ' 个';
  if (ideaId && labDetail?.id !== ideaId && labRequestedId !== ideaId) void loadLabDetail(ideaId);
  if (ideaId) renderLabTalk(ideas.find(idea => idea.id === ideaId) ?? (labDetail?.id === ideaId ? labDetail : null));
}

const labPrefix = idea => '关于想法「' + headline(idea.text, 40) + '」（' + idea.id + '）：';
function renderLabTalk(idea) {
  scopeComposer('lab-talk', 'lab-say', idea?.id ?? '');
  byId('lab-talk').hidden = !idea;
  if (!idea) { byId('lab-thread').replaceChildren(); return; }
  const said = (snapshot.secretaryChat?.messages ?? []).filter(message => message.text.startsWith('关于想法「') && message.text.includes('（' + idea.id + '）：')).slice(-3);
  byId('lab-thread').replaceChildren(...said.map(message => {
    const turn = node('div', undefined, 'article-turn');
    const marker = '（' + idea.id + '）：';
    turn.append(node('p', message.text.slice(message.text.indexOf(marker) + marker.length), 'mine'));
    if (message.state === 'thinking') turn.append(node('p', '秘书在处理…', 'muted'));
    else if (message.reply) turn.append(markdown(message.reply, 'theirs'));
    return turn;
  }));
  const { phase, at } = labStage(idea);
  const chips = at === 0 ? ['调研一下：'] : at === 3 ? (phase === 'stopped' && !idea.latestReportId ? ['再研究一下'] : ['转成项目', '再验证一下']) : at === 4 ? (phase === 'converted' ? [] : ['恢复这个想法']) : ['现在进展如何？'];
  if (at < 4) chips.push('先放着', '放弃');
  byId('lab-chips').replaceChildren(...chips.map(words => button(words, () => {
    const say = byId('lab-say');
    say.value = say.value.trim() ? say.value.trim() + '；' + words : words;
    say.focus();
  }, 'secondary small')));
  pollSecretary();
}

async function applyLab(path, payload, message, ideaId) {
  const session = generation;
  const result = await mutation('/v1/lab/' + path,payload,message);
  if (session === generation && selectRoute().ideaId === ideaId) await loadLabDetail(ideaId,true);
  return result;
}
function reportList(title, values, render = value => node('li',value)) {
  const section = node('section',undefined,'research-section'); section.append(node('h3',title));
  if (!values?.length) section.append(node('p','暂无已记录内容。','muted'));
  else { const list = node('ul'); list.append(...values.map(render)); section.append(list); }
  return section;
}
function renderLabDetail(detail) {
  const target = byId('lab-detail'), wasOpen = target.dataset.idea === detail.id && Boolean(target.querySelector('details.lab-history[open]'));
  target.dataset.idea = detail.id; target.hidden = false;
  const panel = document.createDocumentFragment();
  const { phase, at, wait } = labStage(detail);
  const header = node('header', undefined, 'article-top');
  header.append(node('h2', detail.text));
  const meta = node('p', undefined, 'article-meta');
  const fact = (label, value) => { if (!value) return; const item = node('span'); item.append(node('small', label), value); meta.append(item); };
  const listed = snapshot.lab?.ideas?.find(idea => idea.id === detail.id);
  fact('状态', statusChip(detail.statusLabel ? detail : listed));
  fact('阶段', Object.hasOwn(labOutcomes, phase) ? labOutcomes[phase] : labPhaseText(detail));
  if (detail.employeeId) fact('牵头', employeeLink(detail.employeeId));
  const keys = (detail.explorations ?? []).map(run => run.ticket_key).filter(Boolean);
  if (keys.length) { const span = node('span', undefined, 'ticket-keys'); keys.forEach((key, index) => span.append(...(index ? ['、'] : []), node('span', key, 'ticket-key'))); fact('单号', span); }
  fact('记录于', date(detail.createdAt));
  if (detail.reviewAt) fact('复查', date(detail.reviewAt));
  if (detail.convertedProjectId) { const link = node('a', projectName(detail.convertedProjectId)); link.href = '#/project/' + encodeURIComponent(detail.convertedProjectId); fact('项目', link); }
  header.append(meta, pipelineSteps(node('ol', undefined, 'article-pipeline'), at === 4 ? [...labSteps.slice(0, 4), labOutcomes[phase]] : labSteps, at === 4 ? 5 : at, wait));
  panel.append(header);
  if (detail.condition) panel.append(entry('恢复条件', detail.condition));
  const runs = detail.explorations ?? [], latest = (detail.reports ?? []).find(report => report.id === detail.latestReportId);
  if (!runs.length && !(detail.reports ?? []).length) panel.append(node('p', '还没开始调研。跟秘书说要查什么就行。', 'muted lab-empty'));
  const lastRun = runs.at(-1);
  if (phase === 'closed') panel.append(entry('结题结果', latest?.body?.summary || '没有形成研究结论。原材料和执行记录已保留。'));
  else if (lastRun && (lastRun.stopped_at != null || lastRun.finished_at != null) && !['parked','discarded','converted'].includes(phase)) {
    const note = phase === 'stopped' && !latest ? '这轮已停止，没有交回结论。' : '保留现有结论，结束这个想法，不再等待决定。';
    const finish = node('section', undefined, 'exploration-record lab-finish');
    const title = latest ? '保留结论并结题' : '关闭探索';
    const pending = runs.some(run => run.attempts.some(attempt => ['claimed','running','unknown'].includes(attempt.state)));
    const payload = { ideaId:detail.id, expectedVersion:detail.version, action:'close', reason:latest ? '保留现有研究结论并结题' : '结束未形成结论的探索',
      ...(latest ? {reportDigest:latest.digest} : {}) };
    const control = actionButton(title, async () => {
      try { await applyLab('decide', {...payload,decisionId:stableRequestId(control,payload)}, '已结题，历史记录仍可查看。', detail.id); }
      catch (error) { await loadLabDetail(detail.id,true); throw error; }
    });
    finish.append(node('p', note), control);
    if (pending) finish.append(node('p','结题不会把尚未核实的执行标成已退出，系统继续核对。','muted'));
    panel.append(finish);
  }
  const history = node('details', undefined, 'lab-history');
  history.open = wasOpen;
  history.append(node('summary', '执行记录' + (runs.length ? ' · ' + runs.length + ' 轮' : '')));
  for (const run of runs) {
    const section = node('section',undefined,'exploration-record');
    const heading = node('h3',run.question);
    if (run.ticket_key) heading.prepend(node('span', run.ticket_key, 'ticket-key'), ' ');
    section.append(heading,node('p','标准 · ' + run.criteria),node('p','停止条件 · ' + run.spec.stopCondition,'muted'));
    const person = node('p','牵头 · '); person.append(employeeLink(run.employee_id)); section.append(person);
    section.append(node('p','预算已使用或预留 ' + run.budget.committedUnits + ' / ' + run.budget.limitUnits + ' 单位 · 最多 ' + run.max_attempts
      + ' 次执行 · 截止 ' + date(run.deadline),'muted'));
    if (run.wait_reason || run.stop_reason) section.append(node('p',labWaits[run.wait_reason] || ({parked:'已暂存',discarded:'已放弃',deadline:'到期停止',budget_limit:'预算用完，已停止',attempt_limit:'次数用完，已停止'}[run.stop_reason]) || '执行已停止或等待条件满足。','muted'));
    const timeline = node('ol',undefined,'work-timeline');
    for (const attempt of run.attempts) {
      const actual = agents[attempt.agent] ? attempt.agent : attempt.stage==='prototype'
        ? snapshot.engineering?.deliveries?.find(delivery=>delivery.reportId===attempt.external_ref)?.lastAttempt?.agent : undefined;
      const step = node('li'); step.append(employeeLink(attempt.employee_id),node('span',' · ' + ({research:'研究',review:'复核（已停用）',prototype:'代码原型'}[attempt.stage] || attempt.stage)
        + ' · ' + ({queued:'等待启动',claimed:'已接单',running:'执行中',unknown:'退出状态待核对',completed:'执行完成',cancelled:'已取消',failed:'执行失败',succeeded:'执行完成'}[attempt.state] || attempt.state)
        + ' · ' + (agents[actual] ? '实际工具 ' + agents[actual] : attempt.stage === 'prototype' ? '研发工单执行' : '工具尚未记录')));
      if (attempt.started_at) step.append(node('p',date(attempt.started_at) + (attempt.finished_at ? ' — ' + date(attempt.finished_at) : ''),'muted'));
      if (attempt.external_ref) step.append(node('p','关联研发工单 · ' + attempt.external_ref,'muted'));
      timeline.append(step);
    }
    if (run.attempts.length) section.append(timeline);
    history.append(section);
  }
  for (const report of detail.reports ?? []) {
    const body = report.body, section = node('section',undefined,'research-report');
    section.append(node('h3','研究报告 · 修订 ' + report.revision),node('p',body.summary),node('p','报告版本 ' + report.digest.slice(0,12),'muted'));
    const author = node('p','报告作者 · '); author.append(employeeLink(report.employee_id)); section.append(author);
    section.append(reportList('事实与来源',body.facts,fact => {
      const item = node('li',fact.claim); item.append(node('p','来源 · ' + fact.source,'muted')); return item;
    }),reportList('推断',body.inferences),reportList('仍未知',body.unknowns),reportList('反面证据',body.counterEvidence));
    const recommendation = body.recommendation;
    section.append(entry('建议 · ' + ({proceed:'继续推进',validate:'继续验证',park:'暂存',discard:'放弃'}[recommendation.action] || recommendation.action),recommendation.reason),
      node('p','最小下一步 · ' + recommendation.nextStep),node('p','预计 ' + recommendation.estimatedUnits + ' 单位 · 停止条件 · ' + recommendation.stopCondition,'muted'));
    (report.id === latest?.id ? panel : history).append(section);
  }
  if (runs.length || (detail.reports?.length ?? 0) > 1) panel.append(history);
  if (detail.observations?.length) panel.append(reportList('新增证据',detail.observations,observation => {
    const item = node('li',observation.summary); item.append(node('p',date(observation.createdAt) + (observation.satisfiedCondition ? ' · 已核对条件：' + observation.satisfiedCondition : ''),'muted')); return item;
  }));
  target.replaceChildren(panel);
  renderLabTalk(detail);
}

function renderLabPolicy() {
  const eligible = authorizedLabProjects();
  byId('lab-policy-form').hidden = !snapshot.lab || !eligible.length;
  const previous = byId('lab-policy-project').value;
  projectOptions('lab-policy-project',eligible,'明确选择已授权项目');
  if (previous !== byId('lab-policy-project').value) byId('lab-policy-project').onchange();
  updateLabPolicyVersion();
  fill('lab-policies',(snapshot.lab?.policies ?? []).map(policy => entry(projectName(policy.projectId),
    '本周已使用或预留 ' + policy.usedThisWeek + ' / ' + policy.weeklyUnits + ' 单位 · 同时执行 ' + policy.active + ' / ' + policy.maxConcurrent
    + (policy.authorized ? '' : ' · 项目授权当前不可用'))),'尚未配置实验室预算。');
}
byId('lab-policy-project').onchange = () => {
  const form = byId('lab-policy-form'), projectId = byId('lab-policy-project').value;
  const policy = snapshot.lab?.policies?.find(item => item.projectId === projectId);
  form.dataset.version = String(policy?.version ?? 0); form.dataset.project = projectId;
  form.elements.weeklyUnits.value = policy?.weeklyUnits ?? 10; form.elements.maxConcurrent.value = policy?.maxConcurrent ?? 1;
  updateLabPolicyVersion();
};
function updateLabPolicyVersion() {
  const form = byId('lab-policy-form'), projectId = byId('lab-policy-project').value;
  const current = snapshot.lab?.policies?.find(policy => policy.projectId === projectId);
  const stale = projectId && Number(form.dataset.version) !== (current?.version ?? 0);
  byId('lab-policy-version').textContent = !projectId ? '先选择已授权项目。' : stale ? '预算已更新，请读取当前设置后再保存。' : '已打开预算版本 ' + form.dataset.version;
  form.querySelector('button:not([type])').disabled = !projectId || Boolean(stale);
}
byId('reload-lab-policy').onclick = () => byId('lab-policy-project').onchange();
byId('lab-policy-form').onsubmit = async event => {
  event.preventDefault(); const form = event.currentTarget, session = generation;
  const submit = form.querySelector('button'); submit.disabled = true;
  try {
    await mutation('/v1/lab/configure',{projectId:byId('lab-policy-project').value,expectedVersion:Number(form.dataset.version),
      weeklyUnits:Number(form.elements.weeklyUnits.value),maxConcurrent:Number(form.elements.maxConcurrent.value)},'实验室预算已保存。');
    if (session === generation) { byId('lab-policy-project').onchange(); if (selectRoute().ideaId) await loadLabDetail(selectRoute().ideaId,true); }
  } catch (error) { if (session === generation) notice(error.message,true); }
  finally { if (session === generation) submit.disabled = false; }
};

function renderSettings() {
  renderProjectWorkspaces();
  renderLabPolicy();
  const settings = snapshot.settings, policy = snapshot.attention?.policy;
  const local = snapshot.status?.localNode;
  const workspaceForm = byId('workspace-settings'), attentionForm = byId('attention-form');
  workspaceForm.hidden = !settings;
  byId('sources-empty').hidden = Boolean(settings);
  if (settings && workspaceForm.dataset.version !== String(settings.version)) {
    workspaceForm.dataset.version = settings.version;
    byId('reuse-days').value = settings.sessionReuseMaxAgeMs / dayMs;
  }
  if (settings) fill('source-list', settings.roots.map(root => {
    const count = snapshot.discovery?.projects.filter(item => item.workspace.startsWith(root.replace(/\/$/, '') + '/')).length;
    const row = entry(root, snapshot.discovery?.missingRoots.includes(root) ? '这个文件夹现在打不开' : count == null ? '正在找项目…' : '找到 ' + count + ' 个项目');
    row.classList.add('root-row');
    row.append(button('移除', () => saveRoots(settings.roots.filter(item => item !== root), '已移除 ' + root + '。')));
    return row;
  }), '还没有添加文件夹。点「添加文件夹」选一个放代码的文件夹。');
  fill('attention', policy ? [entry('下次汇报', date(policy.nextAt))] : [], '');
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
  renderVoice();
  renderFeishu();
  const available = projects().filter(project => project.state !== 'draft');
  byId('wechat-setup').hidden = !available.length;
  byId('wechat-empty').hidden = available.length > 0;
  const wechatProject = byId('wechat-project').value;
  projectOptions('wechat-project', available);
  if (wechatProject !== byId('wechat-project').value) byId('wechat-project').onchange();
  renderWechatReadSetup();
  const sources = snapshot.discovery?.projects.flatMap(project => project.sources) ?? [];
  const roster = snapshot.agents;
  fill('agent-status', Object.entries(agents).map(([id, name]) => {
    const sessions = sources.filter(source => source.tool === id).reduce((total, source) => total + source.sessions, 0);
    return agentEntry(name, roster?.agents.find(agent => agent.kind === id), sessions);
  }));
  byId('quota-refresh').hidden = !roster;
  renderRoles(roster);
  renderCallLimits(roster);
  renderEngineeringParallel(roster);
  renderSkills();
  if (document.activeElement !== byId('owner-title')) byId('owner-title').value = ownerTitle();
  renderHosts(local);
  renderPublishHosts();
}

function registeredProjectWorkspace(projectId) {
  return snapshot.workspaces?.workspaces?.find(item=>item.projectId===projectId && item.kind==='project');
}
function workspaceProjectDefaults(projectId) {
  return snapshot.workspaces?.projects?.find(item=>item.projectId===projectId);
}
// A code project imported from a folder the Owner later removed, and never started, is no longer on his lists.
function leftBehindProject(project) {
  const roots=(snapshot.settings?.roots ?? []).map(root=>root.replace(/\/+$/,'')+'/');
  return projectWorkKind(project)==='code' && project.state==='draft' && roots.length>0
    && !roots.some(root=>(project.workspace ?? '').startsWith(root));
}
/** Code projects live in their own repository; content and research work keeps its material wherever the Owner wants. */
function projectWorkKind(project) {
  return registeredProjectWorkspace(project.id)?.purpose || ({operations:'content',lab:'lab',research:'research'}[project.departmentStatus?.department]) || 'code';
}
function loadWorkspaceForm() {
  const projectId=byId('project-workspace-project').value,project=projects().find(item=>item.id===projectId);
  if(!project) {workspaceFormSnapshot=undefined;return;}
  const current=registeredProjectWorkspace(projectId),defaults=workspaceProjectDefaults(projectId);
  const kind=projectWorkKind(project);
  workspaceFormSnapshot={projectId,version:current?.version ?? 0,path:current?.canonicalPath ?? current?.path ?? null,kind};
  const form=byId('project-workspace-form');form.dataset.project=projectId;
  delete form.dataset.requestId;delete form.dataset.requestPayload;
  byId('project-workspace-purpose').value=Object.hasOwn(workspaceKinds,kind) ? kind : 'code';
  byId('project-workspace-purpose').disabled=Boolean(current);
  byId('project-workspace-mode').value=current?.managed && current.canonicalPath===defaults?.suggestedManagedPath ? 'managed' : 'existing';
  byId('project-workspace-path').value=current?.path || defaults?.configuredPath || project.workspace || '';
  updateWorkspaceForm();
}
function updateWorkspaceForm() {
  const frozen=workspaceFormSnapshot;if(!frozen) return;
  const current=registeredProjectWorkspace(frozen.projectId),defaults=workspaceProjectDefaults(frozen.projectId);
  const purpose=byId('project-workspace-purpose').value,mode=byId('project-workspace-mode');
  mode.querySelector('option[value="managed"]').disabled=purpose==='code' || !defaults?.suggestedManagedPath;
  if(mode.value==='managed' && mode.querySelector('option[value="managed"]').disabled) mode.value='existing';
  const managed=mode.value==='managed';
  const target=managed ? defaults?.suggestedManagedPath : byId('project-workspace-path').value.trim();
  byId('project-workspace-path-label').hidden=managed;
  byId('project-workspace-path').required=!managed;
  byId('project-workspace-destination').textContent=managed ? '放在：'+target : target ? '' : '选一个文件夹，或粘贴完整路径。';
  const moving=Boolean(frozen.version && target && target!==frozen.path);
  byId('project-workspace-migration').hidden=!moving;
  const stale=frozen.conflict || (current?.version ?? 0)!==frozen.version || (current?.canonicalPath ?? current?.path ?? null)!==frozen.path;
  byId('project-workspace-reload').hidden=!stale;
  byId('project-workspace-version').textContent=stale ? '目录设置已有更新。请先读取当前设置，再继续保存。'
    : '';
  const submit=byId('project-workspace-submit');submit.disabled=stale || !target || byId('project-workspace-form').dataset.pending==='true';
  submit.textContent='保存';
  const project=projects().find(item=>item.id===frozen.projectId);
  byId('project-workspace-heading').textContent='给「'+(project?.title ?? frozen.projectId)+'」换文件夹';
  byId('project-workspace-current').replaceChildren(node('p','现在用的：'+(current?.canonicalPath || defaults?.configuredPath || project?.workspace || '还没有'),'muted'));
}
function renderProjectWorkspaces() {
  const available=Boolean(snapshot.workspaces),list=projects();
  byId('project-workspace-unavailable').hidden=available;
  if(!list.some(project=>project.id===workspaceEditing)) workspaceEditing=null;
  byId('project-workspace-form').hidden=!available || !workspaceEditing;
  if(!available) {byId('project-workspace-list').replaceChildren();return;}
  const selected=byId('project-workspace-project').value;
  projectOptions('project-workspace-project',list);
  if(workspaceEditing) byId('project-workspace-project').value=workspaceEditing;
  if(!workspaceFormSnapshot || selected!==byId('project-workspace-project').value
    || workspaceFormSnapshot.projectId!==byId('project-workspace-project').value) loadWorkspaceForm();
  else updateWorkspaceForm();
  const leftBehind=leftBehindProject;
  const row=project=>{
    const record=registeredProjectWorkspace(project.id),defaults=workspaceProjectDefaults(project.id),kind=projectWorkKind(project);
    const path=record ? record.canonicalPath : (defaults?.configuredPath || project.workspace || '');
    const item=entry(project.title,(record && !record.available ? '文件夹现在打不开 · ' : '')
      +(path || (kind==='code' ? '还没有目录' : '第一次干活时 Perpetua 自动准备')));
    if(kind==='code') item.querySelector('h3').replaceChildren(projectPageLink(project));
    const actions=node('div',undefined,'actions');
    if(kind!=='code') {
      // One line per folder: name · path · button. The 实验室 page's own folder is named for what it holds.
      item.classList.add('folder-row');
      if(project.id==='lab') item.querySelector('h3').textContent='研究资料文件夹';
      // While its folder form is open, the form says the same things; the row steps aside.
      item.hidden=project.id===workspaceEditing;
      const change=node('button','换文件夹','secondary small');change.type='button';
      change.onclick=()=>{workspaceEditing=project.id;workspaceFormSnapshot=undefined;renderProjectWorkspaces();
        byId('project-workspace-form').scrollIntoView({block:'nearest'});};
      actions.append(change);
    }
    item.append(actions);return item;
  };
  const of=kinds=>list.filter(project=>kinds.includes(projectWorkKind(project)) && !leftBehind(project));
  // Repositories found in the folders above that are not projects yet.
  const quiet=(snapshot.discovery?.projects ?? []).filter(item=>!item.registeredProjectId).map(item=>{
    const found=entry(item.title,item.workspace+' · 还没加入');
    found.append(button('加入项目',async()=>{
      try { await updateWorkspace('/v1/project-discovery/import',{workspaces:[item.workspace]}); await refresh(); notice('已加入「'+item.title+'」。'); }
      catch(error){ notice(error.message,true); }
    }));
    return found;
  });
  fill('project-workspace-list',[...of(['code']).map(row),...quiet],'还没有代码项目。添加一个放代码的文件夹。');
  fill('content-workspace-list',of(['content']).map(row),'还没有内容运营项目。');
  const labs=of(['lab','research']).map(row);
  if(!labs.length) {
    const empty=entry('研究资料文件夹','未设置');empty.classList.add('folder-row');
    empty.append(button('选择…',()=>chooseLabFolder()));
    labs.push(empty);
  }
  fill('lab-workspace-list',labs,'');
  // The folder form opens next to the project being changed, on whichever page lists it.
  const editing=list.find(project=>project.id===workspaceEditing);
  if(editing) byId(projectWorkKind(editing)==='content' ? 'content-workspace-list' : 'lab-workspace-list').before(byId('project-workspace-form'));
}
byId('project-workspace-project').onchange=loadWorkspaceForm;
byId('project-workspace-cancel').onclick=()=>{workspaceEditing=null;workspaceFormSnapshot=undefined;renderProjectWorkspaces();};
byId('project-workspace-purpose').onchange=updateWorkspaceForm;
byId('project-workspace-mode').onchange=updateWorkspaceForm;
byId('project-workspace-path').oninput=updateWorkspaceForm;
byId('project-workspace-browse').onclick=async()=>{
  const control=byId('project-workspace-browse');if(control.disabled)return;control.disabled=true;
  try {
    const path=await chooseFolder('选择这个项目的文件夹');
    if(path===undefined) {notice('这台机器没法弹出选择框，请直接粘贴文件夹的完整路径。');byId('project-workspace-path').focus();}
    else if(path) {byId('project-workspace-path').value=path;updateWorkspaceForm();}
  } finally {control.disabled=false;}
};
byId('project-workspace-reload').onclick=async()=>{
  const session=generation;
  try {const data=await request('/v1/workspaces');if(session!==generation)return;snapshot.workspaces=data;loadWorkspaceForm();}
  catch(error){if(session===generation)notice(error.message,true);}
};
byId('project-workspace-form').onsubmit=async event=>{
  event.preventDefault();const form=event.currentTarget,frozen=workspaceFormSnapshot;
  if(!frozen || form.dataset.pending==='true' || byId('project-workspace-submit').disabled)return;
  const managed=byId('project-workspace-mode').value==='managed';
  const destination=managed ? workspaceProjectDefaults(frozen.projectId)?.suggestedManagedPath : byId('project-workspace-path').value.trim();
  if(!destination || !destination.startsWith('/')){notice('请填写可用的绝对目录路径。',true);return;}
  const moving=Boolean(frozen.version && destination!==frozen.path);
  const payload=moving ? {expectedVersion:frozen.version,destination,mode:'copy'}
    : {expectedVersion:frozen.version,kind:byId('project-workspace-purpose').value,...(!managed ? {path:destination} : {})};
  const session=generation;form.dataset.pending='true';byId('project-workspace-submit').disabled=true;
  try {
    await mutation('/v1/projects/'+encodeURIComponent(frozen.projectId)+'/workspace'+(moving ? '/migrate' : ''),
      {...payload,operationId:stableRequestId(form,{projectId:frozen.projectId,...payload})},moving ? '目录已切换，原材料与历史引用保留。' : '项目目录已保存。');
    if(session===generation){workspaceEditing=null;workspaceFormSnapshot=undefined;renderProjectWorkspaces();}
  } catch(error) {
    if(session===generation) {
      if(error.code==='workspace_version_conflict') frozen.conflict=true;
      notice(error.message,true);
    }
  } finally{if(session===generation){delete form.dataset.pending;updateWorkspaceForm();}}
};

function renderPublishHosts() {
  const operations = snapshot.operations, hosts = snapshot.hosts?.hosts.filter(host => host.kind === 'ssh') ?? [];
  if (!operations || !snapshot.hosts) return fill('publish-hosts', [], '未接入');
  const owned = projects().filter(project => project.departmentStatus?.department === 'operations');
  if (!hosts.length) return fill('publish-hosts', [], '无 SSH 主机 · 在「基础设施」添加');
  fill('publish-hosts', owned.map(project => {
    const row = node('form', undefined, 'role');
    const select = document.createElement('select'), account = document.createElement('input');
    select.setAttribute('aria-label', project.title + ' 发布主机');
    select.append(new Option('不上传', ''), ...hosts.map(host => new Option(host.label + (host.check?.reachable === false ? '（连不上）' : ''), host.id)));
    const bound = operations.publishHosts.find(item => item.projectId === project.id);
    select.value = bound?.host ?? '';
    account.setAttribute('aria-label', project.title + ' 公众号 AppID（不填密钥）');
    account.placeholder = '公众号 AppID（不填密钥）';
    account.pattern = 'wx[a-zA-Z0-9]{16}';
    account.value = bound?.accountId ?? '';
    account.disabled = !select.value;
    account.required = Boolean(select.value);
    select.onchange = () => {
      account.value = select.value === bound?.host ? bound?.accountId ?? '' : '';
      account.disabled = !select.value;
      account.required = Boolean(select.value);
    };
    const save = node('button', '保存', 'secondary small');
    save.type='submit';
    row.onsubmit = async event => {
      event.preventDefault();
      const session = generation;
      const target = { projectId:project.id, host:select.value || null, accountId:select.value ? account.value.trim() : null };
      select.disabled = account.disabled = save.disabled = true;
      try {
        const updated = await post('/v1/operations/publish-host', target);
        if (session === generation) {
          snapshot.operations = updated;
          notice(project.title + (target.host ? ' 已绑定草稿箱目标，旧批准不能用于新目标。' : ' 不再上传草稿。'));
          renderSettings();
        }
      } catch (error) { if (session === generation) notice(error.message,true); }
      finally { select.disabled = save.disabled = false; account.disabled = !select.value; }
    };
    row.append(node('span', project.title), select, account, save);
    return row;
  }), '无运营项目');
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
    const execution = snapshot.status?.executionCapacity;
    if (host.kind === 'local' && execution) {
      card.append(node('span', '共用执行位：' + execution.running + ' / ' + execution.limit
        + '；回执未确认：' + execution.uncertain
        + (execution.needsReconciliation ? '（' + execution.needsReconciliation + ' 个超过 1 小时，需核对）' : '')
        + '；已有预算记录尚待结清：' + execution.unsettledCostRefs, 'host-line muted'));
    }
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
      if (role.skillPick) group.append(skillRow(name, role));
    }
    return group;
  }), '暂无可配置的步骤。');
}

// 写稿 and 审稿 may pin one installed skill; left on 自己挑, the agent picks from its own list.
function skillRow(name, role) {
  const row = node('label', undefined, 'role');
  const select = document.createElement('select');
  select.append(new Option('自己挑', ''));
  const usable = (snapshot.skills?.skills ?? []).filter(skill => !skill.problem).map(skill => skill.name);
  for (const skill of new Set([...usable, ...(role.skill ? [role.skill] : [])]))
    select.append(new Option(skill + (usable.includes(skill) ? '' : '（本机未找到）'), skill));
  select.value = role.skill ?? '';
  select.onchange = async () => {
    const session = generation;
    select.disabled = true;
    try {
      snapshot.agents = await post('/v1/agents/skills', { role: role.role, skill: select.value || null });
      if (session !== generation) return;
      notice(name + '的「' + role.label + '」' + (select.value ? '用 ' + select.value + '。' : '由 agent 自己挑 skill。'));
      renderSettings();
    } catch (error) {
      if (session === generation) { select.value = role.skill ?? ''; notice(error.message, true); }
    } finally { select.disabled = false; }
  };
  row.append(node('span', role.label + ' skill', 'role-sub'), select);
  return row;
}

const callDepartmentNames = { secretary: '秘书', engineering: '研发部', operations: '内容创作部', lab: '实验室', business: '运营部' };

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

function renderEngineeringParallel(roster) {
  const settings = roster?.engineering;
  if (!settings) return fill('engineering-parallel', [], '尚未接入。');
  const save = async (patch, control, restore, done) => {
    const session = generation;
    control.disabled = true;
    try {
      snapshot.agents = await post('/v1/agents/engineering', patch);
      if (session === generation) { notice(done); renderSettings(); }
    } catch (error) {
      if (session === generation) { restore(); notice(error.message, true); }
    } finally { control.disabled = false; }
  };

  const running = node('label', undefined, 'role');
  const runningLabel = node('span', '同时运行');
  const capped = settings.runningCap != null && settings.runningCap < settings.maxRunning;
  runningLabel.append(node('span', capped ? 'PERPETUA_LOCAL_SLOTS 限 ' + settings.runningCap + ' 张'
    : '1–' + settings.maxRunningLimit + ' 张，跨项目', 'role-note'));
  const shared = snapshot.status?.executionCapacity;
  if (shared) runningLabel.append(node('span', '同时受全部门共用 ' + shared.limit + ' 个执行位和各工具容量约束', 'role-note'));
  const input = document.createElement('input');
  input.type = 'number'; input.min = '1'; input.max = String(settings.maxRunningLimit); input.step = '1';
  input.value = settings.maxRunning;
  input.onchange = () => {
    const value = input.value.trim();
    const count = Number(value);
    if (!/^\d+$/.test(value) || count < 1 || count > settings.maxRunningLimit) {
      input.value = settings.maxRunning;
      return notice('同时运行要填 1 到 ' + settings.maxRunningLimit + '。', true);
    }
    save({ maxRunning: count }, input, () => { input.value = settings.maxRunning; }, '研发部最多同时跑 ' + count + ' 张。');
  };
  running.append(runningLabel, input);

  const parallel = node('label', undefined, 'role');
  const label = node('span', '同项目并行');
  label.append(node('span', '新单各开 worktree', 'role-note'));
  const select = document.createElement('select');
  for (const [value, text] of [['off', '关'], ['on', '开']]) {
    const option = node('option', text);
    option.value = value;
    select.append(option);
  }
  select.value = settings.parallelWorktrees ? 'on' : 'off';
  select.onchange = () => {
    const enabled = select.value === 'on';
    save({ parallelWorktrees: enabled }, select, () => { select.value = settings.parallelWorktrees ? 'on' : 'off'; },
      enabled ? '同项目并行已开。' : '同项目并行已关。');
  };
  parallel.append(label, select);
  fill('engineering-parallel', [running, parallel], '');
}

function renderSkills() {
  const catalog = snapshot.skills;
  byId('skills-rescan').hidden = !catalog;
  if (!catalog) return fill('skill-list', [], 'Skills 尚未接入。');
  const usable = catalog.skills.filter(skill => !skill.problem).length;
  byId('skills-summary').textContent = catalog.skills.length ? usable + ' 个可用 · 员工执行时按需调用' : '';
  fill('skill-list', catalog.skills.map(skill => {
    const card = node('article', undefined, 'skill-card' + (skill.problem ? ' broken' : ''));
    const head = node('div', undefined, 'skill-head');
    head.append(node('span', (skill.name.match(/[A-Za-z0-9\u4e00-\u9fff]/)?.[0] ?? '·').toUpperCase(), 'skill-mark'), node('h3', skill.name));
    card.append(head);
    if (skill.description) { const desc = node('p', skill.description, 'skill-desc'); desc.title = skill.description; card.append(desc); }
    if (skill.problem) card.append(node('p', skill.problem, 'agent-warn'));
    return card;
  }), '还没有 skill。');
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
    const form = event.currentTarget, submitButton = form.querySelector('button:not([type="button"])');
    const session = generation;
    submitButton.disabled = true;
    try { await submit(form, session); }
    catch (error) { if (session === generation) notice(error.message, true); }
    finally { submitButton.disabled = false; }
  });
}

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

// Pictures the Owner pasted, dropped or picked for the next message: { mime, data (base64), url (preview) }.
let composerImages = [];
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxImages = 4, maxImageBytes = 5 * 1024 * 1024;

function renderComposerImages() {
  secretaryInvitePreview();
  const box = byId('secretary-images');
  box.replaceChildren(...composerImages.map((image, index) => {
    const item = node('div', undefined, 'composer-image');
    const img = document.createElement('img');
    img.src = image.url; img.alt = '待发送的图片 ' + (index + 1);
    const remove = node('button', '×');
    remove.type = 'button'; remove.title = '移除'; remove.setAttribute('aria-label', '移除这张图片');
    remove.onclick = () => { composerImages.splice(index, 1); renderComposerImages(); byId('secretary-text').focus(); };
    item.append(img, remove);
    return item;
  }));
  box.hidden = !composerImages.length;
}

async function addComposerImages(files) {
  for (const file of files) {
    if (!imageTypes.includes(file.type)) { notice('只能放 PNG、JPG、GIF 或 WebP 图片。', true); continue; }
    if (file.size > maxImageBytes) { notice('单张图片不能超过 5 MB。', true); continue; }
    if (composerImages.length >= maxImages) { notice('一次最多 4 张图片。', true); break; }
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    composerImages.push({ mime: file.type, data: String(url).slice(String(url).indexOf(',') + 1), url });
  }
  renderComposerImages();
}

let sendAsChat=false;
function secretaryInvitePreview() {
  const box=byId('rt-invite-preview'),text=byId('secretary-text').value.trim();
  box.replaceChildren();
  const draft=!sendAsChat && !composerImages.length && snapshot.inbox?.designRoster &&
    Roundtable.invitation(text,snapshot.inbox.designRoster.people,projects());
  box.hidden=!draft;
  if(!draft)return;
  box.append(node('strong','准备开会'));
  for(const person of draft.people.slice(0,5)){
    const icon=Roundtable.portrait(Roundtable.faceIndex(person));
    icon.setAttribute('aria-label',person.name);box.append(icon);
  }
  box.append(node('small',draft.people.length?draft.people.map(p=>p.name).join('、'):'回车选择出席人'),
    button('当作普通消息',()=>{sendAsChat=true;secretaryInvitePreview();byId('secretary-text').focus();}));
}
function fitComposer() {
  const input = byId('secretary-text');
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}

{
  const form = byId('secretary-form'), input = byId('secretary-text'), file = byId('secretary-file');
  input.addEventListener('input', fitComposer);
  input.addEventListener('input',()=>{sendAsChat=false;secretaryInvitePreview();});
  input.addEventListener('keydown', event => {
    // Enter sends; Shift+Enter is a new line; Enter that confirms an input-method candidate does neither.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    form.requestSubmit();
  });
  input.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files ?? [])].filter(item => item.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    addComposerImages(files);
  });
  byId('secretary-attach').onclick = () => file.click();
  file.onchange = () => { addComposerImages([...file.files]); file.value = ''; };
  form.addEventListener('dragover', event => {
    if (![...(event.dataTransfer?.items ?? [])].some(item => item.kind === 'file')) return;
    event.preventDefault(); form.classList.add('dragging');
  });
  form.addEventListener('dragleave', event => { if (!form.contains(event.relatedTarget)) form.classList.remove('dragging'); });
  form.addEventListener('drop', event => {
    form.classList.remove('dragging');
    const files = [...(event.dataTransfer?.files ?? [])].filter(item => item.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    addComposerImages(files);
  });
}

bindForm('secretary-form', async (form, session) => {
  const text = byId('secretary-text').value.trim();
  if (!text && !composerImages.length) return;
  if (!composerImages.length && snapshot.inbox?.designRoster && !sendAsChat) {
    const invite=Roundtable.invitation(text,snapshot.inbox.designRoster.people,projects());
    if(invite) {
      openDesign(invite.project,undefined,invite.subject,{...invite,source:text,topic:invite.topic||text});
      return;
    }
  }
  const images = composerImages.map(({ mime, data }) => ({ mime, data }));
  const messageId = stableRequestId(form,{text,images:images.map(image => image.data.length + ':' + image.data.slice(-32))},'message');
  const result = await post('/v1/secretary/messages', { text,messageId,images });
  if (session !== generation) return;
  form.reset();
  composerImages = [];
  sendAsChat=false;
  renderComposerImages();
  fitComposer();
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  render();
});

// What the Owner says about an article goes to the secretary as an ordinary message naming the article; she decides what to do.
bindForm('article-form', async (form, session) => {
  const say = byId('article-say').value.trim();
  if (!say && !articleQuote) return;
  const { draftId } = selectRoute();
  const lifecycle = activeArticleLifecycle(draftId);
  if (!lifecycle) return;
  const title = readableArticleTitle(lifecycle.draft, lifecycle.job, articleFacts(draftId).confirmation, articleCache.get(draftId)?.data?.text, lifecycle.source);
  const text = articlePrefix(title) + (articleQuote ? '「' + articleQuote + '」' : '') + say;
  const messageId = stableRequestId(form, { text }, 'message');
  const result = await post('/v1/secretary/messages', { text, messageId });
  if (session !== generation) return;
  byId('article-say').value = '';
  articleQuote = '';
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  render();
});

// Picking a topic is said to the secretary in plain words, like every other decision.
bindForm('topics-talk', async (form, session) => {
  const text = byId('topics-say').value.trim();
  if (!text) return;
  const messageId = stableRequestId(form, { text }, 'message');
  const result = await post('/v1/secretary/messages', { text, messageId });
  if (session !== generation) return;
  byId('topics-say').value = '';
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  notice('已交给秘书。');
  render();
  pollSecretary();
});

// What the Owner says about a project goes to the secretary naming the project; she decides what to do.
bindForm('project-talk', async (form, session) => {
  const say = byId('project-say').value.trim();
  if (!say) return;
  const projectId = selectRoute().projectId;
  const text = projectPrefix(projectFacts(projectId).title, projectId) + say;
  const messageId = stableRequestId(form, { text }, 'message');
  const result = await post('/v1/secretary/messages', { text, messageId });
  if (session !== generation) return;
  byId('project-say').value = '';
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  render();
});

// What he says on a ticket's page goes to the secretary naming the ticket; work he asks for is added to it.
bindForm('ticket-talk', async (form, session) => {
  const say = byId('ticket-say').value.trim();
  const key = selectRoute().ticketKey;
  const detail = ticketDetails.get(key)?.detail;
  if (!say || !detail) return;
  const text = ticketPrefix(key, detail.title) + say;
  const messageId = stableRequestId(form, { text }, 'message');
  const result = await post('/v1/secretary/messages', { text, messageId });
  if (session !== generation) return;
  byId('ticket-say').value = '';
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  ticketDetails.delete(key);
  render();
});

// What the Owner says about an idea goes to the secretary naming the idea; she starts, stops or converts it.
bindForm('lab-talk', async (form, session) => {
  const say = byId('lab-say').value.trim();
  const ideaId = selectRoute().ideaId;
  const idea = (snapshot.lab?.ideas ?? []).find(item => item.id === ideaId) ?? (labDetail?.id === ideaId ? labDetail : null);
  if (!say || !idea) return;
  const text = labPrefix(idea) + say;
  const messageId = stableRequestId(form, { text }, 'message');
  const result = await post('/v1/secretary/messages', { text, messageId });
  if (session !== generation) return;
  byId('lab-say').value = '';
  delete form.dataset.messagePayload;
  snapshot.secretaryChat = { messages: result.messages, waiting: result.waiting, activeMessageIds: result.activeMessageIds };
  render();
});

bindForm('idea-form', async (form, session) => {
  const text = byId('idea').value.trim();
  if (!text) throw new Error('请输入想法。');
  if (!labCapture || labCapture.text !== text) labCapture = {text,messageId:crypto.randomUUID(),source:'owner-workbench'};
  const result = checkedResult(await post('/v1/lab/capture', labCapture));
  if (session !== generation) return;
  form.reset();
  labCapture = undefined;
  notice('想法已记下。');
  await refreshTask;
  if (session === generation) await refresh();
});

// Folder choices are applied as soon as the Owner makes them: there is nothing to review in a folder list.
async function saveRoots(roots, message) {
  const settings = snapshot.settings;
  if (!settings) return;
  if (roots.length > 16) return notice('最多添加 16 个文件夹。', true);
  const session = generation;
  try {
    const decision = await updateWorkspace('/v1/workspace-settings', { expectedVersion: settings.version, roots,
      sessionReuseMaxAgeMs: settings.sessionReuseMaxAgeMs });
    if (session !== generation) return;
    if (decision.verdict && decision.verdict !== 'allow') return notice(reasons[decision.reason] || decision.reason || '没有保存。', true);
    await refresh();
    if (session === generation) notice(message);
  } catch (error) { if (session === generation) notice(error.message, true); }
}

/** Opens the system folder chooser on the Owner's machine. Returns a path, null when the Owner cancelled, or
 * undefined when this machine has no chooser and the path has to be typed instead. */
async function chooseFolder(prompt) {
  try {
    const result = await post('/v1/folder-picker', { prompt });
    return result.cancelled ? null : result.path ?? null;
  } catch { return undefined; }
}

// The research folder. The server creates the 实验室 project only once the folder is usable.
async function chooseLabFolder() {
  const path = await chooseFolder('选择研究资料文件夹');
  if (!path) { if (path === undefined) notice('打不开选择文件夹的窗口。', true); return; }
  try { await post('/v1/lab/folder', { path }); await refresh(); notice('已保存。'); }
  catch (error) { notice(error.message, true); }
}

function addRoot(path) {
  const settings = snapshot.settings, clean = path.trim().replace(/(.)\/+$/, '$1');
  if (!settings || !clean) return;
  if (!clean.startsWith('/')) return notice('请填写完整路径，以 / 开头。', true);
  if (settings.roots.includes(clean)) return notice('这个文件夹已经在列表里了。');
  return saveRoots([...settings.roots, clean], '已添加 ' + clean + '，正在找里面的项目。');
}

byId('root-add').onclick = async () => {
  const control = byId('root-add');
  if (control.disabled) return;
  control.disabled = true;
  try {
    const path = await chooseFolder('选择放项目的文件夹');
    if (path === undefined) { byId('root-manual').hidden = false; byId('root-path').focus(); }
    else if (path) await addRoot(path);
  } finally { control.disabled = false; }
};
byId('root-manual-cancel').onclick = () => { byId('root-manual').hidden = true; byId('root-path').value = ''; };
bindForm('root-manual', async () => {
  await addRoot(byId('root-path').value);
  byId('root-path').value = ''; byId('root-manual').hidden = true;
});
bindForm('reuse-form', async () => {
  const settings = snapshot.settings;
  if (!settings) return;
  const decision = await updateWorkspace('/v1/workspace-settings', { expectedVersion: settings.version, roots: settings.roots,
    sessionReuseMaxAgeMs: Math.round(byId('reuse-days').valueAsNumber * dayMs) });
  if (decision.verdict && decision.verdict !== 'allow') throw new Error(reasons[decision.reason] || decision.reason || '没有保存。');
  await refresh();
  notice('已保存。');
});

bindForm('owner-title-form', async () => {
  snapshot.ownerTitle = await post('/v1/owner-title', { title: byId('owner-title').value.trim() || null });
  await refresh();
  notice('已保存。');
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

// Reading replies aloud is switched on and off in the conversation, not as a standing setting.
// While on, every reply that arrives afterwards is read in order; switching off stops at once. It starts off on each
// launch: browsers only play sound after a click.
const readAloud = (() => {
  // `run` changes on every stop, so a reading loop from before a stop can never carry on after it.
  let on = false, from = null, queue = [], playing = false, run = 0;
  let context, stream, sources = [], spoken = new Set();
  const answered = () => (snapshot.secretaryChat?.messages ?? []).filter(message => message.state === 'answered' && message.reply);
  const button = () => byId('secretary-speak');
  function show() {
    button().setAttribute('aria-pressed', String(on));
    button().classList.toggle('active', on);
    button().title = on ? '朗读中，点一下停止' : '朗读回复';
  }
  function stop() {
    run++;
    queue = [];
    stream?.abort(); stream = undefined;
    for (const source of sources) { try { source.stop(); } catch { /* already ended */ } }
    sources = [];
  }
  class SpeechError extends Error { constructor(message, setup) { super(message); this.setup = setup; } }
  async function play(id) {
    context ??= new AudioContext();
    if (context.state === 'suspended') await context.resume();
    const controller = new AbortController();
    stream = controller;
    const response = await fetch('/v1/secretary/messages/' + encodeURIComponent(id) + '/speech', { signal: controller.signal, headers: { Authorization: 'Bearer ' + token } });
    if (response.status === 204) return;
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      // A missing or refused key needs him; anything else is this one reply.
      if (result.error === 'voice_not_configured') throw new SpeechError('先在设置 · 语音里填 MiMo API Key。', true);
      if ([401, 403].includes(result.upstreamStatus)) throw new SpeechError('MiMo 拒绝了这个 API Key，去设置 · 语音里换一个。', true);
      throw new SpeechError('这条没念出来：' + (result.detail || result.error || response.status), false);
    }
    const rate = Number(/rate=(\d+)/.exec(response.headers.get('content-type') || '')?.[1] || 24000);
    const reader = response.body.getReader();
    let at = context.currentTime + 0.05, carry = new Uint8Array(0), lastEnded;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = new Uint8Array(carry.length + value.length);
      bytes.set(carry); bytes.set(value, carry.length);
      const usable = bytes.length - bytes.length % 2;
      carry = bytes.slice(usable);
      if (!usable) continue;
      const samples = new Int16Array(bytes.buffer, 0, usable / 2);
      const buffer = context.createBuffer(1, samples.length, rate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer; source.connect(context.destination);
      at = Math.max(at, context.currentTime);
      source.start(at); at += buffer.duration;
      sources.push(source);
      // Listened for as each piece is scheduled: the last piece may finish before the stream reports its end.
      lastEnded = new Promise(resolve => { source.onended = () => { sources = sources.filter(item => item !== source); resolve(); }; });
    }
    if (lastEnded) await Promise.race([lastEnded, new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }))]);
  }
  async function drain() {
    if (playing) return;
    playing = true;
    const mine = run;
    try {
      while (on && run === mine && queue.length) {
        const id = queue.shift();
        try { await play(id); }
        catch (error) {
          if (error.name === 'AbortError' || run !== mine) continue;
          notice(error.message, true);
          if (error.setup) { on = false; stop(); show(); }
        }
      }
    } finally {
      playing = false;
      // Switched back on while the old loop was winding down: the new queue gets its own loop.
      if (on && queue.length) void drain();
    }
  }
  return {
    get on() { return on; },
    /** Speech was switched off at its source: stop now and leave the speaker off. */
    disable() { if (on) { on = false; stop(); } show(); },
    toggle() {
      if (!on && !snapshot.voice?.configured) { location.hash = '#/settings/voice'; notice('先填 MiMo API Key，再打开朗读。', true); return; }
      on = !on;
      if (on) { context ??= new AudioContext(); void context.resume(); from = Math.max(0, ...answered().map(message => message.answeredAt ?? 0)); }
      else stop();
      show();
    },
    queueNew() {
      show();
      if (!on) return;
      // Only replies that arrive after switching on are read.
      if (from === null) { from = Math.max(0, ...answered().map(message => message.answeredAt ?? 0)); return; }
      for (const message of answered()) {
        if ((message.answeredAt ?? 0) <= from || spoken.has(message.id)) continue;
        spoken.add(message.id); queue.push(message.id);
      }
      void drain();
    },
  };
})();
byId('secretary-speak').onclick = () => readAloud.toggle();

function renderVoice() {
  const voice = snapshot.voice;
  if (!voice) { byId('voice-state').textContent = '语音接口尚未接入。'; byId('voice-form').hidden = true; return; }
  byId('voice-form').hidden = false;
  byId('voice-state').textContent = voice.configured ? 'MiMo · ' + voice.voice : '未配置';
  byId('voice-key').placeholder = voice.configured ? '已保存，留空则不变' : '';
  byId('voice-key').required = !voice.configured;
  byId('voice-clear').hidden = !voice.configured;
  const select = byId('voice-voice');
  if (select.options.length !== voice.voices.length) select.replaceChildren(...voice.voices.map(name => { const option = node('option', name); option.value = name; return option; }));
  if (document.activeElement !== select) select.value = voice.voice;
}

bindForm('voice-form', async () => {
  const apiKey = byId('voice-key').value.trim();
  byId('voice-key').value = '';
  snapshot.voice = await post('/v1/voice', { ...(apiKey ? { apiKey } : {}), voice: byId('voice-voice').value });
  renderVoice();
  notice('已保存。', false);
});
byId('voice-clear').onclick = () => approve('清除 MiMo API Key？朗读会停用。', async () => {
  readAloud.disable();
  snapshot.voice = await post('/v1/voice/clear', {});
  renderVoice();
});

const feishuStates = { off: '未绑定', binding: '扫码中', pairing: '等配对', connecting: '连接中', online: '在线', error: '出错' };
let feishuPoll;
function renderFeishu() {
  const feishu = snapshot.imChannels?.feishu;
  byId('feishu-card').hidden = !feishu || selectRoute().tab !== 'channels';
  if (!feishu) return;
  const bound = feishu.boundAt != null;
  byId('feishu-state').textContent = feishuStates[feishu.state] + (bound && feishu.state !== 'binding' ? ' · 绑定于 ' + date(feishu.boundAt) : '')
    + (feishu.error ? ' · ' + feishu.error : '');
  const qr = feishu.state === 'binding' && feishu.qr;
  byId('feishu-qr').hidden = !qr;
  if (qr && byId('feishu-qr-image').dataset.url !== qr.url) {
    byId('feishu-qr-image').dataset.url = qr.url;
    byId('feishu-qr-image').src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(qr.svg);
    byId('feishu-qr-link').href = qr.url;
  }
  const pairing = feishu.state === 'pairing' && feishu.pairing;
  byId('feishu-pairing').hidden = !pairing;
  if (pairing) byId('feishu-pairing-code').textContent = pairing.code;
  byId('feishu-app-form').hidden = !['off', 'error'].includes(feishu.state);
  byId('feishu-bind').textContent = ['binding', 'pairing'].includes(feishu.state) ? '取消' : bound ? '重新绑定' : '扫码绑定';
  byId('feishu-unbind').hidden = !bound || ['binding', 'pairing'].includes(feishu.state);
  const waiting = ['binding', 'pairing', 'connecting'].includes(feishu.state);
  if (waiting && !feishuPoll) feishuPoll = setInterval(async () => {
    try { snapshot.imChannels = await request('/v1/channels'); } catch { /* the next tick tries again */ }
    renderFeishu();
  }, 2000);
  if (!waiting && feishuPoll) { clearInterval(feishuPoll); feishuPoll = undefined; }
}

async function feishuAction(path) {
  for (const id of ['feishu-bind', 'feishu-unbind']) byId(id).disabled = true;
  try { snapshot.imChannels = await post(path, {}); renderFeishu(); }
  catch (error) { notice(error.message, true); }
  finally { for (const id of ['feishu-bind', 'feishu-unbind']) byId(id).disabled = false; }
}

byId('feishu-bind').onclick = () => void feishuAction(['binding', 'pairing'].includes(snapshot.imChannels?.feishu.state) ? '/v1/channels/feishu/unbind' : '/v1/channels/feishu/bind');
bindForm('feishu-app-form', async () => {
  const appSecret = byId('feishu-app-secret').value.trim();
  byId('feishu-app-secret').value = '';
  snapshot.imChannels = await post('/v1/channels/feishu/app', { appId: byId('feishu-app-id').value.trim(), appSecret });
  renderFeishu();
});
byId('feishu-unbind').onclick = () => approve('解绑飞书？秘书不再从飞书收发消息。', () => feishuAction('/v1/channels/feishu/unbind'));

function renderWechatReadSetup() {
  const projectId = byId('wechat-project').value;
  const host = snapshot.operations?.publishHosts?.find(item => item.projectId === projectId)?.host;
  byId('wechat-account-label').textContent = host ? '公众号 AppID' : '公众号账号标识';
  byId('wechat-secret-field').hidden = Boolean(host);
  byId('wechat-secret').required = !host;
  byId('wechat-setup-note').textContent = host ? '经 ' + host + ' 读取统计，沿用主机上的公众号凭据。'
    : '项目还没选发布主机。此处可临时填写 Access Token，服务重启或令牌过期后需重填。';
  return Boolean(host);
}

byId('wechat-project').onchange = () => {
  byId('wechat-account').value = '';
  byId('wechat-secret').value = '';
  renderWechatReadSetup();
};

bindForm('wechat-setup', async () => {
  const project = projects().find(project => project.id === byId('wechat-project').value);
  if (!project) return;
  const accountId = byId('wechat-account').value.trim();
  const accessToken = renderWechatReadSetup() ? undefined : byId('wechat-secret').value.trim();
  byId('wechat-secret').value = '';
  approve('授权「' + project.title + '」只读接入公众号 ' + accountId + '？', () => post('/v1/wechat/setup', {
    projectId: project.id, expectedVersion: project.version, accountId, ...(accessToken ? { accessToken } : {}),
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
  boardState = newBoard();
  ticketHistoryState = undefined;
  boardQuery.value = '';
  delete boardProject.optionsKey;
  delete byId('ticket-board').contentKey;
  delete byId('history-cards').contentKey;
  for (const key of ['historyState', 'projectState', 'historyProjects']) delete byId('ticket-history-filters')[key];
  for (const id of ['board-project', 'ticket-board', 'board-updated', 'board-warning', 'history-cards', 'history-project']) byId(id).replaceChildren();
  boardBadge();
  timelineRequest = undefined;
  byId('preview-project-link').removeAttribute('href');
  byId('preview-project-link').textContent = '';
  byId('workspace').classList.remove('sample-room');
  byId('project-deliberations').replaceChildren();
  byId('design-progress').replaceChildren();
  byId('design-form').reset();
  discussionView=conversion=undefined;
  byId('discussion-content').replaceChildren();
  byId('convert-form').reset();
  byId('convert-project').replaceChildren();
  byId('convert-targets').replaceChildren();
  byId('convert-kind').onchange=null;
  Roundtable.roster([]);
  meetingRoster=undefined; meetingSeats=[];
  for (const field of ['design-seats','design-list','rt-projects','rt-lenses','rt-subjects']) byId(field).replaceChildren();
  byId('rt-link-project').textContent='';
  byId('rt-invitation').textContent='';
  invitationDraft=undefined;
  sendAsChat=false;
  byId('rt-invite-preview').replaceChildren();
  byId('rt-invite-preview').hidden=true;
  delete byId('design-form').dataset.requestPayload;
  replacingDesign = undefined;
  byId('decision-list').replaceChildren();
  byId('decision-result').textContent = '';
  token = ''; proposal = undefined; refreshTask = undefined; snapshot = {}; reachKey = undefined; failed = false;
  runtimeStatusUnavailable = false; secretaryReadUnavailable = false;
  articleLifecycle = null; articleCache.clear(); articleShown = null; articleQuote = '';
  workspaceFormSnapshot=undefined;
  teamProfileId = undefined; teamRenderKey = undefined; teamRosterKey = undefined;
  employeeProfileEdit = undefined; employeeProfileDrafts.clear();
  byId('employee-profile').reset();
  byId('team-member-management').hidden = true; byId('team-member-management').open = false;
  labDetail = undefined; labDetailTask = undefined;
  labRequestedId = undefined; labCapture = undefined; employeeMemoryKey = undefined; employeeMemories.clear(); employeeMemoryRequests.clear(); projectDeliveries.clear();
  clearTimeout(chatPoll);
  chatPoll = undefined;
  ownText.clear();
  discoveryTask = undefined; discoveryCheckedAt = null; discoveryError = ''; discoveryStatus();
  for (const dialog of document.querySelectorAll('dialog[open]')) { dialog.returnValue = 'cancel'; dialog.close(); }
  byId('workspace').hidden = true;
  byId('connect').hidden = false;
  for (const form of document.querySelectorAll('#workspace form')) { form.reset(); for (const key of Object.keys(form.dataset)) delete form.dataset[key]; for(const button of form.querySelectorAll('button')) button.disabled=false; }
  delete byId('team-defaults').dataset.dirty; delete byId('role-defaults').dataset.dirty;
  for (const id of ['settings-team-list','employee-status-actions','team-defaults','role-defaults','team-memory-list','employee-memory-list','employee-review-work','employee-transfer-work',
    'employee-workspace-summary','project-workspace-current','project-workspace-list','project-workspace-project',
    'dev-team','ops-team','lab-detail','lab-policies','lab-access','lab-policy-project','lab-thread','lab-chips']) byId(id).replaceChildren();
  delete byId('employee-review-work').dataset.employee;
  delete byId('employee-transfer-work').dataset.employee;
  for (const id of ['team-list', 'employee-title', 'employee-description', 'employee-jobs', 'secretary-feed', 'secretary-memory', 'notification-deliveries', 'topic-pool', 'today', 'running', 'projects', 'idle-list', 'quiet-list', 'dev-summary', 'dev-rules', 'ops-work', 'channels',
    'ops-pending', 'fixture-pending', 'published', 'reach', 'article-windows', 'ideas', 'source-list', 'attention', 'agent-status', 'agent-roles', 'call-limits', 'machine-status', 'publish-hosts',
    'wechat-project', 'lab-summary', 'page-subtitle', 'page-title', 'session-note', 'idle-summary', 'quiet-summary', 'approval-summary']) byId(id).replaceChildren();
  byId('command').value = '';
  for (const id of ['owner-title', 'root-path', 'reuse-days', 'attention-interval', 'attention-limit', 'attention-decisions', 'attention-zone', 'quiet-start', 'quiet-end', 'morning-time', 'evening-time']) byId(id).value = '';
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
// Secretary side panel: shown by default in wide windows, folded in narrow ones; either can be toggled.
const secretaryWide = matchMedia('(min-width:1200px)');
let secretaryPanelOpen = null;
function secretaryPanelPreference() {
  try { const saved = localStorage.getItem('perpetua.secretaryPanel'); return saved === 'open' ? true : saved === 'closed' ? false : null; } catch { return null; }
}
function renderSecretaryPanel() {
  const open = secretaryWide.matches ? (secretaryPanelOpen ?? secretaryPanelPreference() ?? true) : secretaryPanelOpen === true;
  byId('secretary').dataset.panel = open ? 'open' : 'closed';
  const toggle = byId('secretary-panel-toggle');
  toggle.textContent = open ? '收起 ›' : '‹ 今天 · 进行中';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? '收起今天、进行中和通知' : '展开今天、进行中和通知');
}
byId('secretary-panel-toggle').onclick = () => {
  const open = byId('secretary').dataset.panel !== 'open';
  secretaryPanelOpen = open;
  if (secretaryWide.matches) try { localStorage.setItem('perpetua.secretaryPanel', open ? 'open' : 'closed'); } catch { /* preference stays for this window */ }
  renderSecretaryPanel();
};
secretaryWide.addEventListener('change', () => { secretaryPanelOpen = null; renderSecretaryPanel(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !secretaryWide.matches && byId('secretary').dataset.panel === 'open') { secretaryPanelOpen = false; renderSecretaryPanel(); }
});
renderSecretaryPanel();

window.addEventListener('hashchange', () => {
  if (!token || byId('workspace').hidden) return;
  if (decisionCenter.open) decisionCenter.close();
  for(const dialog of ['design-dialog','convert-dialog']) if(byId(dialog).open) byId(dialog).close();
  const shown = byId('page-title').dataset.page;
  const next = selectRoute();
  if (employeeProfileEdit && (next.page !== 'settings' || next.tab !== 'team')) closeEmployeeProfile({ restoreFocus: false });
  if (shown === 'secretary') secretaryLeft = { y: window.scrollY, latest: (snapshot.secretaryChat?.messages ?? []).at(-1)?.id ?? null };
  render();
  const { page } = selectRoute();
  // Moving to another page puts focus on its title for screen readers; switching settings tabs keeps it on the tab.
  if (page !== shown || ['article', 'topics','discussions'].includes(page)) {
    byId('page-title').focus();
    // Pages share one scroll; a new page starts at its top. The conversation keeps the reading position,
    // unless a newer message arrived meanwhile, then it opens on the latest turn.
    const latest = (snapshot.secretaryChat?.messages ?? []).at(-1)?.id ?? null;
    window.scrollTo(0, page !== 'secretary' ? 0 : secretaryLeft && secretaryLeft.latest === latest ? secretaryLeft.y : document.documentElement.scrollHeight);
  }
  if (['dev', 'settings', 'project'].includes(page)) void refreshDiscovery();
});
window.addEventListener('focus', () => { if (!byId('workspace').hidden) void refresh(); });
setInterval(() => { if (!byId('workspace').hidden) void refresh(); }, 30_000);

// The native webview injects this value into the loopback document at launch.
const desktopCredential = globalThis.__PERPETUA_DESKTOP_TOKEN__;
delete globalThis.__PERPETUA_DESKTOP_TOKEN__;
if (typeof desktopCredential === 'string' && /^[\x21-\x7e]+$/.test(desktopCredential)) {
  // The desktop app connects itself; there is nothing to connect or disconnect by hand.
  document.body.classList.add('desktop-app');
  void connect(desktopCredential).then(connected => {
    if (connected) document.title = 'Perpetua · 工作台已连接';
  });
}
