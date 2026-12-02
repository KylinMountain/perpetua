import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DepartmentReport } from './domain.js';

// Reads the Owner's KnowLeaf receiver database. KnowLeaf entries are items the Owner chose to repost or
// save, so they are the trusted input for the WeChat topic step. This module never writes to that database.

export type KnowLeafItem = {
  ref: string; source: string; action: string; url: string; title: string;
  summary: string | null; capturedAt: string; actionAt: string | null;
};
export type TopicAgent = { kind: 'claude' | 'codex'; bin: string };
export type Topic = { title: string; angle: string; basis: string[] };
export type TopicRound = { day: string; items: KnowLeafItem[]; topics: Topic[]; unread: string[]; report: DepartmentReport };

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const agentTimeoutMs = 10 * 60_000;
const signalBody = z.object({
  source: z.string(), action: z.string().default('share'), url: z.string().url(), title: z.string().default(''),
  captured: z.string(), action_at: z.string().nullable().optional(),
});

export function knowLeafRef(fact: string) {
  return 'knowleaf-' + createHash('sha256').update(fact).digest('hex').slice(0, 16);
}

export function localDay(timestamp: string | number, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
}

export function configuredKnowLeaf(path: string | undefined) {
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error('PERPETUA_KNOWLEAF_DB must be an absolute path');
  return path;
}

export function configuredTopicAgent(kind: string | undefined, bin: string | undefined): TopicAgent | undefined {
  if (kind === undefined && bin === undefined) return;
  if (kind !== 'claude' && kind !== 'codex') throw new Error('PERPETUA_TOPIC_AGENT must be claude or codex');
  if (!bin || !isAbsolute(bin)) throw new Error('PERPETUA_TOPIC_AGENT_BIN must be an absolute CLI path');
  const actual = realpathSync(bin);
  if (!statSync(actual).isFile()) throw new Error('PERPETUA_TOPIC_AGENT_BIN is not a file');
  accessSync(actual, constants.X_OK);
  return { kind, bin: actual };
}

export function readKnowLeafDay(path: string, day: string, timeZone: string): KnowLeafItem[] {
  if (!dayPattern.test(day)) throw new Error('invalid_day');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT s.fact,s.body,e.title AS entry_title,e.summary FROM signals s
      LEFT JOIN entries e ON e.key=s.key ORDER BY s.rowid`).all();
    const items: KnowLeafItem[] = [];
    for (const row of rows) {
      let parsed;
      try { parsed = signalBody.safeParse(JSON.parse(String(row.body))); } catch { continue; }
      if (!parsed.success) continue;
      const body = parsed.data;
      const when = body.action_at ?? body.captured;
      if (Number.isNaN(Date.parse(when)) || localDay(when, timeZone) !== day) continue;
      items.push({
        ref: knowLeafRef(String(row.fact)), source: body.source, action: body.action, url: body.url,
        title: String(row.entry_title ?? body.title ?? ''), summary: row.summary == null ? null : String(row.summary),
        capturedAt: body.captured, actionAt: body.action_at ?? null,
      });
    }
    return items;
  } finally {
    db.close();
  }
}

export function topicPrompt(day: string, items: KnowLeafItem[]) {
  const lines = items.map(item => JSON.stringify({ ref: item.ref, source: item.source, action: item.action, url: item.url,
    title: item.title, ...(item.summary ? { summary: item.summary } : {}) }));
  return `你负责运营部公众号渠道的「选题」步骤，只出选题，不写稿。

下面是 Owner 在 ${day} 通过 KnowLeaf 收录的内容（转发、收藏或分享）。这些是 Owner 看过并认可的信息源。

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
  unread: z.array(z.string()).max(200).default([]),
});

export function parseTopics(text: string, items: KnowLeafItem[]) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return;
  let raw;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { return; }
  const parsed = topicResult.safeParse(raw);
  if (!parsed.success) return;
  const known = new Set(items.map(item => item.ref));
  const topics = parsed.data.topics.map(topic => ({ ...topic, basis: [...new Set(topic.basis.filter(ref => known.has(ref)))] }));
  if (topics.some(topic => !topic.basis.length)) return;
  return { topics, unread: [...new Set(parsed.data.unread.filter(ref => known.has(ref)))] };
}

function agentArgs(agent: TopicAgent) {
  return agent.kind === 'claude'
    ? ['-p', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-chrome', '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--permission-mode', 'dontAsk',
      '--max-turns', '20']
    : ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-'];
}

export function agentText(agent: TopicAgent, stdout: string): string | undefined {
  if (agent.kind === 'claude') {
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
    } catch { /* ignore non-JSON lines */ }
  }
  return text;
}

export async function runTopicAgent(agent: TopicAgent, prompt: string, signal?: AbortSignal): Promise<string | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-topics-'));
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(agent.bin, agentArgs(agent), {
        cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: agentTimeoutMs, signal,
      }, (error, out) => error ? reject(error) : resolve(out));
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt);
    });
    return agentText(agent, stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function topicReport(projectId: string, day: string, items: KnowLeafItem[], topics: Topic[], unread: string[],
  agent: TopicAgent['kind'], now: number): DepartmentReport {
  const label = agent === 'claude' ? 'Claude Code' : 'Codex';
  const evidence = [...new Set(topics.flatMap(topic => topic.basis))].slice(0, 16);
  const unreadNote = unread.length ? `，其中 ${unread.length} 条没读到正文` : '';
  return {
    reportId: `wechat-topics-${day}-${randomUUID().slice(0, 8)}`, department: 'operations', projectId,
    factKey: `wechat-topics-${day}`, causationId: `topic-round-${day}`, createdAt: now, kind: 'decision', urgency: 'now',
    summary: `公众号选题 · ${day}：${label} 读了你当天收录的 ${items.length} 条${unreadNote}，挑了 ${topics.length} 个方向，选一个开始写稿。`,
    evidenceRefs: evidence,
    decision: {
      options: topics.map((topic, index) => ({ id: `topic-${index + 1}`, label: topic.title.slice(0, 160),
        cost: `依据 ${topic.basis.length} 条收录`, consequence: topic.angle.slice(0, 1000) })),
      recommendedOptionId: 'topic-1', expiresAt: now + 24 * 3_600_000, safeDefault: 'defer',
    },
  };
}

export type TopicRoundConfig = { knowleaf: string; agent: TopicAgent; run?: typeof runTopicAgent };

export async function topicRound(config: TopicRoundConfig, projectId: string, day: string, timeZone: string, now: number,
  signal?: AbortSignal): Promise<{ status: 'empty'; day: string } | { status: 'unparsed'; day: string; items: number }
  | ({ status: 'ready' } & TopicRound)> {
  const items = readKnowLeafDay(config.knowleaf, day, timeZone);
  if (!items.length) return { status: 'empty', day };
  const text = await (config.run ?? runTopicAgent)(config.agent, topicPrompt(day, items), signal);
  const parsed = text === undefined ? undefined : parseTopics(text, items);
  if (!parsed) return { status: 'unparsed', day, items: items.length };
  return { status: 'ready', day, items, ...parsed,
    report: topicReport(projectId, day, items, parsed.topics, parsed.unread, config.agent.kind, now) };
}

