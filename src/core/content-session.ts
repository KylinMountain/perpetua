import { executionAdmissionWaits } from './execution-protocol.js';
import { DepartmentUnavailable } from './resource-budget.js';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { processExited, type AgentSessionTurn, type NativeSessionReceipt } from './agent-session-runner.js';
import { DshImageInputRejected, DshRateLimited } from './dsh-desktop.js';
import type { RecordUsage } from './resource-budget.js';
import type { ArtifactRecord, SessionInput, SessionRecord, WorkspaceRegistry } from './workspace-registry.js';

export const contentDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const contentSegment = (value: string) => {
  if (!value || value === '.' || value === '..') throw new Error('invalid_content_identity');
  return encodeURIComponent(value);
};
export class ContentSessionBlocked extends Error {
  constructor(readonly reason: string) { super(reason); this.name = 'ContentSessionBlocked'; }
}

export function needsNativeCall(registry: WorkspaceRegistry | undefined, taskRef: string, operationId: string) {
  const use = registry?.sessionForOperation(operationId)?.uses.find(item => item.operationId === operationId);
  return !use || use.state === 'prepared';
}

type MaterialScope = { operationId: string; projectId: string; ideaId?: string; employeeId: string; taskRef: string; sessionRef?: string };
export function preserveContentMaterial(registry: WorkspaceRegistry | undefined, scope: MaterialScope,
  relativePath: string, value: unknown, name: string, options: { text?: boolean; sourceRef?: string; sourceDigest?: string; storage?: 'project' | 'registry' } = {}) {
  if (!registry) return undefined;
  return registry.saveArtifact({ ...scope, operationId: scope.operationId + ':' + name,
    relativePath, content: options.text ? String(value) : JSON.stringify(value, null, 2) + '\n',
    mediaType: options.text ? 'text/plain' : 'application/json', sourceRef: options.sourceRef, sourceDigest: options.sourceDigest,
    storage: options.storage });
}

export function contentExecutionDirectory(registry: WorkspaceRegistry | undefined, scope: MaterialScope,
  relativePath: string, _input: unknown, purpose: 'execution' | 'review' = 'execution') {
  if (!registry) return undefined;
  // An operation that already has a turn keeps the folder it started in, so a saved receipt can be replayed.
  const existing = registry.sessionForOperation(scope.operationId);
  if (existing?.uses.some(use => use.operationId === scope.operationId)) return registry.resolveProjectPath(scope.projectId, existing.cwd);
  // Every call of a project starts in the project's own folder, so the agent app groups them as one workspace.
  // Research on ideas runs in the lab's folder too: the lab is one workspace, each idea a session in it. The
  // idea's material stays in its own folder. The call itself is recorded with its material.
  if (scope.ideaId) registry.ideaDirectory(scope.projectId, scope.ideaId);
  const cwd = registry.projectDirectory(scope.projectId).path;
  preserveContentMaterial(registry, scope, relativePath + '/call.json',
    { projectId: scope.projectId, ideaId: scope.ideaId ?? null, taskRef: scope.taskRef, operationId: scope.operationId,
      purpose, cwd }, 'call');
  return cwd;
}

/** Preserve the actual files, including local media, rather than claiming that
 * a link or the reviewer's shortened HTML is a backup of the source material. */
export async function preserveDraftFiles(registry: WorkspaceRegistry | undefined, scope: MaterialScope,
  directory: string, relativePath: string, selected?: readonly { path: string; digest: string }[]) {
  if (!registry) return [];
  const expected = selected && new Map(selected.map(file => [file.path, file.digest]));
  const parents = new Set<string>();
  for (const path of expected?.keys() ?? []) {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) parents.add(parent);
  }
  if (!(await lstat(directory)).isDirectory()) throw new ContentSessionBlocked('draft_material_symlink');
  const root = await realpath(directory), manifest: Array<{ name: string; artifactRef: string; digest: string; bytes: number }> = [];
  const saved = new Map(registry.artifacts({ taskRef: scope.taskRef }).map(item => [item.operationId, item]));
  let bytes = 0;
  const walk = async (local: string, depth: number) => {
    if (depth > 8) throw new ContentSessionBlocked('draft_material_depth_limit');
    for (const entry of (await readdir(join(root, local), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      // Hidden directories hold tool state (a browser profile for screenshots, caches, virtualenvs), not material.
      if (entry.name === 'node_modules' || (entry.name.startsWith('.') && entry.isDirectory())) continue;
      const name = local ? local + '/' + entry.name : entry.name, path = join(root, name);
      if (expected && !expected.has(name) && !parents.has(name)) continue;
      if (entry.isSymbolicLink()) throw new ContentSessionBlocked('draft_material_symlink');
      if (entry.isDirectory()) { await walk(name, depth + 1); continue; }
      if (!entry.isFile()) throw new ContentSessionBlocked('draft_material_not_regular');
      const metadata = await lstat(path), canonical = await realpath(path);
      if (!metadata.isFile() || metadata.nlink !== 1 || canonical !== path || !canonical.startsWith(root + sep)) throw new ContentSessionBlocked('draft_material_outside_workspace');
      bytes += metadata.size;
      if (manifest.length >= 512 || bytes > 64 * 1024 * 1024) throw new ContentSessionBlocked('draft_material_size_limit');
      const content = await readFile(path), sourceDigest = createHash('sha256').update(content).digest('hex');
      if (expected && expected.get(name) !== sourceDigest) throw new ContentSessionBlocked('saved_draft_material_changed');
      const operationId = scope.operationId + ':file:' + contentDigest(name).slice(0, 24), previous = saved.get(operationId);
      if (previous && (!previous.available || previous.digest !== sourceDigest)) throw new ContentSessionBlocked('saved_draft_material_changed');
      const artifact = previous ?? registry.saveArtifact({ ...scope, operationId, storage:'registry',
        relativePath: relativePath + '/files/' + name.split('/').map(contentSegment).join('/'), content,
        mediaType: /\.(md|txt|html?|json|ya?ml|csv)$/i.test(name) ? 'text/plain' : 'application/octet-stream',
        sourceRef: canonical, sourceDigest });
      manifest.push({ name, artifactRef: artifact.id, digest: artifact.digest, bytes: artifact.size });
    }
  };
  await walk('', 0);
  if (expected && manifest.length !== expected.size) throw new ContentSessionBlocked('saved_draft_material_changed');
  preserveContentMaterial(registry, scope, relativePath + '/file-manifest.json', { kind: 'saved_files', files: manifest }, 'file-manifest', { storage:'registry' });
  return manifest;
}

/** Content/research glue only. Admission, usage and task completion remain in
 * their existing ledgers; the registry records identity and native receipts.
 * A replay reads the saved output before entering departmentCall again. */
export async function preservedAgentCall(options: {
  registry?: WorkspaceRegistry; session: SessionInput; relativePath: string; prompt: string; input: unknown; sources?: unknown;
  beforeStart?: () => void; onActivity?: () => void; prepareLaunch?:()=>Promise<void>; onSession?: (session: SessionRecord) => void;
  admit: (invoke: (record: RecordUsage) => Promise<string | undefined>, commitLaunch?: (callId:string)=>void,
    prepareLaunch?: ()=>Promise<void>) => Promise<string | undefined>;
  invoke: (turn: AgentSessionTurn, record: RecordUsage) => Promise<string | undefined>;
}): Promise<string | undefined> {
  const registry = options.registry, input = options.session;
  if (!registry) return options.admit(async record => {
    await options.prepareLaunch?.();
    options.beforeStart?.();
    return options.invoke({ cwd: input.cwd, sessionId: null, onStarted:options.onActivity }, record);
  });
  // Returning an old output is not resuming its context. Changed current memory
  // does not erase a completed receipt, and must not cause the same task call twice.
  const prior = registry.sessionForOperation(input.operationId);
  const priorUse = prior?.uses.find(use => use.operationId === input.operationId);
  if (prior && priorUse?.state === 'finished') {
    if (prior.employeeId !== input.employeeId || prior.projectId !== (input.projectId ?? null) || prior.ideaId !== (input.ideaId ?? null)
      || prior.backend !== input.backend || registry.resolveProjectPath(input.projectId!, prior.cwd) !== input.cwd || priorUse.executionRef !== (input.executionRef ?? null)
      || priorUse.attempt !== (input.attempt ?? null)) throw new ContentSessionBlocked('operation_scope_conflict');
    const receipt = priorUse.receipt;
    if (receipt?.outcome !== 'completed' || !receipt.outputRef) throw new ContentSessionBlocked('prior_execution_requires_reconciliation');
    const saved = registry.readArtifact(receipt.outputRef);
    if (saved.status !== 'read' || saved.encoding !== 'utf8') throw new ContentSessionBlocked('saved_execution_output_unavailable');
    options.onSession?.(prior);
    return saved.content;
  }
  const prepared = registry.beginSession(input);
  if (prepared.status === 'denied' || prepared.status === 'waiting') {
    if (executionAdmissionWaits(prepared.reason)) throw new DepartmentUnavailable(prepared.reason,registry.nowForAdmission()+5_000);
    throw new ContentSessionBlocked(prepared.reason);
  }
  if (prepared.status === 'replayed') {
    if (prepared.receipt.outcome !== 'completed' || !prepared.receipt.outputRef) throw new ContentSessionBlocked('prior_execution_requires_reconciliation');
    const saved = registry.readArtifact(prepared.receipt.outputRef);
    if (saved.status !== 'read' || saved.encoding !== 'utf8') throw new ContentSessionBlocked('saved_execution_output_unavailable');
    options.onSession?.(prepared.session);
    return saved.content;
  }
  const session = prepared.session;
  const scope = { operationId: input.operationId + ':' + session.sessionRef, projectId: input.projectId!, ideaId: input.ideaId,
    employeeId: input.employeeId, taskRef: input.taskRef, sessionRef: session.sessionRef };
  const materialPath = options.relativePath + '/sessions/' + contentSegment(session.sessionRef);
  // Keep private prompts, context, raw outputs and review receipts outside checkout roots.
  const save = (name: string, value: unknown, text = false) => preserveContentMaterial(registry, scope,
    materialPath + '/' + name + (text ? '.txt' : '.json'), value, name, { text, storage:'registry' })!;
  let invoked = false, returned = false, finished = false, raw = '', callId: string | undefined, native: NativeSessionReceipt | undefined;
  let launchCommitted=false, preparedLaunch:ReturnType<WorkspaceRegistry['prepareLaunch']>|undefined;
  const commitLaunch=(budgetId?:string)=>{
    const launch=(preparedLaunch??registry.prepareLaunch(session.sessionRef,input.operationId))(budgetId,options.beforeStart);
    if (launch.status !== 'ready') {
      const reason=launch.status==='replayed'?'execution_already_recorded':launch.reason;
      if(executionAdmissionWaits(reason)) throw new DepartmentUnavailable(reason,registry.nowForAdmission()+5_000);
      throw new ContentSessionBlocked(reason);
    }
    launchCommitted=true;
  };
  try {
    save('input', options.input);
    save('prompt', options.prompt, true);
    if (options.sources !== undefined) save('sources', options.sources);
    options.onSession?.(session);
    const output = await options.admit(async record => {
      callId = (record as RecordUsage & { callId?: string }).callId;
      // Test/local adapters that do not use the department budget hook still must register a launch.
      if (!launchCommitted) commitLaunch(callId);
      let activity=false;
      const turn: AgentSessionTurn = { cwd: input.cwd,
        onStarted:pid=>{
          if (activity) return;
          const observed=registry.recordNativeActivity(session.sessionRef,input.operationId,pid);
          if (observed!==true) return;
          activity=true;
          options.onActivity?.();
        },
        sessionId: input.independentReview ? null : session.nativeSessionId,
        ...(input.backend === 'dsh' ? {
          onDshTurn: checkpoint => registry.recordDshCheckpoint(session.sessionRef, input.operationId, checkpoint),
        } : {}),
        onNative: receipt => {
          const recorded = registry.recordNative(session.sessionRef, { ...receipt, operationId: input.operationId });
          if (recorded.status === 'denied') throw new ContentSessionBlocked(recorded.reason);
          native = receipt;
        } };
      invoked = true;
      // Once the agent's process has returned or is known to have exited, whatever fails afterwards has a known end.
      return Promise.resolve(options.invoke(turn, stdout => { raw = stdout; record(stdout); }))
        .then(value => { returned = true; return value; }, error => { if (processExited(error)) returned = true; throw error; });
    },commitLaunch,async()=>{await options.prepareLaunch?.();preparedLaunch=registry.prepareLaunch(session.sessionRef,input.operationId);});
    if (raw) save('native-output', raw, true);
    if (native) save('native-receipt', native);
    const outputArtifact = output === undefined ? undefined : save('output', output, true);
    const outcome = output === undefined ? 'unknown' as const : 'completed' as const;
    const result = registry.finishSession(session.sessionRef, { operationId: input.operationId, outcome,
      outputRef: outputArtifact?.id, evidence: { materialDirectory: materialPath, departmentCallId: callId ?? null,
        nativeSessionId: native?.nativeSessionId ?? null } });
    if (result.status === 'denied') throw new ContentSessionBlocked(result.reason);
    finished = true;
    if (result.receipt.reason==='execution_revoked') throw new ContentSessionBlocked('execution_revoked');
    return output;
  } catch (error) {
    if (!finished) {
      let evidence: ArtifactRecord | undefined;
      try {
        if (raw) save('native-output', raw, true);
        if (native) save('native-receipt', native);
        evidence = preserveContentMaterial(registry, scope,
          materialPath + '/failures/' + contentDigest([invoked, String(error)]) + '.json',
          { invoked, reason: error instanceof Error ? error.message : String(error), nativeSessionId: native?.nativeSessionId ?? null },
          'failure-' + contentDigest([invoked, String(error)]), { storage:'registry' });
      } catch { /* The live directory and registry intent are retained if saving also failed. */ }
      registry.finishSession(session.sessionRef, { operationId: input.operationId, outcome: !invoked ? 'not_started' : returned ? 'failed' : 'unknown',
        reason: error instanceof DshImageInputRejected || error instanceof DshRateLimited ? error.code : error instanceof Error ? error.message : String(error), evidence: { materialRef: evidence?.id ?? null, departmentCallId: callId ?? null } });
    }
    throw error;
  }
}
