import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { departmentCall, type CheckQuota, type RecordUsage } from './resource-budget.js';
import type { Governance } from './governance.js';
import type { Agent } from './agents.js';
import { agentText } from './operations.js';

const exec = promisify(execFile);
const relative = z.string().min(1).max(240).refine(s => s.split('/').every(part => /^[\w][\w.-]*$/.test(part)));
export const engineeringScope = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(500),
  files: z.array(relative).min(1).max(12), check: relative }).refine(s => !s.files.includes(s.check));
type Scope = z.infer<typeof engineeringScope>;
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
      '--setting-sources', '', '--output-format', 'json']
    : ['exec', '--ignore-user-config', '--disable', 'shell_tool', '--disable', 'plugins', '--disable', 'hooks',
      '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--json', '-'];
  const child = exec(agent.bin, args, { cwd, signal, timeout: 600_000, maxBuffer: 2_000_000 });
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
  const args = ['--permission', '--allow-fs-read=' + root, '--test', '--test-isolation=none', check];
  const env = { PATH: dirname(executable), HOME: root, LANG: 'C' };
  let command: string, argv: string[];
  if (process.platform === 'darwin') {
    command = '/usr/bin/sandbox-exec';
    argv = ['-p', '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (literal "/dev/null"))', executable, ...args];
  } else if (process.platform === 'linux') {
    command = 'bwrap';
    argv = ['--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', executable, ...args];
  } else throw new Error('当前平台尚无受控验收环境');
  try {
    const { stdout } = await exec(command, argv, { cwd: root, env, signal, timeout: 60_000, maxBuffer: 1_000_000 });
    if (!/\bpass [1-9]\d*/.test(stdout)) throw new Error('验收文件没有执行通过的测试');
    return { passed: true, output: stdout.slice(-2500) };
  } catch (e) {
    const error = e as Error & { code?: number; stdout?: string; stderr?: string };
    if (typeof error.code !== 'number' || !error.stdout?.includes('fail ')) throw e;
    return { passed: false, output: (error.stdout + (error.stderr ?? '')).slice(-2500) };
  }
}

export class EngineeringDelivery {
  constructor(private db: DatabaseSync, private governance: Governance, private owner: string, private root: string,
    private agent: () => Agent | undefined, private checkQuota?: CheckQuota,
    private generate: typeof propose = propose, private test: typeof verify = verify) {
    db.prepare("UPDATE engineering_delivery SET state='verify' WHERE owner_id=? AND state='running'").run(owner);
  }

  setup(raw: unknown) {
    const scope = engineeringScope.parse(raw);
    if (!this.db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner, scope.projectId)) return false;
    return this.governance.departmentTransaction(() => this.configure(scope));
  }

  private configure(scope: Scope) {
    if (JSON.stringify(this.spec(scope.projectId)) === JSON.stringify(scope)) return true;
    this.db.prepare('INSERT INTO engineering_scopes VALUES (?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET spec=excluded.spec')
      .run(this.owner, scope.projectId, JSON.stringify(scope));
    const reportId = 'scope-' + randomUUID();
    const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: scope.projectId, department: 'engineering',
      kind: 'decision', factKey: 'engineering-scope', causationId: reportId, evidenceRefs: [], createdAt: Date.now(), urgency: 'now',
      summary: ('开始研发「' + scope.goal + '」？可改 ' + scope.files.join('、') + '。独立验收 ' + scope.check).slice(0, 1000),
      decision: { options: [{ id:'continue', label:'继续推进', cost:'最多两次模型调用', consequence:'留下独立副本供审查。' },
        { id:'defer', label:'暂缓', cost:'无', consequence:'本次不执行。' }], recommendedOptionId:'continue',
        expiresAt:Date.now()+86400000, safeDefault:'defer' } });
    if (recorded.status === 'denied') throw new Error(recorded.reason);
    if (recorded.status === 'recorded') {
      this.offer(scope.projectId,reportId,scope);
      this.db.prepare('INSERT INTO engineering_stalls VALUES (?,?,?,?,NULL,NULL)').run(this.owner,reportId,scope.projectId,Date.now());
    }
    return true;
  }

  spec(project: string) {
    const row = this.db.prepare('SELECT spec FROM engineering_scopes WHERE owner_id=? AND project_id=?').get(this.owner, project);
    return row ? engineeringScope.parse(JSON.parse(String(row.spec))) : null;
  }

  offer(project: string, report: string, spec: Scope) {
    this.db.prepare("INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,state) VALUES (?,?,?,0,?,'offered')")
      .run(this.owner, report, project, JSON.stringify(spec));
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
      summary: (detail + (job.directory ? '。审查目录 ' + job.directory : '')).slice(0, 1000), createdAt: Date.now() });
    this.db.prepare('UPDATE engineering_delivery SET state=? WHERE owner_id=? AND report_id=?').run(state, this.owner, job.report_id);
  }

  async next(signal?: AbortSignal) {
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND state IN ('queued','verify')
      ORDER BY rowid LIMIT 1`).get(this.owner) as Job | undefined;
    if (!job) return false;
    try {
      const workspace = this.eligible(job);
      const scope: Scope = JSON.parse(job.goal);
      if (!job.directory) {
        await mkdir(this.root, { recursive: true });
        const directory = await realpath(await mkdtemp(join(this.root, 'delivery-')));
        const base = (await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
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
      const result = await this.test(directory, scope.check, signal);
      const evidence = JSON.stringify({ base: job.base, check: scope.check, round: job.round, ...result,
        diffDigest: sha(await git(directory, ['diff', 'HEAD', '--', ...scope.files])) });
      this.db.prepare('UPDATE engineering_delivery SET evidence=? WHERE owner_id=? AND report_id=?').run(evidence, this.owner, job.report_id);
      await writeFile(join(directory, '.git', 'perpetua-check-' + job.round + '.json'), evidence);
      if (result.passed || job.round >= 2) {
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
        .parse(JSON.parse(text ?? '')).files;
      if (new Set(edits.map(e=>e.path)).size !== edits.length || edits.some(e => !scope.files.includes(e.path))) throw new Error('改动超出授权文件');
      for (const edit of edits) await writeFile(await scopedFile(directory,edit.path),edit.text);
      this.db.prepare("UPDATE engineering_delivery SET state='verify' WHERE owner_id=? AND report_id=?").run(this.owner,job.report_id);
    } catch (error) {
      if (!signal?.aborted) this.finish(job,'blocked', String(error).slice(0,650));
    }
    return true;
  }
}
