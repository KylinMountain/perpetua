import { ArticleFollowup } from './article-followup.js';
import { departmentCall, type RecordUsage, type CheckQuota } from './resource-budget.js';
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
import { draftDigest, runPublication, type PublishRun } from './wechat-publish.js';

// The operations department's WeChat channel: reading signals are pushed in by collectors such as KnowLeaf,
// a daily schedule turns one day of signals into topic options for the Owner, and an Owner's choice starts a
// draft written by the Owner's own Claude Code or Codex with the WeChat writing skill. Nothing here publishes.
// Which agent runs each step is the Owner's choice in settings (see agents.ts).

export type TopicAgent = { kind: 'claude' | 'codex' | 'dsh'; bin: string };
export type WriterAgent = TopicAgent;
type Step = 'operations.topics' | 'operations.writer';
export type ReadingSignal = { ref: string; source: string; action: string; url: string; title: string | null;
  text: string | null; occurredAt: number };
export type Topic = { title: string; angle: string; basis: string[] };
type AgentRun = (agent: TopicAgent, prompt: string, signal?: AbortSignal, record?: RecordUsage) => Promise<string | undefined>;
type WriterRun = (writer: WriterAgent, directory: string, prompt: string, signal?: AbortSignal, record?: RecordUsage) => Promise<string | undefined>;
export type OperationsConfig = { checkQuota?: CheckQuota; topicAgent?: TopicAgent; writer?: WriterAgent; runAgent?: AgentRun; runWriter?: WriterRun; runPublish?: PublishRun;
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
export const publishHostRequest = z.strictObject({ projectId: id, host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).nullable() });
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

export function jsonObject(text: string) {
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

function runCli(bin: string, args: string[], cwd: string, input: string, timeout: number, signal?: AbortSignal, record?: RecordUsage) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(bin, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout, signal },
      (error, stdout) => { record?.(stdout); if (error) reject(error); else resolve(stdout); });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

const runTopicAgent: AgentRun = async (agent, prompt, signal, record) => {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-topics-'));
  const patch = join(cwd, 'dsh-credentials.patch.yml');
  if (agent.kind === 'dsh') await writeFile(patch, dshCredentialsPatch, { mode: 0o600 });
  const args = agent.kind === 'dsh' ? dshHeadlessArgs(patch) : agent.kind === 'claude'
    ? ['-p', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-chrome', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--permission-mode', 'dontAsk',
      '--max-turns', '20']
    : ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-'];
  try {
    return agentText(agent.kind, await runCli(agent.bin, args, cwd, prompt, topicTimeoutMs, signal, record));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

// The writer runs the Owner's own Claude Code, Codex or DSH, all of which read the Owner's skills from
// ~/.agents/skills. The draft directory is its working directory; the prompt forbids publishing.
const runWriter: WriterRun = async (writer, directory, prompt, signal, record) => {
  if (writer.kind !== 'dsh') return agentText(writer.kind, await runCli(writer.bin, writerArgs(writer.kind, directory), directory, prompt,
    writerTimeoutMs, signal, record));
  const scratch = await mkdtemp(join(tmpdir(), 'perpetua-writer-'));
  try {
    const patch = join(scratch, 'dsh-credentials.patch.yml');
    await writeFile(patch, dshCredentialsPatch, { mode: 0o600 });
    return agentText('dsh', await runCli(writer.bin, dshHeadlessArgs(patch), directory, prompt, writerTimeoutMs, signal, record));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

function writerArgs(kind: 'claude' | 'codex', directory: string) {
  return kind === 'claude' ? [
    '-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'dontAsk', '--allowedTools',
    'Skill,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Bash,mcp__chrome-devtools', '--max-turns', '200',
  ] : ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
    '-C', directory, '-'];
}

const agentNames = { claude: 'Claude Code', codex: 'Codex', dsh: 'DSH' };

export function writerPrompt(topic: { title: string; angle: string; urls: string[] }) {
  return `你是运营部公众号渠道的「写稿」步骤。Owner 已经选定下面的选题，请使用 wechat-news-writer skill 写一篇公众号文章。

选题：${topic.title}
角度：${topic.angle}
依据（Owner 转发或收藏的原始内容）：
${topic.urls.map(url => '- ' + url).join('\n')}

要求：
- 当前目录就是本篇的工作区，所有产物都写在这里（sources/、shots/、notes.md、draft.md、final.md）。
- 正文约 3000 字，通常 2700～3300 字，标题、图注和来源列表另计。围绕这篇材料里最值得讲清的一件事写，背景放到读者用得上时再讲。证据讲完可以收笔，删去重复的导语、章末总结和例行升华。
- 写到 final.md 定稿，核对正文长度，并按 skill 的说明生成 final.wx.html。
- 不要发布，不要推送到公众号，不要修改当前目录以外的文件。
- 读不到的信源如实写明，不得编造事实。
- 最后只输出一个 JSON 对象：{"title":"文章标题"}`;
}

type DraftRow = { directive_id: string; project_id: string; payload: string; report_id: string; day: string; topics: string; workspace: string };

export class Operations {
  readonly followup: ArticleFollowup;
  private roundBusy = false;
  private checkedAt = 0;
  private retryReceiptReportAt = 0;

  constructor(private readonly db: DatabaseSync, private readonly governance: Governance, private readonly ownerId: string,
    private readonly config: OperationsConfig = {}) {
    this.followup = new ArticleFollowup(db, ownerId, governance, () => this.now());
    const incomplete = db.prepare("SELECT * FROM operations_drafts WHERE owner_id=? AND state='writing'").all(ownerId);
    for (const row of incomplete) {
      this.report(String(row.project_id), { kind: 'blocked', urgency: 'now', factKey: ('interrupted-' + row.directive_id).slice(0, 96),
        causationId: String(row.directive_id), evidenceRefs: [String(row.directive_id)],
        summary: '写稿中断，请核对目录 ' + row.directory + '。可用 retry-draft 另起目录重写，已有文件会保留。' });
      db.prepare("UPDATE operations_drafts SET state='failed',detail='interrupted' WHERE owner_id=? AND directive_id=?")
        .run(ownerId, row.directive_id);
    }
    // A publish cut short by a restart may or may not have reached the draft box; never retry it blindly.
    const interrupted = db.prepare(`SELECT p.draft_id,p.project_id,p.host,d.detail AS title FROM operations_publications p
      JOIN operations_drafts d ON d.owner_id=p.owner_id AND d.directive_id=p.draft_id
      WHERE p.owner_id=? AND p.state='publishing'`).all(ownerId) as Record<string, string | null>[];
    for (const row of interrupted) {
      this.askToRetry(String(row.draft_id), String(row.project_id), row.title || '未命名稿件', row.host,
        '服务重启时发布被打断，公众号草稿箱里可能已经有这篇，请先去后台确认再决定是否重推。', 'publish-interrupted-' + row.draft_id);
    }
  }

  // A failed publish goes back to the Owner as a new decision, so a transient failure (host down, no host chosen yet)
  // never strands the draft. Each attempt changes the summary, so the secretary never folds it into the last one.
  private askToRetry(draftId: string, projectId: string, title: string, host: string | null, reason: string, causationId: string) {
    const attempts = Number(this.db.prepare('SELECT attempts FROM operations_publications WHERE owner_id=? AND draft_id=?')
      .get(this.ownerId, draftId)?.attempts ?? 0) + 1;
    const where = this.publishHost(projectId);
    const recorded = this.report(projectId, { factKey: 'wechat-publish-' + draftId.slice(0, 32), causationId: causationId.slice(0, 128),
      kind: 'decision', urgency: 'now', evidenceRefs: [draftId.slice(0, 128)],
      summary: `《${title}》第 ${attempts} 次推送公众号草稿箱没成功：${reason} 要重新推送吗？`,
      decision: {
        options: [
          { id: 'publish', label: '重新推送', cost: where ? `经 ${where.label} 上传` : '先在设置里选发布主机',
            consequence: '只进草稿箱，不群发。' },
          { id: 'hold', label: '先不发', cost: '无', consequence: '稿件留在本地目录，不上传。' },
        ],
        recommendedOptionId: 'publish', expiresAt: this.now() + 3 * 86_400_000, safeDefault: 'defer',
      } });
    const waiting = recorded.status === 'recorded';
    this.db.prepare(`UPDATE operations_publications SET state=?,report_id=CASE WHEN ? THEN ? ELSE report_id END,host=?,
      finished_at=?,detail=?,attempts=? WHERE owner_id=? AND draft_id=?`)
      .run(waiting ? 'waiting' : 'failed', waiting ? 1 : 0, recorded.reportId, host, this.now(), reason, attempts, this.ownerId, draftId);
  }

  retryDraft(directiveId: string) {
    return Boolean(this.db.prepare("DELETE FROM operations_drafts WHERE owner_id=? AND directive_id=? AND state='failed' AND detail='interrupted'")
      .run(this.ownerId, directiveId).changes);
  }

  private saveApproval(reportId: string, digest: string, host: string | null) {
    this.db.prepare('INSERT OR REPLACE INTO draft_approvals VALUES (?,?,?,?)').run(this.ownerId, reportId, digest, host);
  }

  private now() { return (this.config.now ?? Date.now)(); }

  private agent(step: Step): TopicAgent | undefined {
    if (!this.config.agentFor) return step === 'operations.topics' ? this.config.topicAgent : this.config.writer;
    const agent = this.config.agentFor(step);
    return agent && ['claude', 'codex', 'dsh'].includes(agent.kind) ? { kind: agent.kind as TopicAgent['kind'], bin: agent.bin } : undefined;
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
      reviews: this.followup.reviews(),
      calls: this.db.prepare('SELECT project_id,role,agent,state,started_at,usage FROM department_calls WHERE owner_id=? ORDER BY rowid DESC LIMIT 50').all(this.ownerId),
      timeZone: this.timeZone(), topicAgent: this.agent('operations.topics')?.kind ?? null,
      writer: this.agent('operations.writer')?.kind ?? null,
      schedules: this.db.prepare(`SELECT project_id AS projectId,job,minute,last_run_day AS lastRunDay FROM operations_schedules
        WHERE owner_id=? ORDER BY project_id`).all(this.ownerId),
      drafts: this.db.prepare(`SELECT project_id AS projectId,directive_id AS directiveId,report_id AS reportId,option_id AS optionId,
        state,directory,started_at AS startedAt,finished_at AS finishedAt,detail FROM operations_drafts WHERE owner_id=?
        ORDER BY started_at DESC LIMIT 20`).all(this.ownerId),
      publishHosts: this.db.prepare(`SELECT project_id AS projectId,host FROM operations_publish_hosts WHERE owner_id=?
        ORDER BY project_id`).all(this.ownerId),
      publications: this.db.prepare(`SELECT draft_id AS draftId,project_id AS projectId,report_id AS reportId,state,host,media_id AS mediaId,
        created_at AS createdAt,finished_at AS finishedAt,detail FROM operations_publications WHERE owner_id=?
        ORDER BY created_at DESC,rowid DESC LIMIT 20`).all(this.ownerId),
    };
  }

  setPublishHost(projectId: string, host: string | null): 'ok' | 'project_not_found' | 'host_not_found' {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(this.ownerId, projectId)) return 'project_not_found';
    if (host === null) {
      this.db.prepare('DELETE FROM operations_publish_hosts WHERE owner_id=? AND project_id=?').run(this.ownerId, projectId);
      return 'ok';
    }
    if (!this.db.prepare('SELECT 1 FROM hosts WHERE owner_id=? AND alias=?').get(this.ownerId, host)) return 'host_not_found';
    this.db.prepare(`INSERT INTO operations_publish_hosts VALUES (?,?,?,?)
      ON CONFLICT(owner_id,project_id) DO UPDATE SET host=excluded.host,updated_at=excluded.updated_at`).run(this.ownerId, projectId, host, this.now());
    return 'ok';
  }

  private publishHost(projectId: string) {
    const row = this.db.prepare(`SELECT p.host,COALESCE(h.label,p.host) AS label FROM operations_publish_hosts p
      JOIN hosts h ON h.owner_id=p.owner_id AND h.alias=p.host WHERE p.owner_id=? AND p.project_id=?`).get(this.ownerId, projectId);
    return row ? { alias: String(row.host), label: String(row.label) } : undefined;
  }

  // Runs the Owner's answer to a "push to the draft box?" decision: hold it, or publish it on the project's publish host.
  async publishApproved(signal?: AbortSignal): Promise<boolean> {
    if (this.deliverUploadReceipt()) return true;
    const row = this.db.prepare(`SELECT p.draft_id,p.project_id,p.report_id,d.directory,d.detail AS title,x.directive_id,x.payload
      FROM operations_publications p JOIN operations_drafts d ON d.owner_id=p.owner_id AND d.directive_id=p.draft_id
      JOIN project_directives x ON x.owner_id=p.owner_id AND x.kind='choose' AND x.source_report_id=p.report_id
      JOIN projects project ON project.owner_id=p.owner_id AND project.id=p.project_id
      LEFT JOIN project_department dept ON dept.owner_id=p.owner_id AND dept.project_id=p.project_id
      WHERE p.owner_id=? AND p.state='waiting' AND project.state!='paused' AND dept.stopped_at IS NULL
        AND coalesce(dept.department,'operations')='operations' ORDER BY x.decided_at LIMIT 1`).get(this.ownerId) as Record<string, string> | undefined;
    if (!row) return false;
    const finish = (state: 'published' | 'held', detail: string, host: string | null, mediaId: string | null = null) =>
      this.db.prepare(`UPDATE operations_publications SET state=?,host=?,media_id=?,finished_at=?,detail=? WHERE owner_id=? AND draft_id=?`)
        .run(state, host, mediaId, this.now(), detail, this.ownerId, row.draft_id);
    const title = row.title || '未命名稿件';
    if (String(JSON.parse(row.payload).optionId) !== 'publish') {
      finish('held', '你选了先不发。', null);
      return true;
    }
    const approval = this.db.prepare('SELECT digest,host FROM draft_approvals WHERE owner_id=? AND report_id=?').get(this.ownerId, row.report_id);
    const fail = (reason: string, host: string | null, digest?: string) => this.governance.departmentTransaction(() => {
      this.askToRetry(row.draft_id, row.project_id, title, host, reason, row.directive_id);
      const next = this.db.prepare('SELECT report_id FROM operations_publications WHERE owner_id=? AND draft_id=?').get(this.ownerId, row.draft_id);
      if (next && digest) this.saveApproval(String(next.report_id), digest, host);
      return true;
    });
    const host = this.publishHost(row.project_id);
    if (!host) return fail('设置里还没给这个项目选公众号发布主机。', null);
    let digest: string;
    try { digest = await draftDigest(row.directory, title); }
    catch (error) { return fail(String(error), host.alias); }
    if (approval?.digest !== digest || approval.host !== host.alias) return fail('稿件版本或发布主机已变化，请核对新版 ' + digest.slice(0, 12), host.alias, digest);
    const stillAuthorized = () => this.publishHost(row.project_id)?.alias === host.alias && Boolean(this.db.prepare(`SELECT 1
      FROM projects p JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.id=? AND p.state!='paused' AND d.department='operations' AND d.stopped_at IS NULL`).get(this.ownerId,row.project_id));
    if (!stillAuthorized()) return true;
    const claim = this.db.prepare("UPDATE operations_publications SET state='publishing',host=? WHERE owner_id=? AND draft_id=? AND state='waiting' AND report_id=?")
      .run(host.alias, this.ownerId, row.draft_id, row.report_id);
    if (!claim.changes) return false;
    let result: Awaited<ReturnType<PublishRun>>;
    try {
      const id = row.draft_id.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 80);
      result = await (this.config.runPublish ?? runPublication)(host.alias, row.directory, { title, digest, stillAuthorized }, id, signal);
    } catch (error) {
      if (signal?.aborted) {
        // Leave publishing in place for restart reconciliation; the remote outcome is unknown.
        throw error;
      }
      return fail(String((error as Error).message ?? error).slice(0, 300), host.alias, digest);
    }
    // Once the remote receipt exists, only report delivery is retryable.
    finish('published', `已进草稿箱，上传了 ${result.images} 张图片。`, host.alias, result.mediaId);
    this.deliverUploadReceipt();
    return true;
  }

  private deliverUploadReceipt() {
    if (this.now() < this.retryReceiptReportAt) return false;
    try {
      return this.reportKnownUpload();
    } catch (error) {
      // A retained media ID lets the next pass retry this local delivery without another upload.
      this.retryReceiptReportAt = this.now() + 60_000;
      console.error('Could not deliver WeChat upload receipt:', (error as Error).message);
      return false;
    }
  }

  private reportKnownUpload() {
    const row = this.db.prepare(`SELECT p.project_id,p.draft_id,p.detail,p.host,d.detail AS title,x.directive_id,
        coalesce(h.label,p.host) AS label
      FROM operations_publications p JOIN operations_drafts d ON d.owner_id=p.owner_id AND d.directive_id=p.draft_id
      JOIN project_directives x ON x.owner_id=p.owner_id AND x.kind='choose' AND x.source_report_id=p.report_id
      JOIN project_department dept ON dept.owner_id=p.owner_id AND dept.project_id=p.project_id
      LEFT JOIN hosts h ON h.owner_id=p.owner_id AND h.alias=p.host
      WHERE p.owner_id=? AND p.state='published' AND dept.department='operations' AND dept.stopped_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM department_reports r WHERE r.owner_id=p.owner_id AND r.project_id=p.project_id
        AND r.department='operations' AND json_extract(r.body,'$.kind')='result'
        AND json_extract(r.body,'$.causationId')=x.directive_id)
      ORDER BY p.finished_at LIMIT 1`).get(this.ownerId) as Record<string,string> | undefined;
    if (!row) return false;
    const recorded = this.report(row.project_id, { factKey:'wechat-publish-' + row.draft_id.slice(0,32),
      causationId:row.directive_id, kind:'result', urgency:'now', evidenceRefs:[row.directive_id],
      summary:`《${row.title}》已推到公众号草稿箱（经 ${row.label}，${row.detail.replace(/^已进草稿箱，上传了 /,'上传 ').replace(/。$/,'')}）。去公众号后台的草稿箱预览，确认后再群发。` });
    return recorded.status === 'recorded';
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
      const reviews = this.followup.reviews(projectId).filter(review => review.state !== 'pending').slice(0, 3);
      const prompt = topicPrompt(when, items) + (reviews.length ? '\n上次同项目文章的实测复盘如下。低于基线时至少一个选题只调整建议的一个因素，并在 angle 说明，未知原因不要补全。\n'
        + JSON.stringify(reviews.map(({ evidence, ...review }) => review)) : '');
      let failure = '';
      const text = await departmentCall(this.db, this.ownerId, projectId, 'operations.topics', agent.kind, this.config.checkQuota,
        record => (this.config.runAgent ?? runTopicAgent)(agent, prompt, signal, record), () => this.now())
        .catch(error => { failure = String(error.message ?? error).slice(0, 180); return undefined; });
      const parsed = text === undefined ? undefined : parseTopics(text, items);
      if (!parsed) {
        const blocked = this.report(projectId, { factKey, causationId: 'topic-round-' + when, kind: 'blocked', urgency: 'digest',
          summary: `公众号选题 · ${when}：${failure || '选题 agent 没有给出可用结果'}，这一天的 ${items.length} 条记录还没出选题。`, evidenceRefs: [] });
        return { status: 'unparsed' as const, day: when, items: items.length, report: blocked };
      }
      const urls = new Map(items.map(item => [item.ref, item.url]));
      const label = agentNames[agent.kind];
      const unread = parsed.unread.length ? `，其中 ${parsed.unread.length} 条没读到正文` : '';
      const now = this.now();
      const recorded = this.report(projectId, {
        factKey, causationId: 'topic-round-' + when, kind: 'decision', urgency: 'now',
        summary: `公众号选题 · ${when}：${label} 读了你当天收录的 ${items.length} 条${unread}，挑了 ${parsed.topics.length} 个方向，选一个就开始写稿。`,
        evidenceRefs: [...new Set([...reviews.map(r => r.draftId), ...parsed.topics.flatMap(topic => topic.basis)])].slice(0, 16),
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
    const prefix = join(choice.workspace, 'drafts', `${choice.day}-${optionId}`);
    const directory = existsSync(prefix) ? prefix + '-' + randomUUID() : prefix;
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
      const text = await departmentCall(this.db, this.ownerId, choice.project_id, 'operations.writer', writer.kind, this.config.checkQuota,
        record => (this.config.runWriter ?? runWriter)(writer, directory, writerPrompt(topic), signal, record), () => this.now());
      if (!existsSync(join(directory, 'final.md')) || !statSync(join(directory, 'final.md')).size) return fail('写稿 agent 结束了，但没有生成 final.md。');
      const parsed = z.object({ title: z.string().trim().min(1).max(160) }).safeParse(text === undefined ? undefined : jsonObject(text));
      const title = parsed.success ? parsed.data.title : topic.title;
      const html = existsSync(join(directory, 'final.wx.html'));
      const where = `稿件在 ${join(directory, 'final.md')}${html ? '，排版版是 final.wx.html' : ''}`;
      if (!html) {
        finish('written', title);
        this.report(choice.project_id, { factKey, causationId: choice.directive_id, kind: 'result', urgency: 'now',
          summary: `公众号初稿写好了：《${title}》。${where}。没有排版版，暂时推不到草稿箱。`, evidenceRefs: [choice.directive_id.slice(0, 128)] });
        return true;
      }
      let digest: string;
      try { digest = await draftDigest(directory, title); }
      catch (error) {
        // The draft itself is written; only its layout cannot be staged for the draft box.
        finish('written', title);
        this.report(choice.project_id, { factKey, causationId: choice.directive_id, kind: 'result', urgency: 'now',
          summary: `公众号初稿写好了：《${title}》。${where}。排版版暂时推不到草稿箱：${String((error as Error).message ?? error).slice(0, 200)}`,
          evidenceRefs: [choice.directive_id.slice(0, 128)] });
        return true;
      }
      const host = this.publishHost(choice.project_id);
      this.governance.departmentTransaction(() => {
        finish('written', title);
        const recorded = this.report(choice.project_id, { factKey, causationId: choice.directive_id, kind: 'decision', urgency: 'now',
          summary: `公众号初稿写好了：《${title}》。${where}。版本 ${digest.slice(0, 12)}。要推到公众号草稿箱吗？`, evidenceRefs: [choice.directive_id.slice(0, 128)],
          decision: {
            options: [
              { id: 'publish', label: '推到公众号草稿箱', cost: host ? `经 ${host.label} 上传` : '先在设置里选发布主机',
                consequence: '只进草稿箱，不群发。你在公众号后台预览确认后再群发。' },
              { id: 'hold', label: '先不发', cost: '无', consequence: '稿件留在本地目录，不上传。' },
            ],
            recommendedOptionId: 'publish', expiresAt: this.now() + 3 * 86_400_000, safeDefault: 'defer',
          } });
        if (recorded.status === 'recorded') {
          this.saveApproval(recorded.reportId, digest, host?.alias ?? null);
          this.db.prepare("INSERT INTO operations_publications VALUES (?,?,?,?,'waiting',NULL,NULL,?,NULL,NULL,0)")
            .run(this.ownerId, choice.directive_id, choice.project_id, recorded.reportId, this.now());
        }
      });
      return true;
    } catch (error) {
      if (signal?.aborted) {
        // Startup reconciles this partial directory before offering a retry.
        throw error;
      }
      return fail('写稿 agent 出错：' + String((error as Error).message ?? error).slice(0, 300));
    }
  }
}
