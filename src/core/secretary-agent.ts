import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Governance } from './governance.js';
import type { AgentRun, TopicAgent } from './operations.js';
import { runTopicAgent } from './operations.js';

// The secretary's own agent (DSH by default). It reads what the Owner writes in plain words and turns it into
// actions the Owner confirms one by one; it never executes anything itself. It also writes the morning and evening
// briefs as a short paragraph on top of the department reports, and raises urgent items as system notifications.

export type Notify = (title: string, body: string) => Promise<void>;
export type SecretaryAgentConfig = {
  agent: () => TopicAgent | undefined;
  run?: AgentRun;
  notify?: Notify;
  now?: () => number;
};

const dayMs = 86_400_000;
const historyTurns = 6;
const briefWindowMs = 12 * 3_600_000;
const projectStates: Record<string, string> = { active: '推进中', draft: '安静', paused: '暂停' };
const departments: Record<string, string> = { engineering: '研发部', operations: '运营部', lab: '实验室' };
const reasons: Record<string, string> = {
  project_not_activated: '项目还在安静状态，没有在推进', project_not_active: '项目没有在推进', project_not_paused: '项目没有暂停',
  project_stopped: '项目已经停止', stale_version: '项目刚有变化，请重新说一次', source_report_not_current: '这件事已经决定过或者已失效',
  report_decision_expired: '这个决定已经过期', unknown_report_option: '没有这个选项', idea_already_exists: '这个想法已经记过了',
};

const ref = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const proposed = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pause'), projectId: ref, days: z.number().int().min(1).max(90).optional() }),
  z.object({ type: z.literal('resume'), projectId: ref }),
  z.object({ type: z.literal('stop'), projectId: ref }),
  z.object({ type: z.literal('continue'), projectId: ref, note: z.string().trim().min(1).max(1000).optional() }),
  z.object({ type: z.literal('choose'), reportId: ref, optionId: ref }),
  z.object({ type: z.literal('idea'), text: z.string().trim().min(1).max(2000) }),
]);
const answer = z.object({ reply: z.string().trim().min(1).max(4000), actions: z.array(z.unknown()).max(8).default([]) });
type Proposed = z.infer<typeof proposed>;
export type SecretaryAction = Proposed & { label: string; status: 'proposed' | 'done' | 'denied' | 'dismissed'; reason?: string };

type Project = { id: string; title: string; state: string; version: number; department: string | null };
type OpenDecision = { reportId: string; projectId: string; summary: string; options: { id: string; label: string }[] };

function jsonObject(text: string) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return;
  try { return JSON.parse(text.slice(start, end + 1)) as unknown; } catch { return; }
}

// macOS shows a notification centre banner; Linux desktops use notify-send. Elsewhere nothing is shown.
export const systemNotify: Notify = (title, body) => new Promise(resolve => {
  const [bin, args] = process.platform === 'darwin'
    ? ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body]]
    : process.platform === 'linux' ? ['notify-send', [title, body]] : [undefined, []];
  if (!bin) return resolve();
  execFile(bin, args as string[], { timeout: 10_000 }, () => resolve());
});

export class SecretaryAgent {
  constructor(private readonly db: DatabaseSync, private readonly governance: Governance, private readonly ownerId: string,
    private readonly config: SecretaryAgentConfig) {}

  private now() { return (this.config.now ?? Date.now)(); }
  private run(prompt: string, signal?: AbortSignal) {
    const agent = this.config.agent();
    if (!agent) return Promise.resolve(undefined);
    return (this.config.run ?? runTopicAgent)(agent, prompt, signal).catch(() => undefined);
  }

  private projects(): Project[] {
    return this.db.prepare(`SELECT p.id,p.title,p.state,p.version,d.department FROM projects p
      LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND d.stopped_at IS NULL AND p.state IN ('active','draft','paused') ORDER BY p.updated_at DESC LIMIT 60`)
      .all(this.ownerId) as unknown as Project[];
  }

  private decisions(): OpenDecision[] {
    return (this.db.prepare(`SELECT r.report_id,r.project_id,r.body FROM department_reports r WHERE r.owner_id=? AND r.superseded_at IS NULL
      AND json_extract(r.body,'$.decision.expiresAt')>?
      AND NOT EXISTS(SELECT 1 FROM project_directives d WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id)
      AND NOT EXISTS(SELECT 1 FROM project_department x WHERE x.owner_id=r.owner_id AND x.project_id=r.project_id AND x.stopped_at IS NOT NULL)
      ORDER BY r.sequence DESC LIMIT 20`).all(this.ownerId, this.now()) as Array<Record<string, string>>).map(row => {
      const body = JSON.parse(row.body) as { summary: string; decision: { options: { id: string; label: string }[] } };
      return { reportId: row.report_id, projectId: row.project_id, summary: body.summary,
        options: body.decision.options.map(option => ({ id: option.id, label: option.label })) };
    });
  }

  // --- Conversation -------------------------------------------------------------------------------------------

  say(text: unknown): string | undefined {
    const words = typeof text === 'string' ? text.trim().slice(0, 4000) : '';
    if (!words) return;
    const id = randomUUID();
    this.db.prepare("INSERT INTO secretary_messages(owner_id,id,created_at,text,state) VALUES (?,?,?,?,'thinking')")
      .run(this.ownerId, id, this.now(), words);
    return id;
  }

  messages(limit = 30) {
    return (this.db.prepare(`SELECT id,created_at AS createdAt,text,state,reply,actions,answered_at AS answeredAt FROM secretary_messages
      WHERE owner_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(this.ownerId, limit) as Array<{ id: string; createdAt: number;
      text: string; state: string; reply: string | null; actions: string; answeredAt: number | null }>)
      .reverse().map(row => ({ ...row, actions: JSON.parse(row.actions) as SecretaryAction[] }));
  }

  private conversationPrompt(text: string, projects: Project[], decisions: OpenDecision[]) {
    const titles = new Map(projects.map(project => [project.id, project.title]));
    const history = (this.db.prepare(`SELECT text,reply FROM secretary_messages WHERE owner_id=? AND state='answered'
      ORDER BY created_at DESC LIMIT ?`).all(this.ownerId, historyTurns) as Array<{ text: string; reply: string }>).reverse();
    return [
      '你是 Owner 的私人秘书，管着他的几个部门：研发部（他自己的开发项目）、运营部（公众号写稿发稿）、实验室（想法验证）。',
      'Owner 刚刚对你说了一句话。你要理解他想做什么，用中文简短地回他，并且把能执行的事列成待他确认的动作。你自己不执行任何事，每个动作都要他点确认。',
      '',
      '现在的项目（id ｜ 名称 ｜ 状态 ｜ 部门）：',
      ...(projects.length ? projects.map(project => `- ${project.id} ｜ ${project.title} ｜ ${projectStates[project.state] ?? project.state} ｜ ${departments[project.department ?? 'engineering']}`) : ['（没有项目）']),
      '',
      '等他定的事（reportId ｜ 项目 ｜ 内容 ｜ 选项 id=名称）：',
      ...(decisions.length ? decisions.map(item => `- ${item.reportId} ｜ ${titles.get(item.projectId) ?? item.projectId} ｜ ${item.summary} ｜ ${item.options.map(option => `${option.id}=${option.label}`).join('，')}`) : ['（没有）']),
      ...(history.length ? ['', '最近的对话：', ...history.flatMap(turn => [`Owner：${turn.text}`, `你：${turn.reply}`])] : []),
      '',
      `Owner 说：${text}`,
      '',
      '只输出一个 JSON 对象，不要别的文字：{"reply": "回他的话", "actions": [动作...]}',
      '动作只能是这几种：',
      '{"type":"pause","projectId":"…","days":7}  暂停一个推进中的项目，days 可以不写，表示直到他说恢复',
      '{"type":"resume","projectId":"…"}  恢复一个暂停的项目',
      '{"type":"stop","projectId":"…"}  不再推进这个项目',
      '{"type":"continue","projectId":"…","note":"他的要求"}  让项目继续推进，note 写他附带的要求',
      '{"type":"choose","reportId":"…","optionId":"…"}  替他回答上面等他定的事',
      '{"type":"idea","text":"…"}  记下一个新想法',
      '只用上面列出的 id，不要编造。听不明白、或者对不上是哪个项目时，actions 留空，在 reply 里问清楚。只是闲聊或者问情况时，actions 也留空，直接回答。',
    ].join('\n');
  }

  private resolve(raw: unknown, projects: Project[], decisions: OpenDecision[]): SecretaryAction | undefined {
    const parsed = proposed.safeParse(raw);
    if (!parsed.success) return;
    const action = parsed.data;
    const title = (id: string) => projects.find(project => project.id === id)?.title;
    if (action.type === 'idea') return { ...action, label: `记下想法：${action.text}`, status: 'proposed' };
    if (action.type === 'choose') {
      const decision = decisions.find(item => item.reportId === action.reportId);
      const option = decision?.options.find(item => item.id === action.optionId);
      if (!decision || !option) return;
      return { ...action, label: `「${title(decision.projectId) ?? decision.projectId}」选「${option.label}」`, status: 'proposed' };
    }
    const name = title(action.projectId);
    if (!name) return;
    const label = action.type === 'pause' ? `暂停「${name}」${action.days ? ` ${action.days} 天` : ''}`
      : action.type === 'resume' ? `恢复「${name}」` : action.type === 'stop' ? `不再推进「${name}」`
        : `继续推进「${name}」${action.note ? `：${action.note}` : ''}`;
    return { ...action, label, status: 'proposed' };
  }

  // Runtime observer: answers the oldest message still waiting for the secretary.
  async answerNext(signal?: AbortSignal): Promise<boolean> {
    const row = this.db.prepare(`SELECT id,text FROM secretary_messages WHERE owner_id=? AND state='thinking'
      ORDER BY created_at,rowid LIMIT 1`).get(this.ownerId) as { id: string; text: string } | undefined;
    if (!row) return false;
    const projects = this.projects();
    const decisions = this.decisions();
    const finish = (state: 'answered' | 'failed', reply: string, actions: SecretaryAction[] = []) => this.db.prepare(
      'UPDATE secretary_messages SET state=?,reply=?,actions=?,answered_at=? WHERE owner_id=? AND id=?')
      .run(state, reply, JSON.stringify(actions), this.now(), this.ownerId, row.id);
    if (!this.config.agent()) {
      finish('failed', '秘书还没接上 agent：去设置里给秘书选一个本机能用的 agent。');
      return true;
    }
    const text = await this.run(this.conversationPrompt(row.text, projects, decisions), signal);
    if (signal?.aborted) return false;
    const parsed = answer.safeParse(text === undefined ? undefined : jsonObject(text));
    if (!parsed.success) {
      finish('failed', text === undefined ? '秘书这次没有回应，可能是 agent 出错或超时。再说一次试试。' : text.trim().slice(0, 2000));
      return true;
    }
    const actions = parsed.data.actions.map(item => this.resolve(item, projects, decisions)).filter(item => item !== undefined);
    finish('answered', parsed.data.reply, actions);
    return true;
  }

  private command(action: Proposed, messageId: string, index: number) {
    const commandId = `secretary-${messageId}-${index}`.slice(0, 128);
    if (action.type === 'idea') {
      const ideaId = 'idea-' + randomUUID();
      return this.governance.command(this.ownerId, { version: 1, commandId, type: 'CaptureIdea', projectId: ideaId,
        payload: { ideaId, text: action.text } });
    }
    const projectId = action.type === 'choose'
      ? String(this.db.prepare('SELECT project_id FROM department_reports WHERE owner_id=? AND report_id=?').get(this.ownerId, action.reportId)?.project_id ?? '')
      : action.projectId;
    const project = this.db.prepare('SELECT version FROM projects WHERE owner_id=? AND id=?').get(this.ownerId, projectId);
    if (!project) return { verdict: 'deny' as const, reason: 'project_not_found' };
    const base = { version: 1, commandId, projectId, expectedVersion: Number(project.version) };
    if (action.type === 'resume') return this.governance.command(this.ownerId, { ...base, type: 'ResumeProject', payload: {} });
    const directive = action.type === 'choose' ? { kind: 'choose', sourceReportId: action.reportId, payload: { optionId: action.optionId } }
      : action.type === 'pause' ? { kind: 'pause', ...(action.days ? { expiresAt: this.now() + action.days * dayMs } : {}),
        payload: { condition: '你让秘书暂停' } }
        : action.type === 'stop' ? { kind: 'stop', payload: {} }
          : { kind: 'continue', payload: action.note ? { constraint: action.note } : {} };
    return this.governance.command(this.ownerId, { ...base, type: 'RecordProjectDirective', payload: directive });
  }

  // The Owner confirms or dismisses one proposed action. Returns the updated message, or undefined when there is
  // no such action waiting.
  decide(raw: unknown) {
    const input = (raw ?? {}) as Record<string, unknown>;
    const messageId = typeof input.messageId === 'string' ? input.messageId : '';
    const index = Number(input.index);
    const row = this.db.prepare("SELECT actions FROM secretary_messages WHERE owner_id=? AND id=? AND state='answered'")
      .get(this.ownerId, messageId);
    if (!row || !Number.isInteger(index)) return;
    const actions = JSON.parse(String(row.actions)) as SecretaryAction[];
    const action = actions[index];
    if (!action || action.status !== 'proposed') return;
    if (input.confirm === true) {
      const { label: _label, status: _status, reason: _reason, ...proposal } = action;
      const result = this.command(proposal as Proposed, messageId, index);
      action.status = result.verdict === 'allow' ? 'done' : 'denied';
      if (result.verdict !== 'allow') action.reason = reasons[result.reason] ?? result.reason;
    } else action.status = 'dismissed';
    this.db.prepare('UPDATE secretary_messages SET actions=? WHERE owner_id=? AND id=?').run(JSON.stringify(actions), this.ownerId, messageId);
    return this.messages().find(message => message.id === messageId);
  }

  // --- Briefs ---------------------------------------------------------------------------------------------------

  // Runtime observer: writes a short paragraph for the latest morning or evening brief that has none yet.
  async writeBrief(signal?: AbortSignal): Promise<boolean> {
    if (!this.config.agent()) return false;
    const now = this.now();
    const row = this.db.prepare(`SELECT f.sequence,f.kind FROM secretary_feed f WHERE f.owner_id=? AND f.kind IN ('morning','evening')
      AND f.created_at>? AND NOT EXISTS(SELECT 1 FROM secretary_brief_notes n WHERE n.owner_id=f.owner_id AND n.feed_sequence=f.sequence)
      ORDER BY f.sequence DESC LIMIT 1`).get(this.ownerId, now - briefWindowMs) as { sequence: number; kind: string } | undefined;
    if (!row) return false;
    const entry = this.governance.secretaryFeed(this.ownerId, row.sequence - 1, 1).entries.find(item => item.sequence === row.sequence);
    const reports = entry && 'reports' in entry ? entry.reports : [];
    const titles = new Map(this.projects().map(project => [project.id, project.title]));
    const prompt = [
      `你是 Owner 的私人秘书。下面是各部门今天交上来的汇报，请把它们写成一段给他的${row.kind === 'morning' ? '早报' : '日报'}。`,
      '要求：中文，口语，像秘书当面跟他说话；3 到 6 句；先说要他拍板的事，再说进展，最后说停滞和风险；没有的就不提。',
      '只根据下面的内容写，不要编造，不要客套，不要用列表和标题。只输出这段话本身。',
      '',
      ...reports.map(report => `- [${departments[report.department]}·${titles.get(report.projectId) ?? report.projectId}] ${report.summary}${report.decision && report.state === 'open' ? `（等他定：${report.decision.options.map(option => option.label).join(' / ')}）` : ''}`),
    ].join('\n');
    const text = reports.length ? await this.run(prompt, signal) : undefined;
    if (signal?.aborted) return false;
    this.db.prepare('INSERT INTO secretary_brief_notes VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
      .run(this.ownerId, row.sequence, text?.trim().slice(0, 4000) || null, now);
    return true;
  }

  notes(sequences: number[]): Map<number, string | null> {
    const rows = this.db.prepare(`SELECT feed_sequence,text FROM secretary_brief_notes WHERE owner_id=?
      AND feed_sequence IN (SELECT value FROM json_each(?))`).all(this.ownerId, JSON.stringify(sequences)) as Array<{ feed_sequence: number; text: string | null }>;
    return new Map(rows.map(row => [row.feed_sequence, row.text]));
  }

  // --- Notifications --------------------------------------------------------------------------------------------

  // Runtime observer: urgent department reports and new briefs become system notifications. A brief waits for its
  // written paragraph, unless the secretary has no agent to write one. On first run only new entries are announced.
  async notifyNext(): Promise<boolean> {
    const last = this.db.prepare('SELECT last_sequence FROM secretary_notifications WHERE owner_id=?').get(this.ownerId)?.last_sequence;
    const save = (sequence: number) => this.db.prepare(`INSERT INTO secretary_notifications VALUES (?,?)
      ON CONFLICT(owner_id) DO UPDATE SET last_sequence=excluded.last_sequence`).run(this.ownerId, sequence);
    if (last === undefined) {
      save(Number(this.db.prepare('SELECT coalesce(max(sequence),0) AS sequence FROM secretary_feed WHERE owner_id=?').get(this.ownerId)?.sequence));
      return false;
    }
    const row = this.db.prepare(`SELECT sequence,kind,created_at FROM secretary_feed WHERE owner_id=? AND sequence>?
      AND kind IN ('immediate','morning','evening') ORDER BY sequence LIMIT 1`).get(this.ownerId, last) as { sequence: number; kind: string; created_at: number } | undefined;
    if (!row) return false;
    const entry = this.governance.secretaryFeed(this.ownerId, row.sequence - 1, 1).entries.find(item => item.sequence === row.sequence);
    const reports = entry && 'reports' in entry ? entry.reports : [];
    const notify = this.config.notify ?? systemNotify;
    if (row.kind === 'immediate') {
      const report = reports[0];
      if (report) await notify(report.decision ? `${departments[report.department]}需要你定一件事` : `${departments[report.department]}有急事`, report.summary);
    } else {
      const note = this.notes([row.sequence]);
      const waiting = !note.has(row.sequence) && this.config.agent() && this.now() - row.created_at < 10 * 60_000;
      if (waiting) return false;
      const decisions = reports.filter(report => report.decision && report.state === 'open').length;
      const fallback = `${reports.length} 件事${decisions ? `，${decisions} 件要你定` : ''}。`;
      if (reports.length) await notify(row.kind === 'morning' ? '秘书早报' : '秘书日报', note.get(row.sequence) ?? fallback);
    }
    save(row.sequence);
    return true;
  }
}
