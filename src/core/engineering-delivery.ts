import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { departmentCall, type CheckQuota, type RecordUsage } from './resource-budget.js';
import type { Governance } from './governance.js';
import type { Agent } from './agents.js';
import { codexTextArgs } from './codex-text.js';
import { codexEnvironment } from './codex-quota.js';
import { agentText, jsonObject } from './operations.js';

const exec = promisify(execFile);
const relative = z.string().min(1).max(240).refine(s => s.split('/').every(part => /^[\w][\w.-]*$/.test(part)));
export const engineeringScope = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(500),
  files: z.array(relative).min(1).max(12), check: relative }).refine(s => !s.files.map(path => path.toLowerCase()).includes(s.check.toLowerCase()))
  .refine(s => s.goal.length + s.check.length + s.files.join('、').length <= 860, '授权范围太长，无法在确认卡上完整显示');
type Scope = z.infer<typeof engineeringScope>;
// Finished copies stay this long for review; a copy no job refers to (left by a crash) is removed after a day.
const keepMs = 14 * 86_400_000;
const orphanMs = 86_400_000;
const pruneEveryMs = 3_600_000;
type Job = { owner_id: string; project_id: string; report_id: string; project_version: number; goal: string; state: string;
  directory: string | null; base: string | null; evidence: string | null; round: number };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = async (cwd: string, args: string[]) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
  { env: gitEnv, timeout: 60_000, maxBuffer: 5_000_000 })).stdout;

async function scopedFile(root: string, name: string) {
  const path = join(root, name);
  if (!(await lstat(path)).isFile() || await realpath(path) !== path) throw new Error('仅允许普通文件：' + name);
  return path;
}

// The agent returns data. Only the controller can write the approved files or launch the frozen acceptance test.
async function propose(agent: Agent, prompt: string, cwd: string, signal: AbortSignal | undefined, receipt: RecordUsage) {
  if (agent.kind !== 'codex' && agent.kind !== 'claude') throw new Error('研发文本改动目前支持 Codex 和 Claude');
  const args = agent.kind === 'claude'
    ? ['-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--disable-slash-commands', '--no-chrome', '--max-turns', '1', '--output-format', 'json']
    : codexTextArgs;
  const env = codexEnvironment();
  if (agent.kind === 'claude' && process.env.ANTHROPIC_API_KEY) Object.assign(env, { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY });
  const child = exec(agent.bin, args, { cwd, env, signal, timeout: 600_000, maxBuffer: 2_000_000 });
  child.child.stdin?.on('error', () => {});
  child.child.stdin?.end(prompt);
  const { stdout } = await child;
  receipt(stdout);
  return agentText(agent.kind, stdout);
}

async function verify(root: string, check: string, signal?: AbortSignal) {
  await scopedFile(root, check);
  const executable = await realpath(process.execPath);
  // No child processes, addons, worker threads or writes are granted to project JavaScript.
  const args = ['--test-reporter=tap', '--permission', '--allow-fs-read=' + root, '--test', '--test-isolation=none', check];
  const env = { PATH: dirname(executable), HOME: root, LANG: 'C' };
  let command: string, argv: string[];
  if (process.platform === 'darwin') {
    command = '/usr/bin/sandbox-exec';
    const profile = `(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read-data)
      (allow file-read-data (subpath ${JSON.stringify(root)}) (literal ${JSON.stringify(executable)})
        (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/"))
      (deny file-read-data (subpath ${JSON.stringify(join(root,'.git'))}))
      (deny process-fork)(deny process-exec)(allow process-exec (literal ${JSON.stringify(executable)}))
      (allow file-write* (literal "/dev/null"))`;
    argv = ['-p', profile, executable, ...args];
  } else if (process.platform === 'linux') {
    command = '/usr/bin/bwrap';
    if (!await access(command, constants.X_OK).then(() => true, () => false))
      throw new Error('Linux 上的受控验收需要 bubblewrap（/usr/bin/bwrap），请先安装');
    argv = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr',
      '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', executable, '/node',
      '--dev', '/dev', '--proc', '/proc', '--ro-bind', root, '/workspace', '--tmpfs', '/workspace/.git',
      '--chdir', '/workspace', '--', '/node', ...args.map(arg => arg === '--allow-fs-read=' + root ? '--allow-fs-read=/workspace' : arg)];
  } else throw new Error('当前平台尚无受控验收环境');
  try {
    const { stdout } = await exec(command, argv, { cwd: root, env, signal, timeout: 60_000, maxBuffer: 1_000_000 });
    if (!/^# pass [1-9]\d*$/m.test(stdout)) throw new Error('验收文件没有执行通过的测试');
    return { passed: true, output: stdout.slice(-2500) };
  } catch (e) {
    const error = e as Error & { code?: number; stdout?: string; stderr?: string };
    if (typeof error.code !== 'number' || !/^# fail [1-9]\d*$/m.test(error.stdout ?? '')) throw e;
    return { passed: false, output: (error.stdout + (error.stderr ?? '')).slice(-2500) };
  }
}

export class EngineeringDelivery {
  constructor(private db: DatabaseSync, private governance: Governance, private owner: string, private root: string,
    private agent: () => Agent | undefined, private checkQuota?: CheckQuota,
    private generate: typeof propose = propose, private test: typeof verify = verify, private now: () => number = Date.now) {
    db.prepare("UPDATE engineering_delivery SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
  }

  async revision(workspace: string) {
    const base = (await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('无法确定基准提交');
    return base;
  }

  async setup(raw: unknown) {
    const scope = engineeringScope.parse(raw);
    const project = this.db.prepare("SELECT workspace,version FROM projects WHERE owner_id=? AND id=? AND state='active'")
      .get(this.owner,scope.projectId);
    if (!project) return false;
    const base = await this.revision(String(project.workspace));
    return this.governance.departmentTransaction(() => {
      if (!this.db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND version=? AND state='active'")
        .get(this.owner,scope.projectId,project.version)) return false;
      return this.configure(scope,base);
    });
  }

  private configure(scope: Scope, base: string) {
    const active = this.db.prepare(`SELECT 1 FROM engineering_delivery j JOIN department_reports r
      ON r.owner_id=j.owner_id AND r.report_id=j.report_id WHERE j.owner_id=? AND j.project_id=? AND j.base=?
      AND j.goal=? AND (j.state IN ('queued','running','verify','interrupted') OR (j.state='offered' AND r.superseded_at IS NULL
      AND json_extract(r.body,'$.decision.expiresAt')>? AND NOT EXISTS (SELECT 1 FROM project_directives x
        WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id AND json_extract(x.payload,'$.optionId')!='continue')))`)
      .get(this.owner,scope.projectId,base,JSON.stringify(scope),Date.now());
    if (active && JSON.stringify(this.spec(scope.projectId)) === JSON.stringify(scope)) return true;
    this.db.prepare('INSERT INTO engineering_scopes VALUES (?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET spec=excluded.spec')
      .run(this.owner, scope.projectId, JSON.stringify(scope));
    const reportId = 'scope-' + randomUUID();
    const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: scope.projectId, department: 'engineering',
      kind: 'decision', factKey: 'engineering-scope', causationId: reportId, evidenceRefs: [base, reportId], createdAt: Date.now(), urgency: 'now',
      summary: ('基于 ' + base.slice(0,12) + ' 开始研发「' + scope.goal + '」？可改 ' + scope.files.join('、') + '。独立验收 ' + scope.check).slice(0, 1000),
      decision: { options: [{ id:'continue', label:'继续推进', cost:'最多两次模型调用', consequence:'留下独立副本供审查。' },
        { id:'defer', label:'暂缓', cost:'无', consequence:'本次不执行。' }], recommendedOptionId:'continue',
        expiresAt:Date.now()+86400000, safeDefault:'defer' } });
    if (recorded.status === 'denied') throw new Error(recorded.reason);
    if (recorded.status === 'recorded') {
      this.offer(scope.projectId,reportId,scope,base);
      this.db.prepare('INSERT INTO engineering_stalls VALUES (?,?,?,?,NULL,NULL)').run(this.owner,reportId,scope.projectId,Date.now());
    }
    return true;
  }

  spec(project: string) {
    const row = this.db.prepare('SELECT spec FROM engineering_scopes WHERE owner_id=? AND project_id=?').get(this.owner, project);
    return row ? engineeringScope.parse(JSON.parse(String(row.spec))) : null;
  }

  offer(project: string, report: string, spec: Scope, base: string) {
    this.db.prepare("INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,base,state) VALUES (?,?,?,0,?,?,'offered')")
      .run(this.owner, report, project, JSON.stringify(spec),base);
  }

  authorize(report: string, version: number) {
    this.db.prepare("UPDATE engineering_delivery SET state='queued',project_version=? WHERE owner_id=? AND report_id=? AND state='offered'")
      .run(version, this.owner, report);
  }

  private eligible(job: Job) {
    const project = this.db.prepare(`SELECT p.workspace FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.version=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, job.project_id, job.project_version);
    if (!project || JSON.stringify(this.spec(job.project_id)) !== job.goal) throw new Error('项目版本、授权范围或部门已变化');
    return String(project.workspace);
  }

  private finish(job: Job, state: 'done' | 'blocked', detail: string) {
    return this.governance.departmentTransaction(() => this.recordResult(job,state,detail));
  }

  private recordResult(job: Job, state: 'done' | 'blocked', detail: string) {
    this.governance.reportFromDepartment(this.owner, { reportId: 'delivery-' + job.report_id, projectId: job.project_id,
      department: 'engineering', kind: state === 'done' ? 'result' : 'blocked', factKey: 'delivery-' + job.report_id,
      causationId: job.report_id, urgency: 'digest', evidenceRefs: [job.report_id],
      summary: (detail + (job.directory ? '。审查目录 ' + job.directory + '，保留 14 天' : '')).slice(0, 1000), createdAt: Date.now() });
    this.db.prepare('UPDATE engineering_delivery SET state=?,finished_at=? WHERE owner_id=? AND report_id=?').run(state, this.now(), this.owner, job.report_id);
  }

  private prunedAt = 0;

  // Removes review copies of finished jobs after the keep window, and copies no job refers to.
  async prune() {
    if (this.now() - this.prunedAt < pruneEveryMs) return false;
    this.prunedAt = this.now();
    const root = await realpath(this.root).catch(() => undefined);
    if (!root) return false;
    const inside = (path: string) => path.startsWith(root + sep) && /^delivery-[\w]+$/.test(path.slice(root.length + 1));
    let removed = false;
    const expired = this.db.prepare(`SELECT report_id,directory FROM engineering_delivery WHERE owner_id=? AND state IN ('done','blocked')
      AND directory IS NOT NULL AND finished_at<?`).all(this.owner, this.now() - keepMs) as { report_id: string; directory: string }[];
    for (const row of expired) {
      if (inside(row.directory)) { await rm(row.directory, { recursive: true, force: true }); removed = true; }
      this.db.prepare('UPDATE engineering_delivery SET directory=NULL WHERE owner_id=? AND report_id=?').run(this.owner, row.report_id);
    }
    const known = new Set((this.db.prepare('SELECT directory FROM engineering_delivery WHERE directory IS NOT NULL').all())
      .map(row => String(row.directory)));
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const path = join(root, name);
      if (!inside(path) || known.has(path)) continue;
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory() && this.now() - info.mtimeMs > orphanMs) { await rm(path, { recursive: true, force: true }); removed = true; }
    }
    return removed;
  }

  async next(signal?: AbortSignal) {
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND state IN ('queued','verify','interrupted')
      ORDER BY rowid LIMIT 1`).get(this.owner) as Job | undefined;
    if (!job) return this.prune();
    try {
      const workspace = this.eligible(job);
      const scope: Scope = JSON.parse(job.goal);
      if (!job.directory) {
        await mkdir(this.root, { recursive: true });
        const directory = await realpath(await mkdtemp(join(this.root, 'delivery-')));
        const base = job.base;
        if (!base || await this.revision(workspace) !== base) throw new Error('仓库提交已变化，请重新确认研发范围');
        await git(directory, ['clone','--no-local','--no-checkout','--', resolve(workspace), '.']);
        await git(directory, ['checkout','--detach',base]);
        await git(directory, ['remote','remove','origin']);
        this.db.prepare('UPDATE engineering_delivery SET directory=?,base=? WHERE owner_id=? AND report_id=?')
          .run(directory, base, this.owner, job.report_id);
        job.directory = directory; job.base = base;
      }
      const directory = job.directory;
      const files = [];
      for (const path of scope.files) {
        const file = await scopedFile(directory, path);
        if ((await lstat(file)).size > 64_000) throw new Error('文件超过研发轮次上限：' + path);
        files.push({ path, text: await readFile(file,'utf8') });
      }
      const baselineCheck = (await git(directory, ['rev-parse', job.base + ':' + scope.check])).trim();
      const currentCheck = (await git(directory, ['hash-object', '--no-filters', '--', await scopedFile(directory, scope.check)])).trim();
      if (baselineCheck !== currentCheck) throw new Error('验收文件与基准提交不符');
      const checkFile = await lstat(join(directory, scope.check));
      for (const file of files) {
        const stat = await lstat(join(directory, file.path));
        if (stat.dev === checkFile.dev && stat.ino === checkFile.ino) throw new Error('可写范围包含验收文件');
      }
      const result = await this.test(directory, scope.check, signal);
      this.eligible(job);
      const evidence = JSON.stringify({ base: job.base, check: scope.check, round: job.round, ...result,
        diffDigest: sha(await git(directory, ['diff', 'HEAD', '--', ...scope.files])) });
      this.db.prepare('UPDATE engineering_delivery SET evidence=? WHERE owner_id=? AND report_id=?').run(evidence, this.owner, job.report_id);
      await writeFile(join(directory, '.git', 'perpetua-check-' + job.round + '.json'), evidence);
      if (job.state === 'interrupted' && !result.passed) {
        this.finish(job,'blocked','上次调用结果未知，已有副本未通过验收，请核对后再授权'); return true;
      }
      if (result.passed || job.round >= 2) {
        this.eligible(job);
        this.finish(job, result.passed ? 'done' : 'blocked', result.passed
          ? (job.round ? '改动已通过独立验收' : '当前版本已通过验收') + '：' + scope.goal
          : '验收仍失败，请查看检查记录和差异'); return true;
      }
      const agent = this.agent();
      if (!agent || agent.kind === 'dsh') throw new Error('请为研发选择已安装的 Codex 或 Claude Code');
      const scratch = join(this.root, 'agent');
      await mkdir(scratch, { recursive: true });
      const prompt = '根据失败的独立测试完成一次最小修正。只返回 JSON {"files":[{"path":"原路径","text":"完整新内容"}]}。\n'
        + JSON.stringify({ goal:scope.goal, files, failedCheck:result.output });
      this.eligible(job);
      this.db.prepare("UPDATE engineering_delivery SET state='running',round=round+1 WHERE owner_id=? AND report_id=?").run(this.owner,job.report_id);
      const text = await departmentCall(this.db,this.owner,job.project_id,'engineering',agent.kind,this.checkQuota,
        record => { this.eligible(job); return this.generate(agent,prompt,scratch,signal,record); });
      this.eligible(job);
      const edits = z.object({ files:z.array(z.object({ path:relative, text:z.string().max(65_536) })).min(1).max(12) })
        .parse(jsonObject(text ?? '')).files;
      if (new Set(edits.map(e=>e.path)).size !== edits.length || edits.some(e => !scope.files.includes(e.path))) throw new Error('改动超出授权文件');
      for (const edit of edits) await writeFile(await scopedFile(directory,edit.path),edit.text);
      this.db.prepare("UPDATE engineering_delivery SET state='verify' WHERE owner_id=? AND report_id=?").run(this.owner,job.report_id);
    } catch (error) {
      if (!signal?.aborted) this.finish(job,'blocked', String(error).slice(0,650));
    }
    return true;
  }
}
