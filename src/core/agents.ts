import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { codexEnvironment, codexQuotaCeiling } from './codex-quota.js';
import { callDepartments, agentKinds, type AgentKind } from './agent-definitions.js';
import { callLimits, DepartmentUnavailable, setCallLimit } from './resource-budget.js';
import { engineeringSettings, maxRunningLimit, setEngineeringSettings } from '../business/engineering/index.js';
import { scanSkills } from './skills.js';
export { agentKinds, type AgentKind } from './agent-definitions.js';

// Which local agent CLI each department step uses, and how much of each agent's subscription quota is left.
// Owners choose per step in the workbench settings; environment variables only name the CLI binaries.

export type Agent = { kind: AgentKind; bin: string };
export type QuotaWindow = { label: string; usedPercent: number; resetsAt: string | null };
export type AgentQuota = { observedAt: number; windows: QuotaWindow[]; blocked?: string };
type QuotaReader = (agent: Agent, signal?: AbortSignal) => Promise<AgentQuota | undefined>;

export const agentLabels: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', dsh: 'DSH' };

// `wired` says whether anything runs the chosen agent yet. Unwired roles keep the Owner's choice for later.
export const agentRoles = {
  secretary: { label: '秘书', department: null, step: null, supported: ['dsh', 'claude', 'codex'], fallback: 'dsh', wired: true },
  'operations.topics': { label: '选题', department: 'operations', step: 'topics', supported: ['claude', 'codex', 'dsh'], fallback: 'claude', wired: true },
  'operations.writer': { label: '写稿', department: 'operations', step: 'writer', supported: ['claude', 'codex', 'dsh'], fallback: 'claude', wired: true },
  'operations.reviewer': { label: '审稿', department: 'operations', step: 'reviewer', supported: ['codex', 'claude', 'dsh'], fallback: 'codex', wired: true },
  // A project with a recent or pinned session continues in that session's own tool; this only names the tool for
  // a new session.
  engineering: { label: '新会话', department: 'engineering', step: null, supported: ['codex', 'claude', 'dsh'], fallback: 'codex', wired: true },
  lab: { label: '研究与验证', department: 'lab', step: null, supported: ['claude', 'codex', 'dsh'], fallback: 'claude', wired: true },
} as const satisfies Record<string, { supported: readonly AgentKind[]; fallback: AgentKind; wired: boolean } & Record<string, unknown>>;
export type AgentRole = keyof typeof agentRoles;
// The step whose tool a person follows until their own profile names one.
export const employeeAgentStep: Record<string,AgentRole> = {
  secretary:'secretary', product:'secretary', business_lead:'secretary', product_operator:'secretary', engineer:'engineering', qa:'engineering', editor:'operations.writer',
  reviewer:'operations.reviewer', channel_operator:'operations.topics', researcher:'lab',
};

// Editorial steps where the Owner may pin a skill from ~/.agents/skills.
export const skillRoles = ['operations.writer','operations.reviewer'] as const satisfies readonly AgentRole[];
const skillRequest = z.strictObject({ role: z.enum(skillRoles), skill: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/i).nullable() });

export const assignmentRequest = z.strictObject({
  role: z.enum(Object.keys(agentRoles) as [AgentRole, ...AgentRole[]]), agent: z.enum(agentKinds).nullable(),
});

const quotaFreshMs = 2 * 60_000;

// DeepSeek Harness ships a `headless` profile that disables its local credentials plugin and expects
// DEEPSEEK_API_KEY in the environment. This overlay turns the plugin back on, so a headless run uses the
// credentials the Owner already stored in the desktop app, and Perpetua never handles the key.
export const dshCredentialsPatch = `- id: credentials
  name: "@deepseek-ai/dsh-credentials-local"
  disabled: false
`;

// Headless runs boot their own profile, which knows only DeepSeek's paid API. The Owner picks providers (a local
// gateway, say) and a default model in the desktop app; both are copied from its patch layer so every unattended run
// uses the same model. A default whose provider the copy does not define is left out rather than breaking the run.
export function desktopModelEntries(patch: string) {
  const entries = patch.split(/^(?=- )/m).filter(entry => entry.startsWith('- '));
  const id = (entry: string) => /^- id:\s*["']?([\w-]+)/.exec(entry)?.[1];
  const providers = entries.find(entry => id(entry) === 'llm-pi-ai');
  const model = entries.find(entry => id(entry) === 'agent-default-model');
  const provider = model && /^\s+provider:\s*["']?([^"'\s]+)/m.exec(model)?.[1];
  const known = provider === 'deepseek-official'
    || (!!provider && !!providers && providers.split('\n').some(line => line.trim().replace(/["']/g, '') === provider + ':'));
  return [providers, known ? model : undefined].filter(Boolean).map(entry => entry!.trimEnd() + '\n').join('');
}

function dshDesktopEntries(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  let desktop = '';
  try { desktop = readFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'); } catch { /* no desktop app */ }
  return desktopModelEntries(desktop);
}

export function dshPatch(home?:string) { return dshCredentialsPatch + dshDesktopEntries(home); }

/** Optional fallback must never silently switch accounts or select headless's
 * built-in paid default when the Desktop account/model cannot be mapped. */
export function dshReadOnlyReplyPatch(home?:string):string|undefined {
  const copied=dshDesktopEntries(home);
  const entry=copied.split(/^(?=- )/m).find(item=>/^- id:\s*["']?agent-default-model(?:["']|[\r\n])/m.test(item));
  if (!entry) return;
  const provider=[...entry.matchAll(/^ +provider:[ \t]+["']?([\w.-]+)["']?[ \t]*$/gm)];
  const model=[...entry.matchAll(/^ +model:[ \t]+["']?([\w./:@+~-]+)["']?[ \t]*$/gm)];
  if (provider.length!==1 || model.length!==1) return;
  return dshCredentialsPatch+copied;
}

// Nobody answers approval prompts in an unattended run, so requests outside the working directory sandbox
// are refused instead of waiting.
export function dshHeadlessArgs(patchPath: string, sessionId?: string, permission: 'workspace-write' | 'read-only' = 'workspace-write') {
  return ['--profile', 'headless', '--patch', patchPath, '--json', '--permission-mode', permission,
    '--approval-policy', 'never', ...(sessionId ? ['--session-id', sessionId] : []), '-'];
}

// `dsh headless --json` prints one event per line and ends with {type:"final", reason:{kind}, text}.
export function dshText(stdout: string): string | undefined {
  let text: string | undefined;
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; reason?: { kind?: string }; text?: unknown };
      if (event.type === 'final') text = event.reason?.kind === 'completed' && typeof event.text === 'string' ? event.text : undefined;
    } catch { /* not an event line */ }
  }
  return text;
}
const quotaTimeoutMs = 30_000;

function executable(path: string) {
  const actual = realpathSync(path);
  if (!statSync(actual).isFile()) throw new Error(path + ' is not a file');
  accessSync(actual, constants.X_OK);
  return actual;
}

// Desktop apps that ship an agent CLI inside their bundle, so an app install is found without PATH changes.
export const bundledAgents: Record<string, string[]> = {
  dsh: ['/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    join(homedir(), 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')],
  codex: ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/Applications/Codex.app/Contents/Resources/codex'],
};

// A desktop app launched from Finder gets only the system PATH, so also look where the usual installers put a CLI:
// Claude Code's native installer (~/.local/bin, older ~/.claude/local), Homebrew and /usr/local.
export function userInstalledAgents(command: string, home = homedir()): string[] {
  return [join(home, '.local/bin', command), ...(command === 'claude' ? [join(home, '.claude/local/claude')] : []),
    join('/opt/homebrew/bin', command), join('/usr/local/bin', command)];
}

// An explicit path must work; otherwise look the command up on PATH, then in usual install locations and
// inside known app bundles, and accept its absence.
export function locateAgent(explicit: string | undefined, command: string, path = process.env.PATH ?? '',
  bundled = [...userInstalledAgents(command), ...(bundledAgents[command] ?? [])]): string | undefined {
  if (explicit !== undefined) {
    if (!isAbsolute(explicit)) throw new Error(`The ${command} CLI path must be absolute`);
    return executable(explicit);
  }
  const candidates = [...path.split(delimiter).filter(directory => isAbsolute(directory)).map(directory => join(directory, command)), ...bundled];
  for (const candidate of candidates) {
    try { return executable(candidate); } catch { /* not here */ }
  }
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Dec 3 at 12:10am (Asia/Shanghai)" → "12月3日 00:10". The time is already in the Owner's zone.
export function claudeResetLabel(text: string) {
  const match = /^([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s*\d{4})?\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text.trim());
  if (!match) {
    const time = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text.trim());
    if (!time) return text.trim().slice(0, 80) || null;
    const hour = Number(time[1]) % 12 + (time[3].toLowerCase() === 'pm' ? 12 : 0);
    return `今天 ${String(hour).padStart(2, '0')}:${time[2] ?? '00'}`;
  }
  const month = months.indexOf(match[1]) + 1;
  if (!month) return text.trim().slice(0, 80);
  const hour = Number(match[3]) % 12 + (match[5].toLowerCase() === 'pm' ? 12 : 0);
  return `${month}月${Number(match[2])}日 ${String(hour).padStart(2, '0')}:${match[4] ?? '00'}`;
}

// Parses the text that `claude -p /usage` prints for subscription accounts.
export function parseClaudeUsage(text: string, observedAt: number): AgentQuota | undefined {
  const windows: QuotaWindow[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s+(.+))?$/i.exec(line);
    if (!match) continue;
    const scope = match[2]?.toLowerCase();
    const label = match[1].toLowerCase() === 'session' ? '5 小时'
      : !scope || scope === 'all models' ? '本周' : '本周 · ' + match[2];
    windows.push({ label, usedPercent: Math.min(100, Number(match[3])), resetsAt: match[4] ? claudeResetLabel(match[4]) : null });
  }
  return windows.length ? { observedAt, windows } : undefined;
}

const codexWindow = z.object({ usedPercent: z.number().min(0).max(100), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish() });
const codexLimits = z.object({ primary: codexWindow.nullish(), secondary: codexWindow.nullish(), rateLimitReachedType: z.string().nullish() });

function windowLabel(minutes: number | null | undefined, fallback: string) {
  if (minutes === 300) return '5 小时';
  if (minutes === 10_080) return '本周';
  if (!minutes) return fallback;
  return minutes % 1_440 === 0 ? minutes / 1_440 + ' 天' : minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
}

const resetParts = new Intl.DateTimeFormat('en-GB', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const resetFormat = { format(date: Date) {
  const part = (type: string) => resetParts.formatToParts(date).find(item => item.type === type)?.value ?? '';
  return `${Number(part('month'))}月${Number(part('day'))}日 ${part('hour')}:${part('minute')}`;
} };

export function parseCodexUsage(result: unknown, observedAt: number): AgentQuota | undefined {
  const raw = (result as { rateLimits?: unknown; ordinaryUsageAllowed?: unknown } | undefined);
  const parsed = codexLimits.safeParse(raw?.rateLimits);
  if (!parsed.success) return;
  const windows = ([['primary', '5 小时'], ['secondary', '本周']] as const).flatMap(([key, fallback]) => {
    const window = parsed.data[key];
    if (!window) return [];
    return [{ label: windowLabel(window.windowDurationMins, fallback), usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ? resetFormat.format(new Date(window.resetsAt * 1_000)) : null }];
  });
  if (!windows.length) return;
  const blocked = raw?.ordinaryUsageAllowed === false
    ? (parsed.data.rateLimitReachedType === 'workspace_member_credits_depleted' ? '工作区额度用完' : '额度已用完') : undefined;
  return { observedAt, windows, ...(blocked ? { blocked } : {}) };
}

function claudeQuota(agent: Agent, signal?: AbortSignal) {
  return new Promise<AgentQuota | undefined>(resolve => {
    void mkdtemp(join(tmpdir(), 'perpetua-claude-usage-')).then(cwd => {
      execFile(agent.bin, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}'], { cwd, encoding: 'utf8', timeout: quotaTimeoutMs, signal, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        void rm(cwd, { recursive: true, force: true });
        if (error) return resolve(undefined);
        try {
          const result = JSON.parse(stdout) as { is_error?: boolean; result?: unknown };
          resolve(result.is_error === false && typeof result.result === 'string' ? parseClaudeUsage(result.result, Date.now()) : undefined);
        } catch { resolve(undefined); }
      }).stdin?.end();
    }, () => resolve(undefined));
  });
}

async function codexQuota(agent: Agent, signal?: AbortSignal): Promise<AgentQuota | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-codex-usage-'));
  const timeout = AbortSignal.timeout(quotaTimeoutMs);
  try {
    return await new Promise<AgentQuota | undefined>(resolve => {
      const child = execFile(agent.bin, ['app-server', '--listen', 'stdio://', '--disable', 'plugins', '--disable', 'remote_plugin',
        '--disable', 'hooks', '-c', 'mcp_servers={}'], { cwd, env: codexEnvironment(), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxBuffer: 1024 * 1024 }, () => resolve(reading));
      let reading: AgentQuota | undefined;
      const send = (method: string, params?: unknown, id?: number) => child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
      child.stdin?.on('error', () => {});
      if (child.stdout) createInterface({ input: child.stdout }).on('line', line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.id === 1) {
          if (event.error) return child.stdin?.end();
          send('initialized');
          send('account/rateLimits/read', undefined, 2);
        } else if (event?.id === 2) {
          if (!event.error) reading = parseCodexUsage(event.result, Date.now());
          child.stdin?.end();
        }
      });
      send('initialize', { clientInfo: { name: 'perpetua', version: '0.1.0' } }, 1);
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const readQuota: QuotaReader = (agent, signal) => agent.kind === 'claude' ? claudeQuota(agent, signal)
  : agent.kind === 'codex' ? codexQuota(agent, signal) : Promise.resolve(undefined);

export type AgentRosterConfig = { codexApi?: boolean; bins: Partial<Record<AgentKind, string>>; defaults?: Partial<Record<AgentRole, AgentKind>>;
  readQuota?: QuotaReader; now?: () => number; skills?: string;
  /** PERPETUA_LOCAL_SLOTS: runs at once never exceed this, whatever the Owner sets. */
  engineeringRunningCap?: number };

const callLimitRequest = z.strictObject({ department: z.enum(callDepartments), dailyLimit: z.number().int().min(0).max(10_000).nullable() });
// Build this schema at the settings boundary, after the business package has initialized.
const engineeringRequest = () => z.strictObject({ parallelWorktrees: z.boolean().optional(), maxRunning: z.number().int().min(1).max(maxRunningLimit).optional() });

export class AgentRoster {
  private readonly quotas = new Map<AgentKind, AgentQuota>();
  private readonly refreshing = new Map<AgentKind, Promise<void>>();
  private readonly checkedAt = new Map<AgentKind, number>();
  private codexBlockedUntil = 0;

  constructor(private readonly db: DatabaseSync, private readonly ownerId: string, private readonly config: AgentRosterConfig) {}

  private now() { return (this.config.now ?? Date.now)(); }

  private defaultFor(role: AgentRole): AgentKind {
    const configured = this.config.defaults?.[role];
    return configured && (agentRoles[role].supported as readonly AgentKind[]).includes(configured) ? configured : agentRoles[role].fallback;
  }

  explicitChoice(role:AgentRole):AgentKind|undefined {
    const row=this.db.prepare('SELECT agent FROM agent_assignments WHERE owner_id=? AND role=?').get(this.ownerId,role);
    const agent=row?.agent as AgentKind|undefined;
    return agent&&(agentRoles[role].supported as readonly AgentKind[]).includes(agent)?agent:undefined;
  }

  chosen(role: AgentRole): AgentKind {
    return this.explicitChoice(role)??this.defaultFor(role);
  }

  // The agent to run for a step, or undefined when its CLI is not on this machine.
  agentFor(role: AgentRole, kind: AgentKind = this.chosen(role)): Agent | undefined {
    const bin = this.config.bins[kind];
    return bin ? { kind, bin } : undefined;
  }

  /** The skill the Owner pinned for this step, or undefined when the agent picks its own. */
  skill(role: AgentRole): string | undefined {
    if (!(skillRoles as readonly string[]).includes(role)) return;
    const row = this.db.prepare('SELECT skill FROM agent_skills WHERE owner_id=? AND role=?').get(this.ownerId, role);
    return row ? String(row.skill) : undefined;
  }

  /** Pins an installed, usable skill for a step, or clears it. Returns false when the skill is not installed. */
  async setSkill(raw: unknown) {
    const { role, skill } = skillRequest.parse(raw);
    if (skill === null) {
      this.db.prepare('DELETE FROM agent_skills WHERE owner_id=? AND role=?').run(this.ownerId, role);
      return true;
    }
    const installed = (await scanSkills(this.config.skills)).skills.find(item => item.name === skill);
    if (!installed || installed.problem) return false;
    this.db.prepare(`INSERT INTO agent_skills VALUES (?,?,?,?)
      ON CONFLICT(owner_id,role) DO UPDATE SET skill=excluded.skill,updated_at=excluded.updated_at`).run(this.ownerId, role, skill, this.now());
    return true;
  }

  setCallLimit(raw: unknown) {
    const { department, dailyLimit } = callLimitRequest.parse(raw);
    setCallLimit(this.db, this.ownerId, department, dailyLimit);
  }

  setEngineering(raw: unknown) {
    setEngineeringSettings(this.db, this.ownerId, engineeringRequest().parse(raw), this.now());
  }

  assign(raw: unknown) {
    const { role, agent } = assignmentRequest.parse(raw);
    if (agent === null) {
      this.db.prepare('DELETE FROM agent_assignments WHERE owner_id=? AND role=?').run(this.ownerId, role);
      return true;
    }
    if (!(agentRoles[role].supported as readonly AgentKind[]).includes(agent)) return false;
    this.db.prepare(`INSERT INTO agent_assignments VALUES (?,?,?,?)
      ON CONFLICT(owner_id,role) DO UPDATE SET agent=excluded.agent,updated_at=excluded.updated_at`).run(this.ownerId, role, agent, this.now());
    return true;
  }

  private subscriptionQuota(kind: string) {
    return kind !== 'dsh' && !(kind === 'codex' && this.config.codexApi);
  }

  // Quota reads start a CLI process, so they run in the background at most every two minutes and the
  // overview returns the last reading straight away.
  refreshQuotas(force = false, kinds: readonly ('codex' | 'claude')[] = ['claude', 'codex']) {
    const now = this.now();
    const pending: Promise<void>[] = [];
    for (const kind of kinds) {
      if (!this.subscriptionQuota(kind)) continue;
      const bin = this.config.bins[kind];
      if (!bin) continue;
      const running = this.refreshing.get(kind);
      if (running) { pending.push(running); continue; }
      if (!force && now - (this.checkedAt.get(kind) ?? 0) < quotaFreshMs) continue;
      this.checkedAt.set(kind, now);
      const task = (this.config.readQuota ?? readQuota)({ kind, bin }).then(reading => {
        if (reading && reading.observedAt >= (this.quotas.get(kind)?.observedAt ?? 0)) this.quotas.set(kind, reading);
      }, () => {}).finally(() => this.refreshing.delete(kind));
      this.refreshing.set(kind, task);
      pending.push(task);
    }
    return Promise.all(pending).then(() => {});
  }

  /** A cheap, synchronous guess for choosing between tools: DSH has no quota API; a quota-metered tool
   * looks usable only with a reading on record that is not exhausted. The real check stays checkQuota. */
  looksUsable(kind: AgentKind): boolean {
    if (!this.subscriptionQuota(kind)) return true;
    if (kind === 'codex' && this.now() < this.codexBlockedUntil) return false;
    const reading = this.quotas.get(kind);
    return Boolean(reading && !reading.blocked && reading.windows.length && reading.windows.every(window =>
      Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent < (kind === 'codex' ? codexQuotaCeiling : 100)));
  }

  async checkQuota(kind: string, signal?: AbortSignal) {
    if (!this.subscriptionQuota(kind)) return;
    if (kind !== 'codex' && kind !== 'claude') throw new Error('未知执行工具');
    let reading: AgentQuota | undefined;
    if (kind === 'codex') {
      if (this.now() < this.codexBlockedUntil)
        throw new DepartmentUnavailable('provider_quota', this.codexBlockedUntil, '供应商额度未知或已耗尽');
      // The background call holds the daemon's shared slot. Neither an old dashboard reading
      // nor an in-flight dashboard probe may authorize the next call.
      const bin = this.config.bins.codex;
      if (bin) {
        this.checkedAt.set(kind, this.now());
        try { reading = await (this.config.readQuota ?? readQuota)({ kind, bin }, signal); }
        catch { /* Unavailable evidence never authorizes a launch. */ }
        signal?.throwIfAborted();
        if (reading && reading.observedAt >= (this.quotas.get(kind)?.observedAt ?? 0)) this.quotas.set(kind, reading);
      }
    } else {
      await this.refreshQuotas(false, [kind]);
      reading = this.quotas.get(kind);
    }
    if (!reading || this.now() - reading.observedAt >= quotaFreshMs || !reading.windows.length ||
        reading.blocked || reading.windows.some(window => !Number.isFinite(window.usedPercent)
          || window.usedPercent < 0 || window.usedPercent >= (kind === 'codex' ? codexQuotaCeiling : 100))) {
      // Cache a negative result only: the displayed reset label is not a reliable timestamp, and
      // polling a known-blocked provider on every daemon tick would waste CLI processes.
      const retryAt = this.now() + quotaFreshMs;
      if (kind === 'codex') this.codexBlockedUntil = retryAt;
      throw new DepartmentUnavailable('provider_quota', retryAt, '供应商额度未知或已耗尽');
    }
  }

  overview() {
    void this.refreshQuotas();
    return {
      agents: agentKinds.map(kind => ({
        kind, label: agentLabels[kind], available: Boolean(this.config.bins[kind]),
        quota: kind === 'dsh' ? null : this.quotas.get(kind) ?? null, quotaSupported: this.subscriptionQuota(kind),
        refreshing: this.refreshing.has(kind),
      })),
      roles: (Object.keys(agentRoles) as AgentRole[]).map(role => ({
        role, label: agentRoles[role].label, department: agentRoles[role].department, supported: agentRoles[role].supported,
        agent: this.chosen(role), defaultAgent: this.defaultFor(role), wired: agentRoles[role].wired,
        skillPick: (skillRoles as readonly string[]).includes(role), skill: this.skill(role) ?? null,
      })),
      callLimits: callLimits(this.db, this.ownerId, this.now()),
      engineering: { ...engineeringSettings(this.db, this.ownerId), runningCap: this.config.engineeringRunningCap ?? null },
    };
  }
}
