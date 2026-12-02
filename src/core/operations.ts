import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import type { DepartmentReport } from './domain.js';
import type { Governance } from './governance.js';
import { dshCredentialsPatch, dshHeadlessArgs, dshText } from './agents.js';

// The operations department's WeChat channel: reading signals are pushed in by collectors such as KnowLeaf,
// a daily schedule turns one day of signals into topic options for the Owner, and an Owner's choice starts a
// draft written by the Owner's own Claude Code or Codex with the WeChat writing skill. Nothing here publishes.
// Which agent runs each step is the Owner's choice in settings (see agents.ts).

export type TopicAgent = { kind: 'claude' | 'codex' | 'dsh'; bin: string };
export type WriterAgent = { kind: 'claude' | 'codex'; bin: string };
type Step = 'operations.topics' | 'operations.writer';
export type ReadingSignal = { ref: string; source: string; action: string; url: string; title: string | null;
  text: string | null; occurredAt: number };
export type Topic = { title: string; angle: string; basis: string[] };
type AgentRun = (agent: TopicAgent, prompt: string, signal?: AbortSignal) => Promise<string | undefined>;
type WriterRun = (writer: WriterAgent, directory: string, prompt: string, signal?: AbortSignal) => Promise<string | undefined>;
export type OperationsConfig = { topicAgent?: TopicAgent; writer?: WriterAgent; runAgent?: AgentRun; runWriter?: WriterRun;
  agentFor?: (step: Step) => { kind: string; bin: string } | undefined; now?: () => number };

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const topicTimeoutMs = 10 * 60_000;
const writerTimeoutMs = 60 * 60_000;
const checkIntervalMs = 5_000;
const signalInput = z.strictObject({
  source: id, externalId: z.string().min(1).max(256), action: z.enum(['share', 'repost', 'favorite', 'like', 'read']),
  url: z.string().url().max(2048).refine(url => /^https?:/.test(url)), title: z.string().trim().max(500).optional(),
  text: z.string().trim().max(20_000).optional(), occurredAt: z.number().int().positive(),
});
export const signalBatch = z.strictObject({ signals: z.array(signalInput).min(1).max(500) });
export const scheduleRequest = z.strictObject({ projectId: id, time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable() });
export const topicRequest = z.strictObject({ projectId: id, day: day.optional() });

export function localDay(timestamp: number, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
}

function localMinute(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(timestamp));
  return Number(parts.find(part => part.type === 'hour')?.value) * 60 + Number(parts.find(part => part.type === 'minute')?.value);
}

function executable(bin: string | undefined, name: string) {
  if (!bin || !isAbsolute(bin)) throw new Error(name + ' must be an absolute CLI path');
  const actual = realpathSync(bin);
  if (!statSync(actual).isFile()) throw new Error(name + ' is not a file');
  accessSync(actual, constants.X_OK);
  return actual;
}

export function configuredTopicAgent(kind: string | undefined, bin: string | undefined): TopicAgent | undefined {
  if (kind === undefined && bin === undefined) return;
  if (kind !== 'claude' && kind !== 'codex') throw new Error('PERPETUA_TOPIC_AGENT must be claude or codex');
  return { kind, bin: executable(bin, 'PERPETUA_TOPIC_AGENT_BIN') };
}

export function configuredWriter(bin: string | undefined): WriterAgent | undefined {
  return bin === undefined ? undefined : { kind: 'claude', bin: executable(bin, 'PERPETUA_WRITER_BIN') };
}

export function topicPrompt(when: string, items: ReadingSignal[]) {
  const lines = items.map(item => JSON.stringify({ ref: item.ref, source: item.source, action: item.action, url: item.url,
    ...(item.title ? { title: item.title } : {}), ...(item.text ? { text: item.text.slice(0, 2_000) } : {}) }));
  return `你负责运营部公众号渠道的「选题」步骤，只出选题，不写稿。

下面是 Owner 在 ${when} 转发、收藏或分享的内容。这些是 Owner 看过并认可的信息源。

${lines.join('\n')}

要求：
1. 提出 3 个面向中文公众号读者的选题方向，按推荐顺序排列。每个选题写清楚标题和一句话角度（为什么值得写、写给谁）。
2. 每个选题在 basis 中列出它依据的 ref，只能使用上面给出的 ref。
3. 可以打开链接或搜索来了解内容。打不开、读不到正文的条目，把 ref 放进 unread。不得编造你没有读到的帖子内容。
4. 只输出一个 JSON 对象，不要输出其他文字：
{"topics":[{"title":"不超过 40 字","angle":"不超过 120 字","basis":["ref"]}],"unread":["ref"]}`;
}

const topicResult = z.object({
  topics: z.array(z.object({ title: z.string().trim().min(1).max(80), angle: z.string().trim().min(1).max(400),
    basis: z.array(z.string()).max(16) })).min(2).max(4),
  unread: z.array(z.string()).max(500).default([]),
});

function jsonObject(text: string) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return;
  try { return JSON.parse(text.slice(start, end + 1)) as unknown; } catch { return; }
}

export function parseTopics(text: string, items: ReadingSignal[]) {
  const parsed = topicResult.safeParse(jsonObject(text));
  if (!parsed.success) return;
  const known = new Set(items.map(item => item.ref));
  const topics = parsed.data.topics.map(topic => ({ ...topic, basis: [...new Set(topic.basis.filter(ref => known.has(ref)))] }));
  if (topics.some(topic => !topic.basis.length)) return;
  return { topics, unread: [...new Set(parsed.data.unread.filter(ref => known.has(ref)))] };
}

export function agentText(kind: TopicAgent['kind'], stdout: string): string | undefined {
  if (kind === 'dsh') return dshText(stdout);
  if (kind === 'claude') {
    try {
      const result = JSON.parse(stdout) as { is_error?: boolean; result?: unknown };
      return result.is_error === false && typeof result.result === 'string' ? result.result : undefined;
    } catch { return; }
  }
  let text: string | undefined;
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; text?: unknown } };
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
    } catch { /* not an event line */ }
  }
  return text;
}

function runCli(bin: string, args: string[], cwd: string, input: string, timeout: number, signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(bin, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout, signal },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

const runTopicAgent: AgentRun = async (agent, prompt, signal) => {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-topics-'));
  const patch = join(cwd, 'dsh-credentials.patch.yml');
  if (agent.kind === 'dsh') await writeFile(patch, dshCredentialsPatch, { mode: 0o600 });
  const args = agent.kind === 'dsh' ? dshHeadlessArgs(patch) : agent.kind === 'claude'
    ? ['-p', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-chrome', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--permission-mode', 'dontAsk',
      '--max-turns', '20']
    : ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-'];
  try {
    return agentText(agent.kind, await runCli(agent.bin, args, cwd, prompt, topicTimeoutMs, signal));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

// The writer runs the Owner's own Claude Code or Codex so that the Owner's skills and browser tools are available.
// The draft directory is its working directory; the prompt forbids publishing.
const runWriter: WriterRun = async (writer, directory, prompt, signal) => agentText(writer.kind, await runCli(writer.bin,
  writer.kind === 'claude' ? [
    '-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'dontAsk', '--allowedTools',
    'Skill,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Bash,mcp__chrome-devtools', '--max-turns', '200',
  ] : ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
    '-C', directory, '-'],
  directory, prompt, writerTimeoutMs, signal));

const agentNames = { claude: 'Claude Code', codex: 'Codex', dsh: 'DSH' };

export function writerPrompt(topic: { title: string; angle: string; urls: string[] }) {
  return `你是运营部公众号渠道的「写稿」步骤。Owner 已经选定下面的选题，请使用 wechat-news-writer skill 写一篇公众号文章。

选题：${topic.title}
角度：${topic.angle}
依据（Owner 转发或收藏的原始内容）：
${topic.urls.map(url => '- ' + url).join('\n')}

要求：
- 当前目录就是本篇的工作区，所有产物都写在这里（sources/、shots/、notes.md、draft.md、final.md）。
- 写到 final.md 定稿，并按 skill 的说明生成 final.wx.html。
- 不要发布，不要推送到公众号，不要修改当前目录以外的文件。
- 读不到的信源如实写明，不得编造事实。
- 最后只输出一个 JSON 对象：{"title":"文章标题"}`;
}

type DraftRow = { directive_id: string; project_id: string; payload: string; report_id: string; day: string; topics: string; workspace: string };

export class Operations {
  private roundBusy = false;
  private checkedAt = 0;

  constructor(private readonly db: DatabaseSync, private readonly governance: Governance, private readonly ownerId: string,
    private readonly config: OperationsConfig = {}) {}

  private now() { return (this.config.now ?? Date.now)(); }

  private agent(step: 'operations.topics'): TopicAgent | undefined;
  private agent(step: 'operations.writer'): WriterAgent | undefined;
  private agent(step: Step): TopicAgent | undefined {
    if (!this.config.agentFor) return step === 'operations.topics' ? this.config.topicAgent : this.config.writer;
    const agent = this.config.agentFor(step);
    const kinds: string[] = step === 'operations.topics' ? ['claude', 'codex', 'dsh'] : ['claude', 'codex'];
    return agent && kinds.includes(agent.kind) ? { kind: agent.kind as TopicAgent['kind'], bin: agent.bin } : undefined;
  }

  timeZone() { return this.governance.secretaryFeed(this.ownerId, 0, 1).schedule.timeZone; }

  pushSignals(raw: unknown) {
    const { signals } = signalBatch.parse(raw);
    const now = this.now();
    const exists = this.db.prepare('SELECT 1 FROM reading_signals WHERE owner_id=? AND source=? AND external_id=? AND action=?');
    const upsert = this.db.prepare(`INSERT INTO reading_signals(owner_id,source,external_id,action,url,title,text,occurred_at,received_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,source,external_id,action) DO UPDATE SET
      title=coalesce(excluded.title,title),text=coalesce(excluded.text,text)`);
    let received = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of signals) {
        if (!exists.get(this.ownerId, item.source, item.externalId, item.action)) received++;
        upsert.run(this.ownerId, item.source, item.externalId, item.action, item.url, item.title ?? null, item.text ?? null, item.occurredAt, now);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { received, updated: signals.length - received };
  }

  signals(when: string): ReadingSignal[] {
    const timeZone = this.timeZone();
    return this.db.prepare(`SELECT sequence,source,action,url,title,text,occurred_at AS occurredAt FROM reading_signals
      WHERE owner_id=? ORDER BY occurred_at,sequence`).all(this.ownerId)
      .filter(row => localDay(Number(row.occurredAt), timeZone) === when)
      .map(row => ({ ref: 's' + row.sequence, source: String(row.source), action: String(row.action), url: String(row.url),
        title: row.title == null ? null : String(row.title), text: row.text == null ? null : String(row.text), occurredAt: Number(row.occurredAt) }));
  }

  // The most recent complete day with signals that this channel has not proposed topics for yet.
  nextDay(projectId: string): string | undefined {
    const timeZone = this.timeZone();
    const today = localDay(this.now(), timeZone);
    const planned = new Set(this.db.prepare('SELECT day FROM topic_rounds WHERE owner_id=? AND project_id=?')
      .all(this.ownerId, projectId).map(row => String(row.day)));
    const days = this.db.prepare('SELECT occurred_at FROM reading_signals WHERE owner_id=?').all(this.ownerId)
      .map(row => localDay(Number(row.occurred_at), timeZone)).filter(when => when < today && !planned.has(when));
    return days.sort().at(-1);
  }

  setSchedule(projectId: string, time: string | null) {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(this.ownerId, projectId)) return false;
    if (time === null) {
      this.db.prepare("DELETE FROM operations_schedules WHERE owner_id=? AND project_id=? AND job='wechat_topics'").run(this.ownerId, projectId);
      return true;
    }
    const minute = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    this.db.prepare(`INSERT INTO operations_schedules VALUES (?,?,'wechat_topics',?,NULL)
      ON CONFLICT(owner_id,project_id,job) DO UPDATE SET minute=excluded.minute,last_run_day=NULL`).run(this.ownerId, projectId, minute);
    return true;
  }

  overview() {
    return {
      timeZone: this.timeZone(), topicAgent: this.agent('operations.topics')?.kind ?? null,
      writer: this.agent('operations.writer')?.kind ?? null,
      schedules: this.db.prepare(`SELECT project_id AS projectId,job,minute,last_run_day AS lastRunDay FROM operations_schedules
        WHERE owner_id=? ORDER BY project_id`).all(this.ownerId),
      drafts: this.db.prepare(`SELECT project_id AS projectId,directive_id AS directiveId,report_id AS reportId,option_id AS optionId,
        state,directory,started_at AS startedAt,finished_at AS finishedAt,detail FROM operations_drafts WHERE owner_id=?
        ORDER BY started_at DESC LIMIT 20`).all(this.ownerId),
    };
  }

  private report(projectId: string, report: Omit<DepartmentReport, 'reportId' | 'department' | 'projectId' | 'createdAt'>) {
    const reportId = report.factKey + '-' + randomUUID().slice(0, 8);
    return { reportId, ...this.governance.reportFromDepartment(this.ownerId,
      { reportId, department: 'operations', projectId, createdAt: this.now(), ...report }) };
  }

  async topicRound(projectId: string, requested?: string, signal?: AbortSignal) {
    const agent = this.agent('operations.topics');
    if (!agent) return { status: 'unavailable' as const };
    if (this.roundBusy) return { status: 'busy' as const };
    this.roundBusy = true;
    try {
      const when = requested ?? this.nextDay(projectId);
      if (!when) return { status: 'empty' as const };
      const items = this.signals(when);
      if (!items.length) return { status: 'empty' as const, day: when };
      const factKey = 'wechat-topics-' + when;
      const text = await (this.config.runAgent ?? runTopicAgent)(agent, topicPrompt(when, items), signal).catch(() => undefined);
      const parsed = text === undefined ? undefined : parseTopics(text, items);
      if (!parsed) {
        const blocked = this.report(projectId, { factKey, causationId: 'topic-round-' + when, kind: 'blocked', urgency: 'digest',
          summary: `公众号选题 · ${when}：选题 agent 没有给出可用结果，这一天的 ${items.length} 条记录还没出选题。`, evidenceRefs: [] });
        return { status: 'unparsed' as const, day: when, items: items.length, report: blocked };
      }
      const urls = new Map(items.map(item => [item.ref, item.url]));
      const label = agentNames[agent.kind];
      const unread = parsed.unread.length ? `，其中 ${parsed.unread.length} 条没读到正文` : '';
      const now = this.now();
      const recorded = this.report(projectId, {
        factKey, causationId: 'topic-round-' + when, kind: 'decision', urgency: 'now',
        summary: `公众号选题 · ${when}：${label} 读了你当天收录的 ${items.length} 条${unread}，挑了 ${parsed.topics.length} 个方向，选一个就开始写稿。`,
        evidenceRefs: [...new Set(parsed.topics.flatMap(topic => topic.basis))].slice(0, 16),
        decision: {
          options: parsed.topics.map((topic, index) => ({ id: `topic-${index + 1}`, label: topic.title.slice(0, 160),
            cost: `依据 ${topic.basis.length} 条收录`, consequence: topic.angle.slice(0, 1000) })),
          recommendedOptionId: 'topic-1', expiresAt: now + 24 * 3_600_000, safeDefault: 'defer',
        },
      });
      if (recorded.status === 'recorded') {
        this.db.prepare('INSERT INTO topic_rounds VALUES (?,?,?,?,?,?,?)').run(this.ownerId, projectId, recorded.reportId, when, agent.kind,
          JSON.stringify(parsed.topics.map(topic => ({ ...topic, urls: topic.basis.map(ref => urls.get(ref)) }))), now);
      }
      return { status: recorded.status, day: when, items: items.length, topics: parsed.topics, unread: parsed.unread, report: recorded };
    } finally {
      this.roundBusy = false;
    }
  }

  async runDueRounds(signal?: AbortSignal): Promise<boolean> {
    const now = this.now();
    if (now - this.checkedAt < checkIntervalMs) return false;
    this.checkedAt = now;
    if (!this.agent('operations.topics')) return false;
    const timeZone = this.timeZone();
    const today = localDay(now, timeZone);
    const minute = localMinute(now, timeZone);
    const due = this.db.prepare(`SELECT project_id FROM operations_schedules WHERE owner_id=? AND job='wechat_topics'
      AND minute<=? AND (last_run_day IS NULL OR last_run_day<>?)`).all(this.ownerId, minute, today);
    for (const row of due) {
      const projectId = String(row.project_id);
      this.db.prepare("UPDATE operations_schedules SET last_run_day=? WHERE owner_id=? AND project_id=? AND job='wechat_topics'")
        .run(today, this.ownerId, projectId);
      await this.topicRound(projectId, undefined, signal);
    }
    return due.length > 0;
  }

  private nextChoice(): DraftRow | undefined {
    return this.db.prepare(`SELECT d.directive_id,d.project_id,d.payload,r.report_id,r.day,r.topics,p.workspace
      FROM project_directives d JOIN topic_rounds r ON r.owner_id=d.owner_id AND r.report_id=d.source_report_id
      JOIN projects p ON p.owner_id=d.owner_id AND p.id=d.project_id
      WHERE d.owner_id=? AND d.kind='choose' AND NOT EXISTS (SELECT 1 FROM operations_drafts x
        WHERE x.owner_id=d.owner_id AND x.directive_id=d.directive_id)
      ORDER BY d.decided_at LIMIT 1`).get(this.ownerId) as DraftRow | undefined;
  }

  async writeChosenDrafts(signal?: AbortSignal): Promise<boolean> {
    const choice = this.nextChoice();
    if (!choice) return false;
    const optionId = String(JSON.parse(choice.payload).optionId);
    const topics = JSON.parse(choice.topics) as (Topic & { urls: string[] })[];
    const topic = topics[Number(optionId.replace('topic-', '')) - 1];
    const directory = join(choice.workspace, 'drafts', `${choice.day}-${optionId}`);
    const started = this.now();
    this.db.prepare("INSERT INTO operations_drafts VALUES (?,?,?,?,?,'writing',?,?,NULL,NULL)")
      .run(this.ownerId, choice.project_id, choice.directive_id, choice.report_id, optionId, directory, started);
    const finish = (state: 'written' | 'failed', detail: string) => this.db.prepare(`UPDATE operations_drafts SET state=?,finished_at=?,detail=?
      WHERE owner_id=? AND directive_id=?`).run(state, this.now(), detail, this.ownerId, choice.directive_id);
    const factKey = 'wechat-draft-' + choice.directive_id.slice(0, 32);
    const fail = (reason: string) => {
      finish('failed', reason);
      this.report(choice.project_id, { factKey, causationId: choice.directive_id, kind: 'blocked', urgency: 'now',
        summary: `公众号写稿没完成：《${topic?.title ?? optionId}》。${reason}`, evidenceRefs: [choice.directive_id.slice(0, 128)] });
      return true;
    };
    if (!topic) return fail('找不到选定的选题。');
    const writer = this.agent('operations.writer');
    if (!writer) return fail('设置里给写稿选的 agent 在本机找不到可执行文件。');
    try {
      await mkdir(directory, { recursive: true });
      const text = await (this.config.runWriter ?? runWriter)(writer, directory, writerPrompt(topic), signal);
      if (!existsSync(join(directory, 'final.md'))) return fail('写稿 agent 结束了，但没有生成 final.md。');
      const parsed = z.object({ title: z.string().trim().min(1).max(160) }).safeParse(text === undefined ? undefined : jsonObject(text));
      const title = parsed.success ? parsed.data.title : topic.title;
      const html = existsSync(join(directory, 'final.wx.html'));
      finish('written', title);
      this.report(choice.project_id, { factKey, causationId: choice.directive_id, kind: 'result', urgency: 'now',
        summary: `公众号初稿写好了：《${title}》。稿件在 ${join(directory, 'final.md')}${html ? '，排版版是 final.wx.html' : ''}。还没有发布。`,
        evidenceRefs: [choice.directive_id.slice(0, 128)] });
      return true;
    } catch (error) {
      if (signal?.aborted) {
        this.db.prepare('DELETE FROM operations_drafts WHERE owner_id=? AND directive_id=?').run(this.ownerId, choice.directive_id);
        throw error;
      }
      return fail('写稿 agent 出错：' + String((error as Error).message ?? error).slice(0, 300));
    }
  }
}
