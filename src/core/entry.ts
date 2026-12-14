import { TicketTrash } from './ticket-trash.js';
import { DesignWork } from './design-work.js';
import { designAdapter } from './design-adapter.js';
import { captureDaemonClaudeReviewAuthorization } from './claude-review-auth.js';
import { executionCapacity } from './execution-protocol.js';
import { EngineeringDelivery, engineeringPrototypeStatus } from '../business/engineering/index.js';
import { maxRunningLimit } from '../business/engineering/index.js';
import { TicketPullRequestWatcher } from './ticket-pull-requests.js';
import { TicketIndex } from './tickets.js';
import { EmployeeTeam } from './employee-team.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import { pruneClosedDraftEvidence, ticketStatus } from './ticket-board.js';
import { IdeaExploration, PrototypeNotStarted, type PrototypeBridge } from '../business/lab/index.js';
import { RootProjects } from './project-roots.js';
import { ZodError } from 'zod';
import { randomBytes } from 'node:crypto';

import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBackupBundle, inspectBackupRestore, isBundleDatabase, stageBackupRestore, verifyBackupBundle } from './backup-bundle.js';
import { controlServer } from './control.js';
import { fixtureSourceEventJsonSchema, id, ownerCommandJsonSchema, ownerMessageJsonSchema, systemClock } from './domain.js';
import { configuredDshText, DshTextAdapter } from './dsh-text-adapter.js';
import { Governance } from './governance.js';
import { observeGitHubReleases } from './github-release-observer.js';
import { checkStagedRestore } from './recovery-check.js';
import { localFixtureNode } from './local-placement.js';
import { loopbackModelPlanner } from './local-planner.js';
import { nodeEventJsonSchema } from './node-protocol.js';
import { FixtureAdapter, FixtureVerifier, fixturePlanner, readCodexSnapshot, recoverModelTextCompletions, recoverDshCompletions, Runtime, type RuntimeObserver } from './runtime.js';
import { Storage } from './storage.js';
import { WorkWake, watchWorkTransitions } from './work-wakeup.js';
import { wechatReader } from '../business/editorial/index.js';
import { configuredWorkspaceSnapshot, workspaceSnapshotNode } from './workspace-snapshot.js';
import { codexTextNode, configuredCodexText, modelTextNode, runCodexText } from './codex-text.js';
import { claudeTextArgs, configuredClaudeText, runClaudeText } from './claude-text.js';
import { readCodexQuota } from './codex-quota.js';
import { AgentRoster, employeeAgentStep, locateAgent } from './agents.js';
import type { AgentKind } from './agent-definitions.js';
import { HostRegistry } from './hosts.js';
import { EngineeringPatrol } from '../business/engineering/index.js';
import { SecretaryAgent } from './secretary-agent.js';
import { Voice } from './voice.js';
import { ImChannels } from './im-channels.js';
import { discoverWorkspaces } from './project-discovery.js';
import { Operations } from '../business/editorial/index.js';
import { defaultSkillDirectory } from './skills.js';
import { knowLeafSignals } from './knowleaf.js';
import { pickFolder } from './folder-picker.js';

const usage = `perpetua employee start [PORT]
perpetua employee backup DIRECTORY
perpetua employee verify-backup DIRECTORY
perpetua employee restore-backup BUNDLE NEW_DIRECTORY
perpetua employee recovery-status DIRECTORY
perpetua employee recovery-check DIRECTORY
perpetua employee command COMMAND_JSON
perpetua employee status
perpetua employee ideas|inbox
perpetua employee schema [owner-command|owner-message|owner-message-confirmation|node-event|fixture-source-event]
perpetua employee sources
perpetua employee ingest SOURCE_ID EVENT_JSON
perpetua employee audit|events|reports|briefs|finance|feedback|observations|attention|memories [AFTER_SEQUENCE]
perpetua employee experiment-assessments [AFTER_SEQUENCE]
perpetua employee publication-reach [AFTER_SEQUENCE]
perpetua employee wechat-read JSON_FILE
perpetua employee wechat-reads [AFTER_SEQUENCE]
perpetua employee wechat-backfills [AFTER_SEQUENCE]
perpetua employee wechat-reach [AFTER_SEQUENCE]
perpetua employee owner-message|confirm-owner-message JSON_FILE
perpetua employee owner-messages [AFTER_SEQUENCE]
perpetua employee export-project PROJECT_ID
perpetua employee discover-projects
perpetua employee import-projects all|WORKSPACE...
perpetua employee workspace-settings
perpetua employee set-project-roots ROOT...|none
perpetua employee set-session-reuse-days DAYS
perpetua employee pin-session PROJECT_ID codex|claude|dsh SESSION_ID
perpetua employee unpin-session PROJECT_ID
perpetua employee push-signals JSON_FILE
perpetua employee push-knowleaf KNOWLEAF_DB
perpetua employee signals [YYYY-MM-DD]
perpetua employee operations
perpetua employee engineering [PROJECT_ID]
perpetua employee notifications
perpetua employee retry-notification FEED_SEQUENCE
perpetua employee engineering-setup|article-published|article-window JSON_FILE
perpetua employee retry-draft DRAFT_ID
perpetua employee schedule-topics PROJECT_ID HH:MM|off
perpetua employee wechat-topics PROJECT_ID
perpetua employee catch-up-topics PROJECT_ID

Environment: PERPETUA_EMPLOYEE_DB, PERPETUA_OWNER_ID, PERPETUA_CONTROL_TOKEN, PERPETUA_CONTROL_PORT,
PERPETUA_LOCAL_SLOTS, PERPETUA_LOCAL_PROJECTS, PERPETUA_REQUIRE_LOCAL_NODE_GRANTS,
PERPETUA_DSH_BRIDGE_TOKEN, PERPETUA_DSH_BRIDGE_SOURCE, PERPETUA_DSH_BRIDGE_PROJECT,
PERPETUA_DSH_TEXT_BIN, PERPETUA_DSH_TEXT_PROVIDER, PERPETUA_LOCAL_PLANNER_PORT, PERPETUA_LOCAL_SERVICE_PROBE_PORT,
PERPETUA_WECHAT_ACCOUNT_ID, PERPETUA_WECHAT_ACCESS_TOKEN, PERPETUA_WORKSPACE_ROOT, PERPETUA_CODEX_BIN,
PERPETUA_CLAUDE_BIN, ANTHROPIC_API_KEY,
PERPETUA_AGENT_CLAUDE_BIN, PERPETUA_AGENT_CODEX_BIN, PERPETUA_AGENT_DSH_BIN, DSH_HOME, PERPETUA_SSH_CONFIG`;

function portNumber(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error('Invalid control port');
  return Number(value);
}

function print(value: unknown): void { process.stdout.write(JSON.stringify(value) + '\n'); }

function employeeDatabasePath() {
  return resolve(process.env.PERPETUA_EMPLOYEE_DB ?? join(homedir(), '.perpetua', 'employee.sqlite'));
}

function acquireDirectoryLock(directory: string) {
  // SQLite releases this OS lock when the owning process exits.
  const lock = new DatabaseSync(join(directory, '.employee-daemon-lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    throw new Error('Could not acquire the employee data directory lock', { cause: error });
  }
}

// A credential the whole local control surface hangs on: long enough that guessing it is not a thing a person does in
// an afternoon, and only visible ASCII so it survives every launcher and shell that passes it along.
const usableControlToken = (token: string) => /^[\x21-\x7e]{32,}$/.test(token);
/** The desktop credential lives beside the database so local integrations keep working across launches, and so the
 * workbench reconnects to an existing daemon instead of a token that changed with the last start. A file that is not a
 * plain file of this user, or that anyone else can read, is not used as it stands. */
function desktopControlToken(directory: string): string {
  const file = join(directory, 'control-token');
  const fresh = () => randomBytes(32).toString('hex') + '\n';
  const write = (token: string) => { writeFileSync(file, token, { flag: 'wx', mode: 0o600 }); return token.trim(); };
  const replace = (why: string) => {
    rmSync(file, { force: true });
    process.stderr.write('[control-token] ' + why + '; wrote a new one\n');
    return write(fresh());
  };
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return write(fresh());
  }
  if (!stats.isFile() || stats.isSymbolicLink() || (process.platform !== 'win32' && stats.uid !== process.getuid?.()))
    return replace('the stored control token is not a plain file of this user');
  const stored = readFileSync(file, 'utf8').trim();
  if (!usableControlToken(stored)) return replace('the stored control token was unreadable');
  // Owner-only: another local account reading it would get the same control over every department.
  if (process.platform !== 'win32' && (stats.mode & 0o077)) {
    chmodSync(file, 0o600);
    process.stderr.write('[control-token] closed up the stored control token to owner-only\n');
  }
  return stored;
}

async function start(path: string, port: number, ownerId: string, configuredToken: string | undefined, desktop = false): Promise<void> {
  captureDaemonClaudeReviewAuthorization();
  if (await isBundleDatabase(path)) throw new Error('Use restore-backup to stage an Employee backup bundle');
  const slots = Number(process.env.PERPETUA_LOCAL_SLOTS ?? '2');
  if (!Number.isInteger(slots) || slots < 1 || slots > 16) throw new Error('PERPETUA_LOCAL_SLOTS must be an integer from 1 to 16');
  const rawRescan = process.env.PERPETUA_WORK_RESCAN_MS ?? '5000';
  if (!/^\d+$/.test(rawRescan) || !Number.isSafeInteger(Number(rawRescan)) || Number(rawRescan) > 60_000
    || (Number(rawRescan) !== 0 && Number(rawRescan) < 250)) {
    throw new Error('PERPETUA_WORK_RESCAN_MS must be 250–60000, or 0 for event-only testing');
  }
  const workTransitions = new WorkWake();
  const workSchedule = { wake: workTransitions, fallbackMs: Number(rawRescan) || null };
  let stopWorkTransitions: (() => void) | undefined;
  const requireGrants = process.env.PERPETUA_REQUIRE_LOCAL_NODE_GRANTS ?? '0';
  if (!['0', '1'].includes(requireGrants)) throw new Error('PERPETUA_REQUIRE_LOCAL_NODE_GRANTS must be 0 or 1');
  const projects = process.env.PERPETUA_LOCAL_PROJECTS?.split(',').map(projectId => ({ ownerId, projectId: id.parse(projectId.trim()) }));
  const [dshToken, dshSource, dshProject] = [process.env.PERPETUA_DSH_BRIDGE_TOKEN, process.env.PERPETUA_DSH_BRIDGE_SOURCE,
    process.env.PERPETUA_DSH_BRIDGE_PROJECT];
  let dsh: Parameters<typeof controlServer>[1]['dsh'];
  if (dshToken !== undefined || dshSource !== undefined || dshProject !== undefined) {
    if (!dshToken || !dshSource || !dshProject) throw new Error('Set the DSH bridge token, source and project together');
    dsh = { token: dshToken, sourceId: id.parse(dshSource), projectId: id.parse(dshProject) };
  }
  const dshText = configuredDshText();
  const workspace = configuredWorkspaceSnapshot(ownerId, process.env.PERPETUA_WORKSPACE_ROOT);
  const codex = configuredCodexText(process.env.PERPETUA_CODEX_BIN);
  const claude = configuredClaudeText(process.env.PERPETUA_CLAUDE_BIN, process.env.ANTHROPIC_API_KEY);
  const env = process.env;
  const agentBins = {
    claude: locateAgent(env.PERPETUA_AGENT_CLAUDE_BIN, 'claude'),
    codex: locateAgent(env.PERPETUA_AGENT_CODEX_BIN, 'codex'),
    dsh: locateAgent(env.PERPETUA_AGENT_DSH_BIN, 'dsh'),
  };
  const wechatAccount = process.env.PERPETUA_WECHAT_ACCOUNT_ID;
  const wechatToken = process.env.PERPETUA_WECHAT_ACCESS_TOKEN;
  if ((wechatAccount === undefined) !== (wechatToken === undefined)) throw new Error('Set the WeChat account and access token together');
  const wechat = wechatAccount === undefined ? undefined : wechatReader(wechatAccount, wechatToken!);
  const plannerPort = process.env.PERPETUA_LOCAL_PLANNER_PORT;
  const localPlanner = plannerPort === undefined ? undefined : { ownerId, plan: loopbackModelPlanner(portNumber(plannerPort)) };
  const probePort = process.env.PERPETUA_LOCAL_SERVICE_PROBE_PORT;
  const healthProbe = probePort === undefined ? undefined : { ownerId, port: portNumber(probePort) };
  if (healthProbe?.port === 0) throw new Error('PERPETUA_LOCAL_SERVICE_PROBE_PORT must name a listening service');
  process.umask(0o077);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = acquireDirectoryLock(directory);
  let storage: Storage | undefined;
  let server: ReturnType<typeof controlServer> | undefined;
  let channels: ImChannels | undefined;
  let stopping = false;
  const controller = new AbortController();
  let drainDeadline: ReturnType<typeof setTimeout> | undefined;
  const armDrainDeadline = () => {
    // Do not unlock storage under a still-running worker. If cooperative drain fails, the
    // process exits while holding the lock; startup reconciliation handles unknown receipts.
    drainDeadline ??= setTimeout(() => {
      process.stderr.write('Perpetua runtime drain deadline exceeded\n');
      process.exit(1);
    }, 10_000).unref();
  };
  const stop = () => {
    armDrainDeadline();
    stopping = true;
    controller.abort();
    server?.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (desktop) {
    process.stdin.once('end', stop);
    process.stdin.resume();
  }
  try {
    const token = desktop ? desktopControlToken(directory) : configuredToken;
    if (!token || /[^\x21-\x7e]/.test(token)) throw new Error('Invalid Perpetua control token');
    storage = await Storage.open(path);
    if (stopping) return;
    const fixtureNode = localFixtureNode(slots, projects, ownerId, dshText !== undefined, requireGrants === '1');
    const codexNode = codexTextNode(workspaceSnapshotNode(fixtureNode, workspace), codex);
    const node = modelTextNode(codexNode, 'claudeText', claudeTextArgs, claude?.bin);
    const governance = new Governance(storage, systemClock, node, healthProbe, workspace);
    const artifacts = join(directory, 'employee-artifacts');
    const verifier = new FixtureVerifier(artifacts, healthProbe);
    await recoverDshCompletions(governance, ownerId, artifacts);
    await recoverModelTextCompletions(governance, ownerId, verifier);
    governance.recover();
    if (stopping) return;
    stopWorkTransitions = watchWorkTransitions(storage.db, workTransitions);
    const fixture = new FixtureAdapter(artifacts, systemClock, workspace);
    const dshAdapter = dshText ? new DshTextAdapter(dshText, join(directory, 'employee-dsh-state'), artifacts) : undefined;
    const runtime = new Runtime(governance, fixturePlanner, {
      readSnapshot: ref => readCodexSnapshot(artifacts, ref),
      start: (execution, control) => {
        if (execution.claudeText) return claude ? runClaudeText(artifacts, claude, execution, control.signal, control.snapshot?.text) : Promise.resolve({ state: 'unknown' });
        if (execution.codexText) return codex ? runCodexText(artifacts, codex, execution, control.signal, control.snapshot?.text) : Promise.resolve({ state: 'unknown' });
        return execution.dshText && dshAdapter ? dshAdapter.start(execution, control) : fixture.start(execution, control);
      },
    }, verifier, slots, undefined, localPlanner,
    codex ? signal => readCodexQuota(codex, signal) : undefined);
    const discover = (roots: string[], projects: string[]) => discoverWorkspaces({
      home: homedir(), dshHome: process.env.DSH_HOME || undefined, roots, projects, dataDirectory: directory });
    const agents = new AgentRoster(storage.db, ownerId, { bins: agentBins,
      codexApi: env.PERPETUA_AGENT_CODEX_BILLING === 'api' && Boolean(env.PERPETUA_AGENT_CODEX_BIN && agentBins.codex),
      skills: process.env.PERPETUA_AGENT_SKILLS || defaultSkillDirectory(),
      ...(process.env.PERPETUA_LOCAL_SLOTS ? { engineeringRunningCap: slots } : {}) });
    new EmployeeTeam(storage.db,ownerId).initializeDefaults();
    const workspaceRegistry = new WorkspaceRegistry(storage.db,ownerId,{dataDirectory:directory,executionSlots:slots});
    workspaceRegistry.recoverLaunching();
    try { workspaceRegistry.shareDuplicateEvidence(); } catch { /* Disk space only: the evidence is intact either way. */ }
    for (const employee of new EmployeeTeam(storage.db,ownerId).overview().employees) {
      if (employee.status !== 'retired') workspaceRegistry.employeeHome(employee.id);
    }
    storage.db.prepare("UPDATE department_calls SET state='unknown' WHERE owner_id=? AND state='held'").run(ownerId);
    const checkQuota = (kind: string, signal?: AbortSignal) => agents.checkQuota(kind, signal);
    const operations = new Operations(storage.db, governance, ownerId, {
      workspaces:workspaceRegistry, checkQuota, wakeWork: workTransitions.wake, agentFor: (step, preferred) => agents.agentFor(step, preferred), skillFor: step => agents.skill(step),
      defaultWriterRuntime: () => agents.chosen('operations.writer'),
      explicitlyChosenReviewer:()=>agents.explicitChoice('operations.reviewer') });
    const ownWorkspaces = async () => {
      const settings = governance.workspaceSettings(ownerId);
      return (await discover(settings.roots, governance.projectWorkspaces(ownerId).map(project => project.workspace))).workspaces;
    };
    const rootProjects = new RootProjects(governance, ownerId, discover);
    const delivery = new EngineeringDelivery(storage.db, governance, ownerId, kind => agents.agentFor('engineering', kind), checkQuota,
      undefined, undefined, { workspaces:workspaceRegistry, discover: ownWorkspaces, defaultRuntime: () => agents.chosen('engineering'),
        // An explicit PERPETUA_LOCAL_SLOTS still caps engineering below the Owner's setting.
        ...(process.env.PERPETUA_LOCAL_SLOTS ? { maxRunningCap: slots } : {}),
        defaultWriterRuntime: () => agents.chosen('operations.writer'), agentFor: kind => {
        const bin = agentBins[kind];
        return bin ? { kind, bin } : undefined;
      } });
    const patrol = new EngineeringPatrol(storage.db, governance, ownerId, { discover: ownWorkspaces, delivery });
    // A week after a draft's ticket is Done or Cancelled, its call process files go; the conclusion and frozen material stay.
    const pruneDraftEvidence = () => {
      try {
        pruneClosedDraftEvidence(delivery.board({ drafts: operations.drafts(-1) }, true), workspaceRegistry, Date.now());
      } catch { /* Disk space only: retried on the next pass. */ }
    };
    pruneDraftEvidence();
    setInterval(pruneDraftEvidence, 6 * 3_600_000).unref();
    const prototype: PrototypeBridge = {
      submitIdempotent: true,
      submit: async request => {
        if (request.ownerId !== ownerId) throw new PrototypeNotStarted('prototype_owner_mismatch');
        const parentCurrent=() => !request.signal?.aborted && !!storage!.db.prepare(`SELECT 1 FROM idea_explorations
          WHERE owner_id=? AND id=? AND stopped_at IS NULL AND finished_at IS NULL AND deadline>?`)
          .get(ownerId,request.explorationId,Date.now());
        if (!parentCurrent()) throw new PrototypeNotStarted('prototype_parent_stopped');
        let result: Awaited<ReturnType<typeof delivery.dispatch>>;
        try {
          result = await delivery.dispatch({ projectId: request.scope.projectId, goal: request.scope.goal,
            ...(request.scope.employeeId ? { employeeId: request.scope.employeeId } : {}),
            operationId: request.operationId, correlationId: request.explorationId,parentExplorationId:request.explorationId,
            session: { mode: 'new' }, workspace: 'worktree' });
        } catch (error) {
          // Input validation rejects the request before any engineering work exists.
          if (error instanceof ZodError) throw new PrototypeNotStarted('prototype_scope_invalid');
          throw error;
        }
        if (result.status === 'denied') throw new PrototypeNotStarted(result.reason);
        if (!result.reportId) throw new Error('prototype_dispatch_receipt_missing');
        if (!parentCurrent()) {
          const job=storage!.db.prepare('SELECT attempt FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(ownerId,result.reportId);
          if (job) delivery.cancel({reportId:result.reportId,attempt:Number(job.attempt),note:'父探索已暂停或取消'});
        }
        return { reportId: result.reportId };
      },
      find: (owner,operationId) => {
        if (owner !== ownerId) return undefined;
        const job=storage!.db.prepare(`SELECT report_id FROM engineering_delivery WHERE owner_id=? AND operation_id=?
          AND json_extract(goal,'$.parentExplorationId') IS NOT NULL`).get(ownerId,operationId);
        return job ? {reportId:String(job.report_id)} : undefined;
      },
      inspect: (owner,reportId) => {
        if (owner !== ownerId) return { state: 'unknown', reason: 'prototype_owner_mismatch' };
        return engineeringPrototypeStatus(storage!.db,owner,reportId);
      },
      stop: (owner,reportId,reason) => {
        if (owner !== ownerId) throw new Error('prototype_owner_mismatch');
        const job = storage!.db.prepare('SELECT attempt FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(ownerId,reportId);
        if (job) delivery.cancel({ reportId, attempt: Number(job.attempt), note: reason });
      },
    };
    const exploration = new IdeaExploration(storage.db,governance,{ workspaces:workspaceRegistry, checkQuota, agentFor: preferred => agents.agentFor('lab',preferred), prototype, backgroundTurns:true });
    const hosts = new HostRegistry(storage.db, ownerId, { sshConfigPath: process.env.PERPETUA_SSH_CONFIG || undefined });
    const secretary = new SecretaryAgent(storage.db, governance, ownerId, { workspaces:workspaceRegistry, checkQuota, agent: () => {
      const assigned=new EmployeeTeam(storage!.db,ownerId).resolveRecipient({role:'secretary'});
      return assigned.status === 'resolved' ? agents.agentFor('secretary',assigned.employee.runtime ?? undefined) : undefined;
    },
      workspace: join(directory, 'secretary'), discover: ownWorkspaces, wakeWork: workTransitions.wake,
      delivery, operations, exploration,
      notificationsEnabled: () => process.env.PERPETUA_NOTIFY !== '0',
      dispatch: (input,recordAcceptance) => delivery.dispatch(input,recordAcceptance), deliveries: projectId => delivery.overview(projectId) });
    // The speech key lives beside the database, not in it, so backups do not carry it.
    const voice = new Voice({ path: join(dirname(path), 'voice.json') });
    // The app secret lives beside the database, not in it, so backups do not carry it.
    channels = new ImChannels(storage.db, ownerId, { path: join(dirname(path), 'channels.json'),
      imageBase: () => secretary.workspacePath(),
      say: (text, messageId, images, origin) => {
        const state = runtime.health().state;
        if (state !== 'ready' && state !== 'degraded') throw new Error('runtime_not_ready');
        return secretary.say(text, messageId, images, origin);
      } });
    const designWork = new DesignWork({db:storage.db,owner:ownerId,governance,team:delivery.team,
      agent:(preferred,role)=>{
        const step=employeeAgentStep[role ?? ''] ?? 'engineering';
        const kind=preferred ?? agents.chosen(step);
        const resolve=(k:AgentKind)=>k==='claude' ? (claude ? {kind:k,bin:claude.bin} : undefined) : agents.agentFor(step,k);
        // Meetings are text only. When a person's tool has no text path here (Claude Code without the text
        // adapter), they still take part through a tool that does, rather than dropping out of every meeting.
        const own=resolve(kind);
        if(own) return own;
        // A stand-in that looks out of quota would only fail the meeting's next call, so it goes last.
        const order=(['codex','dsh'] as AgentKind[]).filter(k=>k!==kind)
          .sort((a,b)=>Number(agents.looksUsable(b))-Number(agents.looksUsable(a)));
        const standIn=order.map(resolve).find(Boolean);
        return standIn && {...standIn,standIn:kind};
      },
      invoke:designAdapter(claude),checkQuota,slots,wake:workTransitions.wake,
      dispatch:(input,accept)=>delivery.dispatch(input,accept)});
    designWork.recover();
    const ticketTrash = new TicketTrash(storage.db, governance, ownerId);
    const control = { ownerId, token, ticketTrash, designWork, dsh, wechat, discover, operations, agents, hosts, secretary, voice, channels, delivery, rootProjects, exploration,
      workStatus: (key: string) => ticketStatus(storage!.db, ownerId, key, Date.now(), {
        draft: draftId => operations.draftStatus(draftId), idea: ideaId => exploration.list(ownerId, ideaId)[0],
      }),
      ...(process.platform === 'darwin' ? { pickFolder } : {}),
      workspaces:workspaceRegistry, runtimeHealth: () => runtime.health(), executionCapacity:()=>({...executionCapacity(storage!.db,ownerId),limit:slots,providerLimit:2}),
      skills: process.env.PERPETUA_AGENT_SKILLS || defaultSkillDirectory() };
    const statsReader = (projectId: string, accountId: string) => operations.wechatStatsReader(projectId, accountId)
      ?? (control.wechat?.accountId === accountId ? control.wechat : undefined);
    server = controlServer(governance, control);
    // The desktop daemon keeps one fixed address so local integrations can find it; say which process blocked it.
    const bound = once(server, 'listening');
    server.listen(port, '127.0.0.1');
    await bound.catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      throw new Error('127.0.0.1:' + port + ' is already in use. Close the other Perpetua instance, or set '
        + 'PERPETUA_CONTROL_PORT to a free port.', { cause: error });
    });
    const closed = once(server, 'close');
    print({ kind: 'employee.listening', address: server.address(), ...(desktop ? { desktopToken: token } : {}) });
    if (stopping) server.close();
    // Engineering tickets close when their PRs merge: the local gh is asked every few minutes.
    const pullRequests = new TicketPullRequestWatcher(storage.db, ownerId, delivery);
    // 内容创作部 drafts and 实验室 explorations get their ticket keys shortly after they start.
    const ticketIndex = new TicketIndex(storage.db, ownerId);
    let indexedAt = -Infinity;
    const observers: RuntimeObserver[] = [
      { id:'design-work',work:workSchedule,step:signal=>designWork.next(signal) },
      { id: 'github-releases', step: signal => observeGitHubReleases(governance, ownerId, signal) },
      { id: 'root-projects', step: () => rootProjects.due() },
      { id: 'pull-request-watch', step: signal => pullRequests.next(signal) },
      { id: 'ticket-index', step: async () => {
        if (Date.now() - indexedAt < 15_000) return false;
        indexedAt = Date.now();
        return governance.departmentTransaction(() => ticketIndex.indexDepartmentRecords()) > 0;
      } },
      { id: 'wechat-stats', step: signal => governance.synchronizeWechat(ownerId, statsReader, signal) },
      { id: 'idea-exploration', work: workSchedule, step: signal => exploration.tick(signal,false) },
      { id: 'idea-reconciliation', work: workSchedule, step: signal => exploration.reconcileInFlight(signal) },
      { id: 'scheduled-topics', step: signal => operations.runDueRounds(signal) },
      { id: 'requested-topics', work: workSchedule, step: signal => operations.runRequestedRounds(signal) },
      // Scope fences and the shared admission gate still serialize conflicting writes. More than one
      // picker keeps a provider preflight or another project's review from owning this entire department.
      ...Array.from({length:Math.max(2,Math.min(slots,4))},(_,i):RuntimeObserver=>({
        id:'draft-writing-'+(i+1),work:workSchedule,
        step:signal=>operations.writeChosenDrafts(signal,{separateRecoveryAndReview:true}),
      })),
      { id: 'draft-reconciliation',work:workSchedule,step:signal=>operations.checkUnknownDrafts(signal) },
      { id: 'draft-upload', work: workSchedule, step: signal => operations.publishApproved(signal) },
      { id: 'article-followup', step: signal => operations.followup.due(statsReader, signal) },
      ...Array.from({ length: maxRunningLimit }, (_, slot): RuntimeObserver => ({
        id: 'engineering-' + (slot + 1), work: workSchedule, step: signal => delivery.next(signal, slot),
      })),
      { id: 'worktree-cleanup', step: signal => delivery.cleanupWorktrees(signal) },
      { id: 'engineering-patrol', step: signal => patrol.runDue(signal) },
      { id: 'engineering-answers', work: workSchedule, step: async () => patrol.applyAnswers() },
      { id: 'secretary-answer', step: signal => secretary.answerNext(signal) },
      { id: 'secretary-live-readonly-answer', step: signal => secretary.answerNextLiveReadOnly(signal) },
      { id: 'secretary-readonly-reconciliation', step: signal => secretary.reconcileReadOnlyOwnerTurns(signal) },
      { id: 'secretary-relay', step: () => secretary.relayNext() },
      { id: 'secretary-voice', step: () => secretary.speakNext() },
      { id: 'secretary-brief', step: signal => secretary.writeBrief(signal) },
      { id: 'desktop-notifications', step: () => secretary.notifyNext() },
      { id: 'owner-dispatch', step: signal => secretary.dispatchNextExplicitWork(signal) },
      { id: 'pika-delegated-commands', work: { ...workSchedule, nextWakeAt: () => secretary.nextDelegationCheckAt() },
        step: signal => secretary.dispatchNextDelegation(signal) },
      { id: 'im-intake', step: () => channels!.admitNext() },
      { id: 'im-reply-delivery', step: signal => channels!.deliverNext('reply',signal) },
      { id: 'im-proactive-delivery', step: signal => channels!.deliverNext('proactive',signal) },
    ];
    const run = runtime.run(controller.signal, observers, armDrainDeadline, workSchedule);
    // Connected only after the startup receipt: the desktop reads that first line of stdout.
    if (!stopping && runtime.health().state !== 'fatal') void channels.start().catch(error => process.stderr.write(`[feishu error] ${(error as Error).message}\n`));
    const settled = await Promise.allSettled([closed.finally(() => { armDrainDeadline(); controller.abort(); }), run.catch(error => {
      stop();
      throw error;
    })]);
    for (const result of settled) if (result.status === 'rejected') throw result.reason;
  } finally {
    if (desktop) {
      process.stdin.removeListener('end', stop);
      process.stdin.pause();
    }
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    try { await channels?.stop(); }
    finally {
      stopWorkTransitions?.();
      try { storage?.close(); } finally { lock.close(); if (drainDeadline) clearTimeout(drainDeadline); }
    }
  }
}

export async function employee([action, argument, eventPath, ...rest]: string[]): Promise<void> {
  if (!action || action === 'help' || action === '--help') {
    process.stdout.write(usage + '\n');
    return;
  }
  if (action === 'schema') {
    if (argument === 'node-event') print(nodeEventJsonSchema());
    else if (argument === 'owner-message' || argument === 'owner-message-confirmation') print(ownerMessageJsonSchema(argument === 'owner-message-confirmation'));
    else if (argument === 'fixture-source-event') print(fixtureSourceEventJsonSchema());
    else if (!argument || argument === 'owner-command') print(ownerCommandJsonSchema());
    else throw new Error('Unknown employee schema');
    return;
  }
  if (action === 'backup' || action === 'verify-backup') {
    if (!argument) throw new Error('Specify an employee backup directory');
    const destination = resolve(argument);
    if (action === 'verify-backup') {
      print(await verifyBackupBundle(destination));
      return;
    }
    process.umask(0o077);
    const path = employeeDatabasePath();
    const lock = acquireDirectoryLock(dirname(path));
    try {
      print(await createBackupBundle(path, destination));
    } finally {
      lock.close();
    }
    return;
  }
  if (action === 'restore-backup') {
    if (!argument || !eventPath) throw new Error('Specify a backup bundle and a new recovery directory');
    process.umask(0o077);
    print(await stageBackupRestore(resolve(argument), resolve(eventPath)));
    return;
  }
  if (action === 'recovery-status') {
    if (!argument) throw new Error('Specify a staged recovery directory');
    print(inspectBackupRestore(resolve(argument), id.parse(process.env.PERPETUA_OWNER_ID ?? 'owner')));
    return;
  }
  if (action === 'recovery-check') {
    if (!argument) throw new Error('Specify a staged recovery directory');
    const directory = resolve(argument);
    const probe = process.env.PERPETUA_LOCAL_SERVICE_PROBE_PORT;
    const port = probe === undefined ? undefined : portNumber(probe);
    if (port === 0) throw new Error('PERPETUA_LOCAL_SERVICE_PROBE_PORT must name a listening service');
    process.umask(0o077);
    const lock = acquireDirectoryLock(directory);
    try {
      print(await checkStagedRestore(directory, id.parse(process.env.PERPETUA_OWNER_ID ?? 'owner'), port));
    } finally { lock.close(); }
    return;
  }
  // The macOS launcher owns this child through its private stdin/stdout pipes.
  const desktop = action === 'start' && process.env.PERPETUA_DESKTOP_CHILD === '1';
  const token = process.env.PERPETUA_CONTROL_TOKEN;
  if (!desktop && (!token || /[^\x21-\x7e]/.test(token))) {
    throw new Error('PERPETUA_CONTROL_TOKEN must be a nonempty visible ASCII token');
  }
  const port = portNumber((action === 'start' ? argument : undefined) ?? process.env.PERPETUA_CONTROL_PORT ?? '7431');
  if (action === 'start') {
    await start(employeeDatabasePath(), port, id.parse(process.env.PERPETUA_OWNER_ID ?? 'owner'), token, desktop);
    return;
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let route: string;
  let request: RequestInit = { headers };
  switch (action) {
    case 'command':
      if (!argument) throw new Error('Specify a command JSON file');
      route = 'commands';
      request = {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: readFileSync(argument, 'utf8'),
      };
      break;
    case 'owner-message':
    case 'confirm-owner-message':
      if (!argument) throw new Error('Specify a conversation JSON file');
      route = action === 'owner-message' ? 'owner-messages' : 'owner-messages/confirm';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: readFileSync(argument, 'utf8') };
      break;
    case 'wechat-read':
      if (!argument) throw new Error('Specify a WeChat read request JSON file');
      route = 'wechat/read';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: readFileSync(argument, 'utf8') };
      break;
    case 'wechat-reads':
      route = `wechat/reads?after=${encodeURIComponent(argument ?? '0')}`;
      break;
    case 'wechat-backfills':
      route = `wechat/backfills?after=${encodeURIComponent(argument ?? '0')}`;
      break;
    case 'wechat-reach':
      route = `wechat/reach?after=${encodeURIComponent(argument ?? '0')}`;
      break;
    case 'ingest':
      if (!argument || !eventPath) throw new Error('Specify a fixture source ID and event JSON file');
      route = `fixture-sources/${id.parse(argument)}/events`;
      request = {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: readFileSync(eventPath, 'utf8'),
      };
      break;
    case 'status':
    case 'ideas':
    case 'inbox':
    case 'sources':
      route = action;
      break;
    case 'push-signals':
    case 'push-knowleaf': {
      if (!argument) throw new Error(action === 'push-signals' ? 'Specify a reading signal JSON file' : 'Specify a KnowLeaf database');
      route = 'reading-signals';
      const signals = action === 'push-signals' ? readFileSync(argument, 'utf8') : JSON.stringify({ signals: knowLeafSignals(resolve(argument)) });
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: signals };
      break;
    }
    case 'signals':
      route = 'reading-signals' + (argument ? '?day=' + encodeURIComponent(argument) : '');
      break;
    case 'engineering-setup':
    case 'article-published':
    case 'article-window':
    case 'retry-draft':
      if (!argument) throw new Error('Specify a JSON file, or the interrupted draft ID for retry-draft');
      route = { 'engineering-setup':'engineering/scope', 'article-published':'operations/article',
        'article-window':'operations/window', 'retry-draft':'operations/retry-draft' }[action];
      request = { method:'POST', headers:{ ...headers, 'Content-Type':'application/json' },
        body:action === 'retry-draft' ? JSON.stringify({ draftId:argument }) : readFileSync(argument,'utf8') };
      break;
    case 'operations':
    case 'notifications':
    case 'engineering':
      route = action === 'notifications' ? 'secretary/notifications'
        : action === 'engineering' ? 'engineering' + (argument ? '?projectId=' + encodeURIComponent(id.parse(argument)) : '') : 'operations';
      break;
    case 'retry-notification':
      if (!argument || !/^[1-9][0-9]*$/.test(argument) || !Number.isSafeInteger(Number(argument))) {
        throw new Error('Specify a positive notification feed sequence');
      }
      route = 'secretary/notifications/retry';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ feedSequence: Number(argument) }) };
      break;
    case 'schedule-topics':
      if (!argument || !eventPath) throw new Error('Specify the WeChat channel project ID and HH:MM or off');
      route = 'operations/schedule';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: argument, time: eventPath === 'off' ? null : eventPath }) };
      break;
    case 'wechat-topics':
      if (!argument) throw new Error('Specify the WeChat channel project ID');
      if (eventPath) throw new Error('Topic rounds read the past 24 hours. Run wechat-topics PROJECT_ID without a date.');
      route = 'operations/wechat-topics';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: argument }) };
      break;
    case 'catch-up-topics':
      if (!argument) throw new Error('Specify the WeChat channel project ID');
      if (eventPath) throw new Error('Catch-up runs today\'s scheduled round. Run catch-up-topics PROJECT_ID without a date.');
      route = 'operations/wechat-topics/catch-up';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: argument }) };
      break;
    case 'discover-projects':
      route = 'project-discovery';
      break;
    case 'import-projects': {
      if (!argument) throw new Error('Specify all or one or more discovered workspace paths');
      let workspaces: (string | { workspace: string; projectId: string })[] = [argument, eventPath, ...rest]
        .filter((value): value is string => value !== undefined).map(path => resolve(path));
      if (argument === 'all') {
        const found = await fetch(`http://127.0.0.1:${port}/v1/project-discovery`, { headers, signal: AbortSignal.timeout(30_000) });
        const discovery = await found.json() as {
          projects?: { workspace: string; suggestedProjectId: string; registeredProjectId: string | null }[];
        };
        if (!found.ok) {
          print(discovery);
          process.exitCode = 1;
          return;
        }
        workspaces = (discovery.projects ?? []).filter(project => !project.registeredProjectId)
          .map(project => ({ workspace: project.workspace, projectId: project.suggestedProjectId }));
        if (!workspaces.length) {
          print({ results: [] });
          return;
        }
      }
      route = 'project-discovery/import';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaces }) };
      break;
    }
    case 'workspace-settings':
      route = 'workspace-settings';
      break;
    case 'set-project-roots':
    case 'set-session-reuse-days': {
      if (!argument) throw new Error(action === 'set-project-roots' ? 'Specify one or more root directories, or none' : 'Specify a number of days');
      const days = Number(argument);
      if (action === 'set-session-reuse-days' && !(days > 0)) throw new Error('Specify a positive number of days');
      const current = await fetch(`http://127.0.0.1:${port}/v1/workspace-settings`, { headers, signal: AbortSignal.timeout(10_000) });
      const settings = await current.json() as { roots: string[]; sessionReuseMaxAgeMs: number; version: number };
      if (!current.ok) {
        print(settings);
        process.exitCode = 1;
        return;
      }
      const values = [argument, eventPath, ...rest].filter((value): value is string => value !== undefined);
      const next = action === 'set-project-roots'
        ? { roots: values[0] === 'none' ? [] : values.map(path => resolve(path)), sessionReuseMaxAgeMs: settings.sessionReuseMaxAgeMs }
        : { roots: settings.roots, sessionReuseMaxAgeMs: Math.round(days * 24 * 60 * 60 * 1000) };
      route = 'workspace-settings';
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: settings.version, ...next }) };
      break;
    }
    case 'pin-session':
    case 'unpin-session':
      if (!argument || (action === 'pin-session' && (!eventPath || !rest[0]))) {
        throw new Error(action === 'pin-session' ? 'Specify a project ID, tool and session ID' : 'Specify a project ID');
      }
      route = `projects/${id.parse(argument)}/session-pin`;
      request = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: action === 'pin-session' ? { tool: eventPath, sessionId: rest[0] } : null }) };
      break;
    case 'export-project':
      if (!argument) throw new Error('Specify a project ID to export');
      route = 'export-project/' + id.parse(argument);
      break;
    case 'audit':
    case 'events':
    case 'reports':
    case 'briefs':
    case 'finance':
    case 'feedback':
    case 'experiment-assessments':
    case 'publication-reach':
    case 'owner-messages':
    case 'attention':
    case 'memories':
    case 'observations':
      route = `${action}?after=${encodeURIComponent(argument ?? '0')}`;
      break;
    default:
      throw new Error('Unknown employee command. Run perpetua employee --help.');
  }
  const response = await fetch(`http://127.0.0.1:${port}/v1/${route}`, { ...request,
    signal: AbortSignal.timeout(action === 'wechat-topics' || action === 'catch-up-topics' ? 11 * 60_000 : action === 'wechat-read' ? 50_000 : action.endsWith('-projects') ? 30_000 : 10_000) });
  const result = await response.json();
  print(result);
  if (!response.ok || result.verdict === 'deny' || result.decision?.verdict === 'deny') process.exitCode = 1;
}
