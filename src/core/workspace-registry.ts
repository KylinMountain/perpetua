import { beginExecution, confirmExecutionActivity, executionAttempt, recordExecution, recoverExecutions, type ExecutionDomain } from './execution-protocol.js';
import type { DshTerminalFailure, DshTurnCheckpoint } from './dsh-desktop.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { EmployeeTeam } from './employee-team.js';
import type { AgentKind } from './agent-definitions.js';

export type SessionCapabilities = { persistent:boolean; historyReadable:boolean; resumable:boolean; openable:boolean;
  desktopGrouped?:boolean; reason?:string };
export type WorkspacePurpose = 'code'|'content'|'research'|'lab';
export type WorkspaceRecord = { id:string; ownerId:string; kind:'employee'|'project'|'idea'|'execution';
  employeeId:string|null; projectId:string|null; ideaId:string|null; parentId:string|null; nodeId:string;
  path:string; canonicalPath:string; purpose:string; managed:boolean; version:number; createdAt:number; updatedAt:number;
  available:boolean; unavailableReason:string|null };
export type RegistryFilter = { employeeId?:string; projectId?:string; ideaId?:string; taskRef?:string;
  workRequestId?:string; taskId?:string; sessionRef?:string };
export type SessionRecord = { id:string; sessionRef:string; ownerId:string; employeeId:string|null;
  scopeKind:'owner'|'project'|'idea'|'unassigned'; projectId:string|null; ideaId:string|null; taskRef:string|null;
  workRequestId:string|null; taskId:string|null; dispatchId:string|null; executionRef:string|null; attempt:number|null;
  backend:AgentKind|'tool'; integrationRef:string; backendVersion:string|null; nodeId:string; cwd:string; workspaceId:string|null;
  contextDigest:string|null; nativeSessionId:string|null; nativeWorkspaceId:string|null; capabilities:SessionCapabilities;
  openTarget:string|null; predecessorSessionRef:string|null; reason:string|null; sourceRef:string|null;
  state:'available'|'prepared'|'busy'|'unknown'|'closed'|'unavailable'|'unassigned';
  activeOperationId:string|null; createdAt:number; updatedAt:number; uses:SessionUse[] };
export type SessionUse = { operationId:string; executionRef:string|null; attempt:number|null;
  state:'prepared'|'launching'|'finished'|'unknown'; createdAt:number; launchedAt:number|null; finishedAt:number|null;
  receipt:SessionReceipt|null; dshCheckpoint?:DshTurnCheckpoint };
export type SessionReceipt = { operationId:string; outcome:'completed'|'failed'|'unknown'|'not_started';
  outputRef?:string; evidence?:unknown; checkpoint?:unknown; reason?:string };
export type SessionInput = { operationId:string; employeeId:string; scopeKind:'owner'|'project'|'idea';
  projectId?:string; ideaId?:string; taskRef:string; workRequestId?:string; taskId?:string; dispatchId?:string;
  executionRef?:string; attempt?:number; backend:AgentKind|'tool'; integrationRef?:string; backendVersion?:string;
  nodeId?:string; cwd:string; draftWritePath?:string; mode?:'new'|'resume'|'auto'; sessionRef?:string; predecessorSessionRef?:string;
  contextDigest:string; contextSnapshot?:unknown; reason?:string; capabilities?:SessionCapabilities;
  authorEmployeeId?:string; independentReview?:boolean };
export type NativeSessionReceipt = { operationId:string; backend?:AgentKind|'tool'; nativeSessionId:string|null;
  nativeWorkspaceId?:string|null; cwd?:string; capabilities?:SessionCapabilities; openTarget?:string|null };
export type RegistryDenial = { status:'denied'; reason:string };
export type SessionResult = { status:'ready'; session:SessionRecord; shouldStart:true }
  | { status:'replayed'; session:SessionRecord; receipt:SessionReceipt }
  | { status:'waiting'; reason:string; session:SessionRecord } | RegistryDenial;
export type ProjectWorkspaceMigration = { fromVersion:number; toVersion:number; source:string; destination:string };
export type WorkspaceResult = { status:'ready'; workspace:WorkspaceRecord; projectMigration?:ProjectWorkspaceMigration } | RegistryDenial;
export type ArtifactRecord = { id:string; ownerId:string; operationId:string; workspaceId:string; projectId:string|null;
  ideaId:string|null; employeeId:string|null; sessionRef:string|null; taskRef:string|null; relativePath:string;
  path:string; storageRef:string; nodeId:string; digest:string; size:number; mediaType:string;
  sourceRef:string|null; sourceDigest:string|null; createdAt:number; available:boolean; unavailableReason:string|null };
export type ArtifactInput = { operationId:string; projectId?:string; ideaId?:string; sessionRef?:string; employeeId?:string;
  taskRef?:string; relativePath:string; content:string|Uint8Array; mediaType?:string; sourceRef?:string; sourceDigest?:string;
  storage?:'project'|'registry'|'employee' };
export type ConfigureProjectInput = { projectId:string; kind:WorkspacePurpose; path?:string; nodeId?:string;
  expectedVersion:number; operationId?:string };
export type MigrateProjectInput = { projectId:string; expectedVersion:number; operationId:string; destination:string;
  mode:'copy'|'relink'; nodeId?:string };
export type WorkspaceRegistryOptions = { dataDirectory:string; nodeId?:string; now?:()=>number; maxArtifactBytes?:number; executionSlots?:number };

/** The reason is safe to expose; filesystem error messages and private paths are not. */
export class WorkspaceRegistryError extends Error {
  constructor(readonly reason:string) { super(reason); this.name='WorkspaceRegistryError'; }
}

const token=z.string().min(1).max(512), digest=z.string().regex(/^[a-f0-9]{64}$/);
export const configureProjectWorkspaceInput=z.strictObject({ projectId:id,kind:z.enum(['code','content','research','lab']),
  path:z.string().min(1).max(4096).optional(),nodeId:id.optional(),expectedVersion:z.number().int().nonnegative(),operationId:token.optional() });
export const migrateProjectWorkspaceInput=z.strictObject({ projectId:id,expectedVersion:z.number().int().positive(),operationId:token,
  destination:z.string().min(1).max(4096),mode:z.enum(['copy','relink']),nodeId:id.optional() });
const capabilitiesSchema=z.strictObject({ persistent:z.boolean(),historyReadable:z.boolean(),resumable:z.boolean(),openable:z.boolean(),
  desktopGrouped:z.boolean().optional(),reason:z.string().max(500).optional() });
const sessionInput=z.strictObject({ operationId:token,employeeId:id,scopeKind:z.enum(['owner','project','idea']),projectId:id.optional(),ideaId:id.optional(),
  taskRef:token,workRequestId:id.optional(),taskId:id.optional(),dispatchId:id.optional(),executionRef:token.optional(),attempt:z.number().int().positive().optional(),
  backend:z.enum(['claude','codex','dsh','tool']),integrationRef:token.optional(),backendVersion:token.optional(),nodeId:id.optional(),cwd:z.string().min(1).max(4096),
  draftWritePath:z.string().min(1).max(4096).optional(),
  mode:z.enum(['new','resume','auto']).optional(),sessionRef:token.optional(),predecessorSessionRef:token.optional(),contextDigest:digest,
  contextSnapshot:z.unknown().optional(),reason:z.string().max(1000).optional(),capabilities:capabilitiesSchema.optional(),
  authorEmployeeId:id.optional(),independentReview:z.boolean().optional() });

const emptyCapabilities:SessionCapabilities={ persistent:false,historyReadable:false,resumable:false,openable:false,reason:'not_reported' };
const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
function stable(value:unknown):string { return JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))) : item); }
function fail(reason:string):never { throw new WorkspaceRegistryError(reason); }
const inside=(path:string,root:string)=>path===root || path.startsWith(root.endsWith(sep)?root:root+sep);
const nonempty=(value:unknown)=>typeof value==='string' && value.length>0;

// Implementation follows. This registry does not launch agents, consume grants,
// decide task completion, or schedule work; callers must authorize their action.
type Row=Record<string,unknown>;
type FileEntry={ relativePath:string; kind:'directory'|'file'; digest:string|null; size:number; mode:number };

function absolutePath(path:string) {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..')) fail('invalid_workspace_path');
  const normalized=resolve(path);
  if (normalized===parse(normalized).root) fail('unsafe_workspace_root');
  return normalized;
}

/** Resolve existing ancestors for metadata-only registration too. A missing
 * historical directory is a missing capability, not permission to recreate it. */
function canonical(path:string,allowMissing=false):string {
  path=absolutePath(path);
  try {
    const resolved=realpathSync(path);
    if (!statSync(resolved).isDirectory()) fail('workspace_not_directory');
    return resolved;
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    if (!allowMissing || (error as NodeJS.ErrnoException).code!=='ENOENT') fail('workspace_unavailable');
    const tail:string[]=[];
    let parent=path;
    while (!existsSync(parent)) {
      const leaf=relative(dirname(parent),parent);
      if (!leaf || parent===dirname(parent)) fail('workspace_unavailable');
      // A dangling link must never be treated as a missing directory.
      try { if (lstatSync(parent).isSymbolicLink()) fail('workspace_symlink'); } catch (e) {
        if (e instanceof WorkspaceRegistryError) throw e;
        if ((e as NodeJS.ErrnoException).code!=='ENOENT') fail('workspace_unavailable');
      }
      tail.unshift(leaf); parent=dirname(parent);
    }
    if (!statSync(parent).isDirectory()) fail('workspace_not_directory');
    return join(realpathSync(parent),...tail);
  }
}

function relativePath(path:string) {
  if (!path || path.length>3000 || isAbsolute(path) || path.includes('\\') || path.includes('\0')
    || path.split('/').some(part=>!part || part==='.' || part==='..')) fail('invalid_artifact_path');
  return path;
}

function safeDirectory(root:string,path:string,create=false) {
  root=absolutePath(root); path=absolutePath(path);
  if (!inside(path,root)) fail('workspace_path_escape');
  let current=root;
  try {
    const base=lstatSync(root);
    if (!base.isDirectory() || base.isSymbolicLink() || realpathSync(root)!==root) fail('workspace_symlink');
    for (const part of relative(root,path).split(sep).filter(Boolean)) {
      current=join(current,part);
      if (!existsSync(current) && create) {
        try { mkdirSync(current,{mode:0o700}); } catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
      }
      const item=lstatSync(current);
      if (item.isSymbolicLink() || !item.isDirectory() || realpathSync(current)!==current) fail('workspace_symlink');
    }
    const after=lstatSync(root);
    if (after.dev!==base.dev || after.ino!==base.ino) fail('workspace_changed');
    return path;
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    fail((error as NodeJS.ErrnoException).code==='ENOENT'?'workspace_missing':'workspace_unavailable');
  }
}

function readBounded(root:string,path:string,limit:number) {
  if (!inside(path,root) || path===root) fail('artifact_path_escape');
  safeDirectory(root,dirname(path));
  let handle:number|undefined;
  try {
    handle=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    const before=fstatSync(handle);
    if (!before.isFile() || before.nlink!==1) fail('artifact_not_regular');
    if (before.size>limit) fail('artifact_too_large');
    const bytes=readFileSync(handle);
    const after=fstatSync(handle);
    const current=lstatSync(path);
    safeDirectory(root,dirname(path));
    if (!current.isFile() || current.isSymbolicLink() || current.dev!==before.dev || current.ino!==before.ino
      || after.size!==before.size || after.mtimeMs!==before.mtimeMs || bytes.length!==before.size) fail('artifact_changed');
    return bytes;
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    fail((error as NodeJS.ErrnoException).code==='ENOENT'?'artifact_missing':'artifact_unavailable');
  } finally { if (handle!==undefined) closeSync(handle); }
}

/** Files of one agent call that only replay how it ran: the conclusion and receipts are kept apart from these. */
const processFile=/\/sessions\/[^/]+\/(prompt\.txt|input\.json|sources\.json|native-output\.txt)$/;

/** Never replace an existing file. An unindexed file after a crash is reusable
 * only when its actual bytes match the same immutable artifact. */
function immutableFile(root:string,path:string,bytes:Uint8Array,limit:number) {
  safeDirectory(root,dirname(path),true);
  try {
    if (existsSync(path) || lstatSync(path)) {
      const previous=readBounded(root,path,limit);
      if (hash(previous)!==hash(bytes)) fail('artifact_path_conflict');
      return false;
    }
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    if ((error as NodeJS.ErrnoException).code!=='ENOENT') fail('artifact_unavailable');
  }
  const temporary=join(dirname(path),'.perpetua-write-'+randomUUID());
  let handle:number|undefined;
  try {
    handle=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    writeFileSync(handle,bytes); fsyncSync(handle); closeSync(handle); handle=undefined;
    safeDirectory(root,dirname(path));
    // link is an atomic no-replace publication on the same filesystem.
    let created=true;
    try { linkSync(temporary,path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
      created=false;
    }
    unlinkSync(temporary);
    if (hash(readBounded(root,path,limit))!==hash(bytes)) fail('artifact_path_conflict');
    return created;
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    fail('artifact_persistence_failed');
  } finally {
    if (handle!==undefined) closeSync(handle);
    try { unlinkSync(temporary); } catch { /* the immutable destination is retained */ }
  }
}

export class WorkspaceRegistry {
  readonly ownerId:string;
  readonly dataDirectory:string;
  readonly nodeId:string;
  readonly managedRoot:string;
  private readonly now:()=>number;
  private readonly maxArtifactBytes:number;
  private readonly executionSlots:number;

  constructor(private db:DatabaseSync,ownerId:string,options:WorkspaceRegistryOptions) {
    this.ownerId=id.parse(ownerId); this.nodeId=id.parse(options.nodeId ?? 'local');
    // Construction and read APIs do not create directories or reconcile calls.
    this.dataDirectory=canonical(options.dataDirectory,true);
    this.managedRoot=join(this.dataDirectory,'projects');
    this.now=options.now ?? Date.now;
    this.maxArtifactBytes=options.maxArtifactBytes ?? 32*1024*1024;
    this.executionSlots=options.executionSlots??2;
  }

  nowForAdmission():number { return this.now(); }

  private transaction<T>(body:()=>T):T {
    const name='workspace_'+randomUUID().replaceAll('-',''); this.db.exec('SAVEPOINT '+name);
    try { const value=body(); this.db.exec('RELEASE '+name); return value; }
    catch (error) { this.db.exec('ROLLBACK TO '+name); this.db.exec('RELEASE '+name); throw error; }
  }
  private guard<T>(body:()=>T):T|RegistryDenial {
    try { return body(); } catch (error) {
      if (error instanceof WorkspaceRegistryError) return {status:'denied',reason:error.reason};
      if (error instanceof z.ZodError) return {status:'denied',reason:'invalid_workspace_request'};
      throw error;
    }
  }
  private local(nodeId?:string) { if (nodeId!==undefined && nodeId!==this.nodeId) fail('unsupported_remote_node'); }
  private project(projectId:string) {
    id.parse(projectId);
    return this.db.prepare('SELECT * FROM projects WHERE owner_id=? AND id=?').get(this.ownerId,projectId) as Row|undefined
      ?? fail('project_not_found');
  }
  private employee(employeeId:string,active=false) {
    const employee=new EmployeeTeam(this.db,this.ownerId,this.now).employee(id.parse(employeeId));
    if (!employee) fail('employee_not_found');
    if (active && employee.status!=='active') fail('employee_'+employee.status);
    return employee;
  }
  private currentSecretary() {
    return this.db.prepare("SELECT employee_id FROM employee_role_defaults WHERE owner_id=? AND role='secretary' AND enabled=1")
      .get(this.ownerId)?.employee_id as string|undefined;
  }
  private location(id:string) {
    return this.db.prepare('SELECT * FROM workspace_locations WHERE owner_id=? AND id=?').get(this.ownerId,id) as Row|undefined;
  }
  private projectLocation(projectId:string) {
    return this.db.prepare("SELECT * FROM workspace_locations WHERE owner_id=? AND project_id=? AND kind='project'")
      .get(this.ownerId,projectId) as Row|undefined;
  }
  private workspace(row:Row):WorkspaceRecord {
    let unavailableReason:string|null=null;
    try { this.local(String(row.node_id)); safeDirectory(String(row.path),String(row.path)); }
    catch (error) { unavailableReason=error instanceof WorkspaceRegistryError?error.reason:'workspace_unavailable'; }
    return {id:String(row.id),ownerId:this.ownerId,kind:row.kind as WorkspaceRecord['kind'],employeeId:row.employee_id as string|null,
      projectId:row.project_id as string|null,ideaId:row.idea_id as string|null,parentId:row.parent_id as string|null,nodeId:String(row.node_id),
      path:String(row.path),canonicalPath:String(row.path),purpose:String(row.purpose),managed:!!row.managed,version:Number(row.version),
      createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),available:unavailableReason===null,unavailableReason};
  }
  private ensureDataDirectory() {
    if (!existsSync(this.dataDirectory)) mkdirSync(this.dataDirectory,{recursive:true,mode:0o700});
    safeDirectory(this.dataDirectory,this.dataDirectory);
  }
  private ownership(path:string,projectId:string|null,employeeId:string|null,ignoreIds:string[]=[]) {
    const locations=this.db.prepare('SELECT * FROM workspace_locations WHERE node_id=?').all(this.nodeId) as Row[];
    for (const row of locations) {
      if (ignoreIds.includes(String(row.id))) continue;
      if (!inside(path,String(row.path)) && !inside(String(row.path),path)) continue;
      const ownProject=row.owner_id===this.ownerId && projectId!==null && row.project_id===projectId;
      const ownEmployee=row.owner_id===this.ownerId && employeeId!==null && row.employee_id===employeeId;
      if (path===row.path || (!ownProject && !ownEmployee)) fail('workspace_ownership_conflict');
    }
  }
  private insertLocation(input:{id:string;kind:WorkspaceRecord['kind'];path:string;purpose:string;managed:boolean;
    employeeId?:string;projectId?:string;ideaId?:string;parentId?:string}) {
    const now=this.now();
    this.db.prepare(`INSERT INTO workspace_locations
      (id,owner_id,kind,employee_id,project_id,idea_id,parent_id,node_id,path,purpose,managed,version,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(input.id,this.ownerId,input.kind,input.employeeId ?? null,input.projectId ?? null,
        input.ideaId ?? null,input.parentId ?? null,this.nodeId,input.path,input.purpose,Number(input.managed),now,now);
    return this.workspace(this.location(input.id)!);
  }
  private operation(operationId:string,payload:unknown,kind:string) {
    token.parse(operationId); const payloadDigest=hash(stable(payload));
    const previous=this.db.prepare('SELECT * FROM workspace_changes WHERE owner_id=? AND operation_id=?').get(this.ownerId,operationId) as Row|undefined;
    if (previous) {
      if (previous.payload_digest!==payloadDigest || previous.kind!==kind) fail('operation_payload_conflict');
      return previous;
    }
    this.db.prepare('INSERT INTO workspace_changes(owner_id,operation_id,kind,payload_digest,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run(this.ownerId,operationId,kind,payloadDigest,stable(payload),this.now());
    return undefined;
  }
  private completeOperation(operationId:string,receipt:unknown) {
    this.db.prepare('UPDATE workspace_changes SET receipt=?,finished_at=? WHERE owner_id=? AND operation_id=?')
      .run(JSON.stringify(receipt),this.now(),this.ownerId,operationId);
  }
  private guessedPurpose(projectId:string):WorkspacePurpose {
    const department=this.db.prepare('SELECT department FROM project_department WHERE owner_id=? AND project_id=?').get(this.ownerId,projectId)?.department;
    return department==='operations'?'content':department==='lab'?'lab':'code';
  }

  employeeHome(employeeId:string):WorkspaceRecord {
    const employee=this.employee(employeeId);
    const old=this.db.prepare("SELECT * FROM workspace_locations WHERE owner_id=? AND employee_id=? AND kind='employee'")
      .get(this.ownerId,employeeId) as Row|undefined;
    if (old) { const result=this.workspace(old); if (!result.available) fail(result.unavailableReason!); this.refreshProfile(result,employee); return result; }
    this.ensureDataDirectory();
    const legacy=this.currentSecretary()===employeeId
      && !this.db.prepare("SELECT 1 FROM workspace_locations WHERE node_id=? AND path=?").get(this.nodeId,join(this.dataDirectory,'secretary'));
    const path=legacy?join(this.dataDirectory,'secretary'):join(this.dataDirectory,'employees',employeeId);
    this.ownership(path,null,employeeId);
    if (!legacy && existsSync(path) && readdirSync(path).length) fail('workspace_directory_unclaimed');
    safeDirectory(this.dataDirectory,path,true);
    const result=this.transaction(()=>this.insertLocation({id:'home-'+hash(this.ownerId+'\n'+employeeId),kind:'employee',
      path,purpose:legacy?'secretary':'personal',managed:true,employeeId}));
    this.refreshProfile(result,employee); return result;
  }

  private refreshProfile(workspace:WorkspaceRecord,employee:ReturnType<EmployeeTeam['employee']>) {
    if (!employee) return;
    const team=new EmployeeTeam(this.db,this.ownerId,this.now);
    const data=JSON.stringify({employee,memories:team.memories.recall(employee.id),
      note:'A scoped view of authoritative employee records; it does not authorize project access or execution.'},null,2)+'\n';
    const path=join(workspace.path,'employee-profile.json');
    safeDirectory(workspace.path,workspace.path);
    if (existsSync(path)) {
      const previous=lstatSync(path);
      if (!previous.isFile() || previous.isSymbolicLink() || previous.nlink!==1) fail('employee_profile_unsafe');
      if (readFileSync(path,'utf8')===data) return;
    }
    const temporary=join(workspace.path,'.profile-'+randomUUID());
    try {
      writeFileSync(temporary,data,{flag:'wx',mode:0o600}); safeDirectory(workspace.path,workspace.path);
      if (existsSync(path) && (lstatSync(path).isSymbolicLink() || lstatSync(path).nlink!==1)) fail('employee_profile_unsafe');
      renameSync(temporary,path);
    } finally { try { unlinkSync(temporary); } catch { /* published */ } }
  }

  /** Why a project could not use this folder, checked without changing anything. */
  folderProblem(projectId:string,path:string):string|undefined {
    try {
      const target=canonical(path,true);
      if (inside(this.dataDirectory,target)) fail('unsafe_workspace_root');
      const old=this.projectLocation(projectId);
      if (old && old.path!==target) fail('workspace_migration_required');
      this.ownership(target,projectId,null,old?[String(old.id)]:[]);
      // Projects whose folder is not registered yet still own it.
      for (const row of this.db.prepare('SELECT id,workspace FROM projects WHERE owner_id=? AND id<>?').all(this.ownerId,projectId) as Row[]) {
        let other:string; try { other=canonical(String(row.workspace),true); } catch { continue; }
        if (inside(target,other) || inside(other,target)) fail('workspace_ownership_conflict');
      }
    } catch (error) { if (error instanceof WorkspaceRegistryError) return error.reason; throw error; }
  }

  /** The registered folder of a project, if it has one. */
  projectFolder(projectId:string) {
    const row=this.projectLocation(projectId);
    return row ? {path:String(row.path),purpose:String(row.purpose),version:Number(row.version)} : undefined;
  }

  /** Registers the already-authoritative path without changing it, initializing
   * Git or inferring authorization. Safe while that existing job is running. */
  projectDirectory(projectId:string):WorkspaceRecord {
    const old=this.projectLocation(projectId);
    if (old) return this.workspace(old);
    const project=this.project(projectId), path=canonical(String(project.workspace),true);
    if (inside(this.dataDirectory,path)) fail('unsafe_workspace_root');
    this.ownership(path,projectId,null);
    return this.transaction(()=>this.insertLocation({id:'project-'+hash(this.ownerId+'\n'+projectId),kind:'project',projectId,
      path,purpose:this.guessedPurpose(projectId),managed:false}));
  }

  configureProject(raw:ConfigureProjectInput):WorkspaceResult {
    return this.guard(()=>{
      const input=configureProjectWorkspaceInput.parse(raw); this.local(input.nodeId);
      const previous=input.operationId?this.operation(input.operationId,input,'configure'):undefined;
      if (previous?.receipt) return JSON.parse(String(previous.receipt)) as WorkspaceResult;
      const project=this.project(input.projectId), old=this.projectLocation(input.projectId);
      if ((old?Number(old.version):0)!==input.expectedVersion) fail('workspace_version_conflict');
      if (input.kind==='code' && !input.path) fail('code_workspace_path_required');
      const managed=input.path===undefined;
      const path=canonical(input.path ?? join(this.managedRoot,input.projectId),true);
      if (inside(this.dataDirectory,path)) fail('unsafe_workspace_root');
      if (old && old.path!==path) fail('workspace_migration_required');
      this.ownership(path,input.projectId,null,old?[String(old.id)]:[]);
      const existingPath=canonical(String(project.workspace),true);
      // First registration must not silently discard a populated original directory.
      // Empty or not-yet-created project roots may use the managed location; a
      // populated root must first be registered, then explicitly migrated.
      if (!old && existingPath!==path && existsSync(existingPath) && readdirSync(existingPath).length)
        fail('workspace_migration_required');
      if (existingPath!==path && this.pendingProject(input.projectId).length) fail('workspace_has_pending_execution');
      if (managed) {
        this.ensureDataDirectory();
        if (!old && existsSync(path) && readdirSync(path).length && existingPath!==path) fail('workspace_directory_unclaimed');
        safeDirectory(this.dataDirectory,path,true);
      }
      const receipt=this.transaction(()=>{
        if (existingPath!==path && this.pendingProject(input.projectId).length) fail('workspace_has_pending_execution');
        let workspace:WorkspaceRecord;
        if (old) {
          if (old.purpose!==input.kind || Number(old.managed)!==Number(managed)) {
            this.locationHistory(old,input.operationId);
            const changed=this.db.prepare('UPDATE workspace_locations SET purpose=?,managed=?,version=version+1,updated_at=? WHERE owner_id=? AND id=? AND version=?')
              .run(input.kind,Number(managed),this.now(),this.ownerId,old.id as string,input.expectedVersion);
            if (!changed.changes) fail('workspace_version_conflict');
          }
          workspace=this.workspace(this.location(String(old.id))!);
        } else workspace=this.insertLocation({id:'project-'+hash(this.ownerId+'\n'+input.projectId),kind:'project',projectId:input.projectId,path,
          purpose:input.kind,managed});
        if (existingPath!==path) this.db.prepare('UPDATE projects SET workspace=?,version=version+1,updated_at=? WHERE owner_id=? AND id=?')
          .run(path,this.now(),this.ownerId,input.projectId);
        const result={status:'ready' as const,workspace}; if (input.operationId) this.completeOperation(input.operationId,result); return result;
      });
      return receipt;
    });
  }

  ideaDirectory(projectId:string,ideaId:string):WorkspaceRecord {
    id.parse(ideaId);
    if (!this.db.prepare('SELECT 1 FROM ideas WHERE owner_id=? AND id=?').get(this.ownerId,ideaId)) fail('idea_not_found');
    const root=this.projectDirectory(projectId);
    const lab=this.db.prepare("SELECT 1 FROM project_department WHERE owner_id=? AND project_id=? AND department='lab'").get(this.ownerId,projectId);
    if (root.purpose!=='lab' && !lab) fail('idea_requires_lab_workspace');
    const old=this.db.prepare("SELECT * FROM workspace_locations WHERE owner_id=? AND idea_id=? AND kind='idea'")
      .get(this.ownerId,ideaId) as Row|undefined;
    if (old) {
      if (old.project_id!==projectId) fail('idea_workspace_scope_conflict');
      const result=this.workspace(old); if (!result.available) fail(result.unavailableReason!); return result;
    }
    if (!root.available) fail(root.unavailableReason!);
    const path=join(root.path,'ideas',ideaId); this.ownership(path,projectId,null);
    safeDirectory(root.path,path,true);
    return this.transaction(()=>this.insertLocation({id:'idea-'+hash(this.ownerId+'\n'+ideaId),kind:'idea',projectId,ideaId,
      parentId:root.id,path,purpose:'idea',managed:root.managed}));
  }

  registerExecutionDirectory(input:{projectId:string;path:string;purpose:'draft'|'execution'|'review';operationId?:string}):WorkspaceRecord {
    const root=this.projectDirectory(input.projectId),path=canonical(input.path);
    this.allowedCwd(input.projectId,path,root);
    if (path===root.path) return root;
    const old=this.db.prepare('SELECT * FROM workspace_locations WHERE node_id=? AND path=?').get(this.nodeId,path) as Row|undefined;
    if (old) { if (old.owner_id!==this.ownerId || old.project_id!==input.projectId) fail('workspace_ownership_conflict'); return this.workspace(old); }
    this.ownership(path,input.projectId,null);
    return this.transaction(()=>this.insertLocation({id:'execution-'+hash(this.ownerId+'\n'+input.projectId+'\n'+path),kind:'execution',
      projectId:input.projectId,path,purpose:input.purpose,parentId:root.id,managed:inside(path,root.path)&&root.managed}));
  }

  private allowedCwd(projectId:string,path:string,root=this.projectDirectory(projectId)) {
    if (!root.available) fail(root.unavailableReason!);
    if (inside(path,root.path)) { safeDirectory(root.path,path); return; }
    // A linked worktree is often outside the project root. Only explicit
    // existing project delivery records establish its provenance.
    const worktrees=this.db.prepare(`SELECT worktree,json_extract(goal,'$.checkout') AS checkout FROM engineering_delivery
      WHERE owner_id=? AND project_id=?`).all(this.ownerId,projectId);
    for (const item of worktrees) for (const value of [item.worktree,item.checkout]) {
      if (!nonempty(value)) continue;
      let base:string;
      try { base=canonical(String(value)); } catch { continue; }
      if (inside(path,base)) { safeDirectory(base,path); return; }
    }
    fail('session_cwd_outside_scope');
  }

  private locationHistory(row:Row,operationId?:string) {
    this.db.prepare(`INSERT INTO workspace_location_history(owner_id,workspace_id,version,operation_id,record,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(owner_id,workspace_id,version) DO NOTHING`)
      .run(this.ownerId,row.id as string,row.version as number,operationId ?? null,JSON.stringify(row),this.now());
  }

  pendingProject(projectId:string):Array<{kind:string;id:string}> {
    this.project(projectId); const result:Array<{kind:string;id:string}>=[];
    const collect=(kind:string,sql:string)=>{ for (const row of this.db.prepare(sql).all(this.ownerId,projectId)) result.push({kind,id:String(row.id)}); };
    collect('session',`SELECT u.operation_id AS id FROM workspace_session_uses u JOIN workspace_sessions s ON s.id=u.session_ref
      WHERE u.owner_id=? AND s.project_id=? AND u.state IN ('prepared','launching','unknown')`);
    collect('dispatch',`SELECT id FROM dispatches WHERE owner_id=? AND project_id=? AND state IN ('queued','claimed','running','unknown')`);
    collect('task',`SELECT id FROM tasks WHERE owner_id=? AND project_id=? AND state IN ('queued','running','verifying','unknown')`);
    // 'unknown' is the final state of every call that failed or returned nothing; nothing ever clears it,
    // so only a call still held by a live invocation is pending here. Owning workflows track their own unknowns.
    collect('department_call',`SELECT id FROM department_calls WHERE owner_id=? AND project_id=? AND state='held'`);
    collect('engineering',`SELECT report_id AS id FROM engineering_delivery WHERE owner_id=? AND project_id=?
      AND (state IN ('queued','running','interrupted','awaiting_worker','awaiting_resource','draining') OR (attempt_count>0 AND exit_confirmed=0))`);
    collect('content',`SELECT d.directive_id AS id FROM operations_drafts d LEFT JOIN operations_draft_jobs j ON j.owner_id=d.owner_id AND j.draft_id=d.directive_id
      LEFT JOIN operations_draft_assignments a ON a.owner_id=d.owner_id AND a.draft_id=d.directive_id
      WHERE d.owner_id=? AND d.project_id=? AND (d.state='writing' OR j.state IN ('pending','running','waiting') OR a.exit_confirmed=0)`);
    collect('review',`SELECT r.review_id AS id FROM content_reviews r JOIN operations_drafts d ON d.owner_id=r.owner_id AND d.directive_id=r.draft_id
      WHERE r.owner_id=? AND d.project_id=? AND (r.state IN ('prepared','running','waiting') OR (r.state='unknown' AND r.finished_at IS NULL))`);
    // Every writer of a review's 'unknown' also stamps finished_at; that review is over and only waits for an explicit retry.
    return result;
  }

  migrateProject(raw:MigrateProjectInput):WorkspaceResult {
    return this.guard(()=>{
      const input=migrateProjectWorkspaceInput.parse(raw); this.local(input.nodeId);
      const previous=this.operation(input.operationId,input,'migrate');
      if (previous?.receipt) return JSON.parse(String(previous.receipt)) as WorkspaceResult;
      const old=this.projectLocation(input.projectId) ?? fail('workspace_not_registered');
      if (Number(old.version)!==input.expectedVersion) fail('workspace_version_conflict');
      if (this.pendingProject(input.projectId).length) fail('workspace_has_pending_execution');
      const source=String(old.path),destination=canonical(input.destination,true);
      if (inside(source,destination) || inside(destination,source)) fail('workspace_migration_overlap');
      if (inside(this.dataDirectory,destination)) fail('unsafe_workspace_root');
      this.ownership(destination,input.projectId,null,[String(old.id)]);
      this.gitMigrationRoot(source);
      const entries=this.scanDirectory(source);
      if (input.mode==='copy') {
        this.ensureAbsoluteDirectory(destination);
        this.copyMigrationEntries(source,destination,entries);
        if (existsSync(join(source,'.git')) || existsSync(join(destination,'.git'))) {
          if (stable(this.scanDirectory(destination))!==stable(entries)) fail('workspace_migration_evidence_mismatch');
        } else {
          for (const entry of entries) this.verifyMigrationEntry(destination,entry,false);
        }
      } else {
        safeDirectory(destination,destination);
        if (stable(this.scanDirectory(destination))!==stable(entries)) fail('workspace_migration_evidence_mismatch');
      }
      this.gitMigrationRoot(destination);
      const after=this.scanDirectory(source);
      if (stable(after)!==stable(entries)) fail('workspace_changed_during_migration');
      return this.transaction(()=>{
        if (this.pendingProject(input.projectId).length) fail('workspace_has_pending_execution');
        const current=this.projectLocation(input.projectId)!;
        if (Number(current.version)!==input.expectedVersion || current.path!==source) fail('workspace_version_conflict');
        const fromVersion=Number(this.project(input.projectId).version);
        const children=this.db.prepare('SELECT * FROM workspace_locations WHERE owner_id=? AND project_id=?').all(this.ownerId,input.projectId) as Row[];
        for (const row of children) {
          if (!inside(String(row.path),source)) continue;
          this.locationHistory(row,input.operationId);
          const path=join(destination,relative(source,String(row.path)));
          this.db.prepare('UPDATE workspace_locations SET path=?,version=version+1,updated_at=? WHERE owner_id=? AND id=?')
            .run(path,this.now(),this.ownerId,row.id as string);
        }
        const artifacts=this.db.prepare('SELECT * FROM workspace_artifacts WHERE owner_id=? AND project_id=?').all(this.ownerId,input.projectId) as Row[];
        for (const row of artifacts) if (inside(String(row.path),source)) this.db.prepare('UPDATE workspace_artifacts SET path=? WHERE owner_id=? AND id=?')
          .run(join(destination,relative(source,String(row.path))),this.ownerId,row.id as string);
        // Native histories continue to point to their original cwd. They are
        // never silently retargeted to a new directory.
        this.db.prepare(`UPDATE workspace_sessions SET availability='unavailable',reason='workspace_migrated',updated_at=?
          WHERE owner_id=? AND project_id=? AND availability='available'`).run(this.now(),this.ownerId,input.projectId);
        this.db.prepare('UPDATE projects SET workspace=?,version=version+1,updated_at=? WHERE owner_id=? AND id=?')
          .run(destination,this.now(),this.ownerId,input.projectId);
        const result={status:'ready' as const,workspace:this.workspace(this.location(String(old.id))!),
          projectMigration:{fromVersion,toVersion:fromVersion+1,source,destination}};
        this.completeOperation(input.operationId,result); return result;
      });
    });
  }

  /** Successful directory-only changes can be distinguished from changes in
   * project authorization without rewriting an older job's frozen version. */
  migrationVersions(projectId:string,after:number,before:number):number[] {
    this.project(projectId);
    if (!Number.isInteger(after) || !Number.isInteger(before) || after<0 || before<after) return [];
    const versions:number[]=[];
    for (const row of this.db.prepare(`SELECT payload,receipt FROM workspace_changes
      WHERE owner_id=? AND kind='migrate' AND receipt IS NOT NULL AND finished_at IS NOT NULL`).all(this.ownerId)) {
      const payload=JSON.parse(String(row.payload)) as MigrateProjectInput;
      const receipt=JSON.parse(String(row.receipt)) as WorkspaceResult;
      if (payload.projectId!==projectId || receipt.status!=='ready' || receipt.workspace.ownerId!==this.ownerId
        || receipt.workspace.projectId!==projectId) continue;
      const change=receipt.projectMigration;
      if (!change || !Number.isInteger(change.fromVersion) || change.fromVersion<1 || !Number.isInteger(change.toVersion)
        || change.toVersion!==change.fromVersion+1 || change.toVersion<=after || change.toVersion>before
        || change.destination!==receipt.workspace.path || typeof change.source!=='string' || change.source===change.destination) continue;
      versions.push(change.toVersion);
    }
    return [...new Set(versions)].sort((a,b)=>a-b);
  }

  /** A verified mapping can locate a historical directory without rewriting
   * the immutable job or native-session receipt that originally named it. */
  resolveProjectPath(projectId:string,oldPath:string):string {
    const current=this.projectDirectory(projectId),path=absolutePath(oldPath);
    const histories=this.db.prepare('SELECT record FROM workspace_location_history WHERE owner_id=? AND workspace_id=? ORDER BY version DESC')
      .all(this.ownerId,current.id);
    let target=path;
    if (!inside(path,current.path)) {
      const historical=histories.map(item=>JSON.parse(String(item.record)) as Row).find(item=>inside(path,String(item.path)));
      if (historical) target=join(current.path,relative(String(historical.path),path));
      else { this.allowedCwd(projectId,canonical(path),current); return canonical(path); }
    }
    if (!current.available) fail(current.unavailableReason!);
    const resolved=canonical(target,true);
    if (!inside(resolved,current.path)) fail('workspace_path_escape');
    let parent=target; while (!existsSync(parent) && parent!==current.path) parent=dirname(parent);
    safeDirectory(current.path,parent);
    return resolved;
  }

  private gitMigrationRoot(root:string) {
    const marker=join(root,'.git');
    if (!existsSync(marker)) return;
    const metadata=lstatSync(marker);
    // A .git file and linked-worktree administration contain path-dependent
    // pointers. Copying those bytes is not a valid Git worktree migration.
    if (!metadata.isDirectory() || metadata.isSymbolicLink()
      || (existsSync(join(marker,'worktrees')) && readdirSync(join(marker,'worktrees')).length)) fail('git_worktree_migration_requires_repair');
    try {
      const {GIT_DIR:_gitDir,GIT_WORK_TREE:_workTree,...env}=process.env;
      const result=execFileSync('git',['--no-optional-locks','-C',root,'rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir'],
        {encoding:'utf8',timeout:5000,maxBuffer:64*1024,env:{...env,GIT_OPTIONAL_LOCKS:'0'}}).trim().split('\n');
      if (canonical(result[0])!==root || canonical(result[1])!==marker) fail('git_workspace_mapping_mismatch');
    } catch (error) { if (error instanceof WorkspaceRegistryError) throw error; fail('git_workspace_mapping_unverified'); }
  }

  private ensureAbsoluteDirectory(path:string) {
    path=absolutePath(path); const pending:string[]=[]; let root=path;
    while (!existsSync(root)) { pending.unshift(relative(dirname(root),root)); root=dirname(root); }
    root=canonical(root); safeDirectory(root,join(root,...pending),true);
  }

  private copyMode(root:string,path:string,mode:number,directory:boolean) {
    safeDirectory(root,directory?path:dirname(path));
    const handle=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|(directory?constants.O_DIRECTORY:0));
    try {
      const before=fstatSync(handle);
      if (directory?!before.isDirectory():!before.isFile()||before.nlink!==1) fail('workspace_migration_unsafe_entry');
      fchmodSync(handle,mode);
      const after=lstatSync(path);
      if (after.isSymbolicLink() || after.dev!==before.dev || after.ino!==before.ino) fail('workspace_changed_during_migration');
    } finally { closeSync(handle); }
  }

  private copyMigrationEntries(source:string,destination:string,entries:FileEntry[]) {
    // Check conflicts before publishing any entries. The copy still uses no-replace writes for concurrent changes.
    for (const entry of entries) this.verifyMigrationEntry(destination,entry,true);
    const createdDirectories:FileEntry[]=[];
    for (const entry of entries) {
      const path=join(destination,entry.relativePath);
      if (entry.kind==='directory') {
        safeDirectory(destination,dirname(path));
        try { mkdirSync(path,{mode:0o700}); createdDirectories.push(entry); }
        catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
        safeDirectory(destination,path);
      } else {
        const limit=Math.max(this.maxArtifactBytes,entry.size);
        const bytes=readBounded(source,join(source,entry.relativePath),limit);
        if (immutableFile(destination,path,bytes,limit)) this.copyMode(destination,path,entry.mode,false);
      }
    }
    for (const entry of createdDirectories.reverse()) this.copyMode(destination,join(destination,entry.relativePath),entry.mode,true);
  }

  private verifyMigrationEntry(root:string,entry:FileEntry,allowMissing:boolean) {
    const path=join(root,entry.relativePath);
    let info;
    try { info=lstatSync(path); }
    catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code==='ENOENT') return;
      fail(allowMissing?'workspace_migration_destination_conflict':'workspace_migration_evidence_mismatch');
    }
    const reason=allowMissing?'workspace_migration_destination_conflict':'workspace_migration_evidence_mismatch';
    if (info.isSymbolicLink()) fail(reason);
    if (entry.kind==='directory') {
      if (!info.isDirectory()) fail(reason);
      safeDirectory(root,path);
    } else if (!info.isFile() || info.nlink!==1 || info.size!==entry.size
      || hash(readBounded(root,path,Math.max(this.maxArtifactBytes,entry.size)))!==entry.digest) fail(reason);
  }

  private scanDirectory(root:string):FileEntry[] {
    safeDirectory(root,root); const result:FileEntry[]=[]; let total=0;
    const scan=(directory:string)=>{
      for (const entry of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
        const path=join(directory,entry.name),info=lstatSync(path);
        if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink!==1)) fail('workspace_migration_unsafe_entry');
        if (result.length>=50_000) fail('workspace_migration_too_large');
        if (info.isDirectory()) {
          safeDirectory(root,path);
          result.push({relativePath:relative(root,path).split(sep).join('/'),kind:'directory',size:0,digest:null,mode:info.mode&0o777});
          scan(path); continue;
        }
        total+=info.size; if (result.length>=50_000 || total>512*1024*1024) fail('workspace_migration_too_large');
        result.push({relativePath:relative(root,path).split(sep).join('/'),kind:'file',size:info.size,mode:info.mode&0o777,
          digest:hash(readBounded(root,path,Math.max(this.maxArtifactBytes,info.size)))});
      }
    }; scan(root); return result;
  }

  private sessionRow(sessionRef:string) {
    return this.db.prepare('SELECT * FROM workspace_sessions WHERE owner_id=? AND id=?').get(this.ownerId,sessionRef) as Row|undefined;
  }
  private use(operationId:string) {
    return this.db.prepare('SELECT * FROM workspace_session_uses WHERE owner_id=? AND operation_id=?').get(this.ownerId,operationId) as Row|undefined;
  }

  session(sessionRef:string):SessionRecord|undefined {
    const row=this.sessionRow(sessionRef); if (!row) return;
    const uses=(this.db.prepare('SELECT * FROM workspace_session_uses WHERE owner_id=? AND session_ref=? ORDER BY created_at,operation_id')
      .all(this.ownerId,sessionRef) as Row[]).map(item=>({operationId:String(item.operation_id),executionRef:item.execution_ref as string|null,
        attempt:item.attempt===null?null:Number(item.attempt),state:item.state as SessionUse['state'],createdAt:Number(item.created_at),
        launchedAt:item.launched_at===null?null:Number(item.launched_at),finishedAt:item.finished_at===null?null:Number(item.finished_at),
        receipt:item.receipt?JSON.parse(String(item.receipt)) as SessionReceipt:null,
        ...(item.dsh_checkpoint ? { dshCheckpoint: JSON.parse(String(item.dsh_checkpoint)) as DshTurnCheckpoint } : {}) }));
    const active=uses.find(item=>item.state==='unknown') ?? uses.find(item=>item.state==='launching') ?? uses.find(item=>item.state==='prepared');
    let state:SessionRecord['state']=active?(active.state==='launching'?'busy':active.state==='unknown'?'unknown':'prepared')
      :row.availability as SessionRecord['state'];
    let reason=row.reason as string|null;
    const capabilities=JSON.parse(String(row.capabilities)) as SessionCapabilities;
    if (row.availability!=='available' || row.native_session_id===null) capabilities.resumable=false;
    try { this.local(String(row.node_id)); safeDirectory(String(row.cwd),String(row.cwd)); }
    catch (error) {
      capabilities.resumable=false;
      if (!active && state==='available') { state='unavailable'; reason=error instanceof WorkspaceRegistryError?error.reason:'workspace_unavailable'; }
    }
    return {id:String(row.id),sessionRef:String(row.id),ownerId:this.ownerId,employeeId:row.employee_id as string|null,
      scopeKind:row.scope_kind as SessionRecord['scopeKind'],projectId:row.project_id as string|null,ideaId:row.idea_id as string|null,
      taskRef:row.task_ref as string|null,workRequestId:row.work_request_id as string|null,taskId:row.task_id as string|null,
      dispatchId:row.dispatch_id as string|null,executionRef:row.execution_ref as string|null,attempt:row.attempt===null?null:Number(row.attempt),
      backend:row.backend as SessionRecord['backend'],integrationRef:String(row.integration_ref),backendVersion:row.backend_version as string|null,
      nodeId:String(row.node_id),cwd:String(row.cwd),workspaceId:row.workspace_id as string|null,contextDigest:row.context_digest as string|null,
      nativeSessionId:row.native_session_id as string|null,nativeWorkspaceId:row.native_workspace_id as string|null,capabilities,
      openTarget:row.open_target as string|null,predecessorSessionRef:row.predecessor_session_ref as string|null,reason,
      sourceRef:row.source_ref as string|null,state,activeOperationId:active?.operationId ?? null,createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),uses};
  }

  sessions(filters:RegistryFilter={},limit?:number):SessionRecord[] {
    const columns:Record<keyof RegistryFilter,string>={employeeId:'employee_id',projectId:'project_id',
      ideaId:'idea_id',taskRef:'task_ref',workRequestId:'work_request_id',taskId:'task_id',sessionRef:'id'};
    const where=['owner_id=?'],parameters:Array<string|number>=[this.ownerId];
    for (const [field,column] of Object.entries(columns) as Array<[keyof RegistryFilter,string]>) {
      if (filters[field]) { where.push(column+'=?'); parameters.push(filters[field]!); }
    }
    if (limit!==undefined) parameters.push(Math.max(1,Math.min(limit,500)));
    const rows=this.db.prepare('SELECT id FROM workspace_sessions WHERE '+where.join(' AND ')
      +' ORDER BY updated_at DESC,id DESC'+(limit===undefined?'':' LIMIT ?')).all(...parameters);
    return rows.map(row=>this.session(String(row.id))!);
  }

  /** Preserve the exact launch intent when a business job advances to another status. */
  sessionModeForOperation(operationId:string):SessionInput['mode'] {
    const row=this.use(operationId);
    return row ? (JSON.parse(String(row.payload)) as SessionInput).mode : undefined;
  }

  draftWritePathForOperation(operationId:string):string|undefined {
    const use=this.use(operationId);
    return use ? (JSON.parse(String(use.payload)) as SessionInput).draftWritePath : undefined;
  }

  sessionForOperation(operationId:string):SessionRecord|undefined {
    const use=this.use(operationId);
    return use ? this.session(String(use.session_ref)) : undefined;
  }

  private sessionScope(input:SessionInput, preflight?:{cwd:string;workspace:WorkspaceRecord;draftDirectory?:string}) {
    this.local(input.nodeId); const employee=this.employee(input.employeeId,true);
    if (input.independentReview && (!input.authorEmployeeId || input.authorEmployeeId===input.employeeId)) fail('independent_reviewer_required');
    if (input.authorEmployeeId) this.employee(input.authorEmployeeId);
    let workspace:WorkspaceRecord,project:Row|undefined;
    if (input.scopeKind==='owner') {
      if (input.projectId || input.ideaId || input.workRequestId || input.taskId || input.dispatchId
        || input.taskRef!=='secretary:'+input.employeeId || this.currentSecretary()!==input.employeeId || !employee.roles.includes('secretary'))
        fail('invalid_owner_coordination_scope');
      workspace=preflight?.workspace??this.employeeHome(input.employeeId);
      if ((preflight?.cwd??canonical(input.cwd))!==workspace.path) fail('session_cwd_outside_scope');
    } else {
      if (!input.projectId) fail('session_project_required');
      project=this.project(input.projectId);
      if (project.state!=='active' || !this.db.prepare('SELECT 1 FROM responsibilities WHERE owner_id=? AND project_id=?').get(this.ownerId,input.projectId))
        fail('project_not_active');
      workspace=preflight?.workspace??this.projectDirectory(input.projectId);
      if (!preflight) this.allowedCwd(input.projectId,canonical(input.cwd),workspace);
      if (input.ideaId && !this.db.prepare('SELECT 1 FROM ideas WHERE owner_id=? AND id=?').get(this.ownerId,input.ideaId)) fail('idea_not_found');
      if (input.scopeKind==='idea') {
        if (!input.ideaId) fail('session_idea_required');
        const idea=this.db.prepare('SELECT state FROM ideas WHERE owner_id=? AND id=?').get(this.ownerId,input.ideaId)!;
        if (['parked','discarded','converted'].includes(String(idea.state))) fail('idea_not_executable');
        // An idea's research runs in the lab's own folder (already checked above) or its idea folder inside it.
        if (!preflight) workspace=this.ideaDirectory(input.projectId,input.ideaId);
      }
      if (input.workRequestId) {
        const request=this.db.prepare('SELECT response,cancelled_at,expired_at,deadline,evaluation_id FROM work_requests WHERE owner_id=? AND project_id=? AND id=?')
          .get(this.ownerId,input.projectId,input.workRequestId);
        if (!request || request.response!=='accepted' || request.cancelled_at!==null || request.expired_at!==null
          || request.evaluation_id!==null || Number(request.deadline)<=this.now()) fail('work_request_not_accepted');
      }
      if (input.taskId) {
        const task=this.db.prepare('SELECT state FROM tasks WHERE owner_id=? AND project_id=? AND id=?').get(this.ownerId,input.projectId,input.taskId);
        if (!task || !['queued','running','verifying'].includes(String(task.state))) fail('task_not_executable');
      }
      if (input.dispatchId) {
        const dispatch=this.db.prepare('SELECT task_id,state FROM dispatches WHERE owner_id=? AND project_id=? AND id=?').get(this.ownerId,input.projectId,input.dispatchId);
        if (!dispatch || (input.taskId && dispatch.task_id!==input.taskId) || !['queued','claimed','running'].includes(String(dispatch.state))) fail('dispatch_not_executable');
      }
    }
    const team=new EmployeeTeam(this.db,this.ownerId,this.now);
    const responsibility=input.projectId?this.db.prepare('SELECT charter_revision,generation FROM responsibilities WHERE owner_id=? AND project_id=?')
      .get(this.ownerId,input.projectId):null;
    const cwd=preflight?.cwd??canonical(input.cwd);
    let draftDirectory:string|undefined;
    // Only a DSH writer running at the project root may claim a narrower delivery path.
    // Recheck the original database path at commit, including after a historical project move.
    if (input.draftWritePath!==undefined) {
      const path=input.draftWritePath, draftId=input.taskRef.slice('draft:'.length);
      if (input.backend!=='dsh' || input.scopeKind!=='project' || !input.projectId || input.independentReview
        || !input.taskRef.startsWith('draft:') || !draftId || !input.operationId.startsWith('operations-writer:'+draftId+':')
        || cwd!==workspace.path || dirname(path)!==join(cwd,'drafts')) fail('invalid_draft_write_path');
      const draft=this.db.prepare(`SELECT d.directory FROM operations_drafts d JOIN workspace_locations l
        ON l.owner_id=d.owner_id AND l.project_id=d.project_id AND l.parent_id=? AND l.node_id=?
        AND l.kind='execution' AND l.purpose='draft' AND l.path=?
        WHERE d.owner_id=? AND d.project_id=? AND d.directive_id=?`)
        .get(workspace.id,this.nodeId,path,this.ownerId,input.projectId,draftId);
      if (typeof draft?.directory!=='string') fail('invalid_draft_write_path');
      draftDirectory=draft.directory;
      if (preflight ? preflight.draftDirectory!==draftDirectory : this.resolveProjectPath(input.projectId,draftDirectory)!==path)
        fail('invalid_draft_write_path');
      if (!preflight) safeDirectory(cwd,path);
    }
    const guardDigest=hash(stable({employeeVersion:employee.version,roles:employee.roles,
      memories:team.memories.recall(input.employeeId,input.projectId).map(item=>[item.memoryId,item.version,item.text]),
      projectVersion:project?.version ?? null,responsibility:responsibility ?? null}));
    return {workspace,guardDigest,cwd,draftDirectory};
  }

  private sameScope(row:Row,input:SessionInput) {
    return row.employee_id===input.employeeId && row.scope_kind===input.scopeKind && row.project_id===(input.projectId ?? null)
      && row.idea_id===(input.ideaId ?? null) && row.task_ref===input.taskRef;
  }
  private blockingUse(scope:Pick<SessionInput,'taskRef'|'projectId'|'ideaId'|'scopeKind'>,exceptOperation?:string) {
    return this.db.prepare(`SELECT u.* FROM workspace_session_uses u JOIN workspace_sessions s ON s.id=u.session_ref
      WHERE u.owner_id=? AND s.task_ref=? AND s.scope_kind=? AND s.project_id IS ? AND s.idea_id IS ?
      AND u.state IN ('prepared','launching','unknown') AND u.operation_id<>?
      ORDER BY CASE u.state WHEN 'unknown' THEN 0 WHEN 'launching' THEN 1 ELSE 2 END,u.created_at LIMIT 1`)
      .get(this.ownerId,scope.taskRef,scope.scopeKind,scope.projectId ?? null,scope.ideaId ?? null,exceptOperation ?? '') as Row|undefined;
  }
  private waiting(use:Row):SessionResult {
    return {status:'waiting',reason:use.state==='unknown'?'session_result_unknown':use.state==='prepared'?'session_intent_pending':'session_busy',
      session:this.session(String(use.session_ref))!};
  }
  private normalizedInput(raw:SessionInput):SessionInput {
    const input=sessionInput.parse(raw); return {...input,cwd:absolutePath(input.cwd),nodeId:input.nodeId ?? this.nodeId,
      integrationRef:input.integrationRef ?? 'default',mode:input.mode ?? 'auto'};
  }
  private sessionIntentDigest(input:SessionInput) {
    const {contextDigest:_context,contextSnapshot:_snapshot,capabilities:_capabilities,...intent}=input;
    return hash(stable(intent));
  }
  private createSession(input:SessionInput,current:ReturnType<WorkspaceRegistry['sessionScope']>,predecessor?:string,reason?:string) {
    const sessionRef='session-'+hash(this.ownerId+'\n'+input.operationId+'\n'+input.contextDigest+'\n'+current.guardDigest);
    if (this.sessionRow(sessionRef)) return sessionRef;
    this.db.prepare(`INSERT INTO workspace_sessions
      (id,owner_id,employee_id,scope_kind,project_id,idea_id,task_ref,work_request_id,task_id,dispatch_id,execution_ref,attempt,
       backend,integration_ref,backend_version,node_id,cwd,workspace_id,context_digest,context_snapshot,capabilities,
       predecessor_session_ref,reason,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(sessionRef,this.ownerId,input.employeeId,input.scopeKind,
        input.projectId ?? null,input.ideaId ?? null,input.taskRef,input.workRequestId ?? null,input.taskId ?? null,input.dispatchId ?? null,
        input.executionRef ?? null,input.attempt ?? null,input.backend,input.integrationRef!,input.backendVersion ?? null,this.nodeId,
        current.cwd,current.workspace.id,input.contextDigest,JSON.stringify({guardDigest:current.guardDigest,provided:input.contextSnapshot ?? null}),
        JSON.stringify(input.capabilities ?? emptyCapabilities),predecessor ?? null,reason ?? 'new_task_context',this.now(),this.now());
    return sessionRef;
  }

  beginSession(raw:SessionInput):SessionResult {
    return this.guard(()=>{
      const input=this.normalizedInput(raw),payloadDigest=this.sessionIntentDigest(input);
      const oldUse=this.use(input.operationId);
      if (oldUse) {
        if (oldUse.payload_digest!==payloadDigest) {
          // Older engineering operations were prepared under the report ID. The ticket index
          // proves that the new name belongs to the same work, and all other intent fields must match.
          const legacy = JSON.parse(String(oldUse.payload)) as SessionInput;
          const ticket = input.taskRef.startsWith('ticket:') && this.db.prepare(`SELECT 1 FROM tickets
            WHERE owner_id=? AND key=? AND project_id=? AND record_kind='engineering' AND ('engineering:' || record_id)=?`)
            .get(this.ownerId,input.taskRef.slice(7),input.projectId ?? null,legacy.taskRef);
          if (!ticket || oldUse.payload_digest!==this.sessionIntentDigest({...input,taskRef:legacy.taskRef}))
            fail('operation_payload_conflict');
          this.db.prepare('UPDATE workspace_session_uses SET payload=?,payload_digest=? WHERE owner_id=? AND operation_id=?')
            .run(stable({...legacy,taskRef:input.taskRef}),payloadDigest,this.ownerId,input.operationId);
        }
        if (oldUse.state==='finished') return {status:'replayed' as const,session:this.session(String(oldUse.session_ref))!,
          receipt:JSON.parse(String(oldUse.receipt)) as SessionReceipt};
        if (oldUse.state!=='prepared') return this.waiting(oldUse);
        const current=this.sessionScope(input),row=this.sessionRow(String(oldUse.session_ref))!;
        const previousGuard=row.context_snapshot?JSON.parse(String(row.context_snapshot)).guardDigest:null;
        const blocked=this.blockingUse(input,input.operationId); if (blocked) return this.waiting(blocked);
        if (row.context_digest!==input.contextDigest && this.compatibleSecretaryContext(row,input,current.guardDigest)) {
          return this.transaction(()=>{
            this.db.prepare('UPDATE workspace_sessions SET context_digest=?,context_snapshot=? WHERE owner_id=? AND id=?')
              .run(input.contextDigest,JSON.stringify({guardDigest:current.guardDigest,provided:input.contextSnapshot ?? null}),this.ownerId,row.id as string);
            this.db.prepare("UPDATE workspace_session_uses SET payload=?,payload_digest=? WHERE owner_id=? AND operation_id=? AND state='prepared'")
              .run(stable(input),payloadDigest,this.ownerId,input.operationId);
            return {status:'ready' as const,session:this.session(String(row.id))!,shouldStart:true as const};
          });
        } else if (row.context_digest!==input.contextDigest || previousGuard!==current.guardDigest) {
          return this.transaction(()=>{
            const fresh=this.createSession(input,current,String(row.id),'context_changed_before_launch');
            this.db.prepare("UPDATE workspace_sessions SET availability='unavailable',reason='context_replaced',updated_at=? WHERE owner_id=? AND id=?")
              .run(this.now(),this.ownerId,row.id as string);
            this.db.prepare("UPDATE workspace_session_uses SET session_ref=?,payload=?,payload_digest=?,receipt=NULL WHERE owner_id=? AND operation_id=? AND state='prepared'")
              .run(fresh,stable(input),payloadDigest,this.ownerId,input.operationId);
            return {status:'ready' as const,session:this.session(fresh)!,shouldStart:true as const};
          });
        }
        return {status:'ready' as const,session:this.session(String(oldUse.session_ref))!,shouldStart:true as const};
      }
      const current=this.sessionScope(input);
      return this.transaction(()=>{
        const blocked=this.blockingUse(input,input.operationId); if (blocked) return this.waiting(blocked);
        let candidate:Row|undefined;
        if (input.sessionRef) {
          candidate=this.sessionRow(input.sessionRef) ?? fail('session_not_found');
          if (!this.sameScope(candidate,input)) fail('session_scope_conflict');
        } else if (input.mode!=='new') candidate=this.db.prepare(`SELECT * FROM workspace_sessions
          WHERE owner_id=? AND employee_id=? AND scope_kind=? AND project_id IS ? AND idea_id IS ? AND task_ref=?
          ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(this.ownerId,input.employeeId,input.scopeKind,input.projectId ?? null,
            input.ideaId ?? null,input.taskRef) as Row|undefined;
        const legacy=candidate?.context_digest===null && String(candidate?.source_ref ?? '').startsWith('secretary_sessions:');
        if (legacy && candidate) this.db.prepare('UPDATE workspace_sessions SET context_digest=?,context_snapshot=? WHERE owner_id=? AND id=?')
          .run(input.contextDigest,JSON.stringify({guardDigest:current.guardDigest,provided:input.contextSnapshot ?? null}),this.ownerId,candidate.id as string);
        if (legacy && candidate) candidate=this.sessionRow(String(candidate.id));
        // Older secretary snapshots included every project's changing version. Preserve the existing native
        // conversation when only that obsolete part changed; identity, memories and the registry guard still match.
        if (candidate && candidate.context_digest!==input.contextDigest && this.compatibleSecretaryContext(candidate,input,current.guardDigest)) {
          this.db.prepare('UPDATE workspace_sessions SET context_digest=?,context_snapshot=? WHERE owner_id=? AND id=?')
            .run(input.contextDigest,JSON.stringify({guardDigest:current.guardDigest,provided:input.contextSnapshot ?? null}),this.ownerId,candidate.id as string);
          candidate=this.sessionRow(String(candidate.id));
        }
        const previousGuard=candidate?.context_snapshot?JSON.parse(String(candidate.context_snapshot)).guardDigest:null;
        const suitable=candidate && candidate.availability==='available' && candidate.backend===input.backend
          && candidate.integration_ref===input.integrationRef && candidate.node_id===input.nodeId && candidate.cwd===current.cwd
          && candidate.context_digest===input.contextDigest && previousGuard===current.guardDigest
          && !!candidate.native_session_id && (JSON.parse(String(candidate.capabilities)) as SessionCapabilities).resumable;
        if (input.mode==='resume' && !candidate) fail('session_not_found');
        const predecessor=input.predecessorSessionRef ?? (candidate && !suitable?String(candidate.id):undefined);
        if (predecessor && !this.sessionRow(predecessor)) fail('predecessor_session_not_found');
        let sessionRef:string;
        if (suitable && input.mode!=='new') sessionRef=String(candidate!.id);
        else {
          const reason=input.reason ?? (candidate?'context_or_backend_changed':input.independentReview?'independent_review':'new_task_context');
          sessionRef=this.createSession(input,current,predecessor,reason);
        }
        this.db.prepare(`INSERT INTO workspace_session_uses
          (owner_id,operation_id,session_ref,payload_digest,payload,state,execution_ref,attempt,created_at) VALUES (?,?,?,?,?,'prepared',?,?,?)`)
          .run(this.ownerId,input.operationId,sessionRef,payloadDigest,stable(input),input.executionRef ?? null,input.attempt ?? null,this.now());
        return {status:'ready' as const,session:this.session(sessionRef)!,shouldStart:true as const};
      });
    });
  }

  private compatibleSecretaryContext(row:Row,input:SessionInput,guardDigest:string):boolean {
    if (input.scopeKind!=='owner' || input.taskRef!=='secretary:'+input.employeeId || !row.context_snapshot) return false;
    try {
      const old=JSON.parse(String(row.context_snapshot)) as {guardDigest?:string;provided?:{profile?:unknown;projects?:unknown}};
      const next=input.contextSnapshot as {profile?:unknown;projects?:unknown}|undefined;
      return old.guardDigest===guardDigest && Array.isArray(old.provided?.projects) && next?.projects===undefined
        && old.provided?.profile!==undefined && next?.profile!==undefined && stable(old.provided.profile)===stable(next.profile);
    } catch { return false; }
  }

  private launchScopeFacts(input:SessionInput,cwd:string,workspaceId:string) {
    const location=this.location(workspaceId);
    const project=input.projectId ? this.project(input.projectId) : undefined;
    const linked=input.projectId ? this.db.prepare(`SELECT report_id,worktree,json_extract(goal,'$.checkout') AS checkout FROM engineering_delivery
      WHERE owner_id=? AND project_id=? AND (worktree=? OR json_extract(goal,'$.checkout')=?) ORDER BY report_id`)
        .all(this.ownerId,input.projectId,cwd,cwd) : [];
    return hash(stable({location,projectPath:project?.workspace??null,linked}));
  }

  /** Resolve physical workspace before the database budget/launch transaction,
   * then fence any intervening domain, route, context or location DB changes. */
  prepareLaunch(sessionRef:string,operationId:string) {
    const use=this.use(operationId);
    if (!use||use.session_ref!==sessionRef) fail('session_operation_mismatch');
    const original=JSON.parse(String(use.payload)) as SessionInput;
    const scope=this.sessionScope(original), facts=this.launchScopeFacts(original,scope.cwd,scope.workspace.id);
    const preflight={...scope,facts,payloadDigest:String(use.payload_digest)};
    return (costRef?:string,beforeLaunch?:()=>void)=>this.markLaunching(sessionRef,{operationId,costRef},beforeLaunch,preflight);
  }

  markLaunching(sessionRef:string,input:{operationId:string;costRef?:string},beforeLaunch?:()=>void,
    preflight?:{cwd:string;workspace:WorkspaceRecord;draftDirectory?:string;facts:string;payloadDigest:string}):SessionResult {
    return this.guard(()=>this.transaction(()=>{
      const use=this.use(input.operationId);
      if (!use || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      if (use.state==='finished') return {status:'replayed' as const,session:this.session(sessionRef)!,receipt:JSON.parse(String(use.receipt)) as SessionReceipt};
      if (use.state!=='prepared') return this.waiting(use);
      const original=JSON.parse(String(use.payload)) as SessionInput;
      if (preflight&&(preflight.payloadDigest!==use.payload_digest
        || preflight.facts!==this.launchScopeFacts(original,preflight.cwd,preflight.workspace.id))) fail('session_context_changed');
      const current=this.sessionScope(original,preflight),session=this.sessionRow(sessionRef)!;
      if (session.availability!=='available' || session.cwd!==current.cwd || session.context_digest!==original.contextDigest
        || JSON.parse(String(session.context_snapshot)).guardDigest!==current.guardDigest) fail('session_context_changed');
      const blocked=this.blockingUse(original,input.operationId); if (blocked) return this.waiting(blocked);
      const writer=this.db.prepare("SELECT * FROM workspace_session_uses WHERE session_ref=? AND state IN ('launching','unknown')")
        .get(sessionRef) as Row|undefined;
      if (writer) return this.waiting(writer);
      const domain:ExecutionDomain=original.scopeKind==='owner'?'secretary':original.scopeKind==='idea'?'lab'
        :(original.taskRef.startsWith('draft:')||original.operationId.startsWith('operations-topic'))?'editorial':'engineering';
      const taskId=domain==='editorial'&&original.taskRef.startsWith('draft:')
        ? original.taskRef.slice('draft:'.length)+(original.independentReview?':review':':write') : original.taskRef;
      const admitted=beginExecution(this.db,{ownerId:this.ownerId,domain,taskId,operationId:input.operationId,
        lane:'legacy',inputVersion:String(original.attempt??1)+':'+original.contextDigest,now:this.now(),
        resources:[{kind:'session',key:sessionRef},{kind:'write_path',key:original.draftWritePath ?? current.cwd}],
        ...(domain==='secretary'?{}:{parallelLimit:this.executionSlots,provider:{key:original.backend,limit:2}}),
        replacePrepared:true, ...(input.costRef?{costRef:input.costRef}:{})});
      if (admitted.status==='blocked') fail(admitted.reason);
      if (admitted.status!=='committed') return this.waiting(use);
      // Domain authorization/version checks and their own reservation commit with the intent.
      // The actual native invocation is outside this transaction.
      beforeLaunch?.();
      this.db.prepare("UPDATE workspace_session_uses SET state='launching',launched_at=?,receipt=NULL,dsh_checkpoint=NULL WHERE owner_id=? AND operation_id=? AND state='prepared'")
        .run(this.now(),this.ownerId,input.operationId);
      this.db.prepare('UPDATE workspace_sessions SET updated_at=?,execution_ref=?,attempt=?,dispatch_id=?,task_id=? WHERE owner_id=? AND id=?')
        .run(this.now(),original.executionRef ?? null,original.attempt ?? null,original.dispatchId ?? null,original.taskId ?? null,this.ownerId,sessionRef);
      return {status:'ready' as const,session:this.session(sessionRef)!,shouldStart:true as const};
    }));
  }

  recordNative(sessionRef:string,receipt:NativeSessionReceipt):{status:'recorded';session:SessionRecord}|RegistryDenial {
    return this.guard(()=>this.transaction(()=>{
      const use=this.use(token.parse(receipt.operationId)),session=this.sessionRow(sessionRef);
      if (!use || !session || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      if (!['launching','unknown','finished'].includes(String(use.state))) fail('session_not_launching');
      if (receipt.backend && receipt.backend!==session.backend) fail('native_backend_mismatch');
      if (receipt.cwd && canonical(receipt.cwd)!==session.cwd) fail('native_cwd_mismatch');
      const nativeId=receipt.nativeSessionId===null?null:token.parse(receipt.nativeSessionId);
      if (session.native_session_id && session.native_session_id!==nativeId) fail('native_session_changed');
      if (nativeId) {
        const other=this.db.prepare('SELECT id,owner_id FROM workspace_sessions WHERE node_id=? AND backend=? AND integration_ref=? AND native_session_id=?')
          .get(session.node_id as string,session.backend as string,session.integration_ref as string,nativeId);
        if (other && other.id!==sessionRef) fail('native_session_scope_conflict');
      }
      const caps=capabilitiesSchema.parse(receipt.capabilities ?? JSON.parse(String(session.capabilities)));
      if (!nativeId) { caps.resumable=false;caps.historyReadable=false;caps.openable=false; }
      const openTarget=receipt.openTarget ?? session.open_target as string|null;
      if (openTarget && !/^(https?:\/\/|dsh:\/\/|codex:\/\/|claude:\/\/)/i.test(openTarget)) fail('invalid_session_open_target');
      if (openTarget && openTarget.length>4096) fail('invalid_session_open_target');
      if (!openTarget) caps.openable=false;
      this.db.prepare(`UPDATE workspace_sessions SET native_session_id=?,native_workspace_id=?,capabilities=?,open_target=?,updated_at=?
        WHERE owner_id=? AND id=?`).run(nativeId,receipt.nativeWorkspaceId ?? session.native_workspace_id as string|null,JSON.stringify(caps),
          openTarget,this.now(),this.ownerId,sessionRef);
      return {status:'recorded' as const,session:this.session(sessionRef)!};
    }));
  }

  recordNativeActivity(sessionRef:string,operationId:string,pid?:number) {
    return this.guard(()=>this.transaction(()=>{
      const use=this.use(token.parse(operationId)),session=this.sessionRow(sessionRef);
      if (!use || !session || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      // CLI spawn can precede a native conversation ID. DSH activity requires the original
      // Desktop session and checkpoint; the bridge matches actual activity to that exact prompt.
      if (use.state!=='launching' || (session.backend==='dsh' && !pid && (!session.native_session_id || !use.dsh_checkpoint)))
        return false;
      return confirmExecutionActivity(this.db,this.ownerId,operationId,sessionRef,this.now());
    }));
  }

  recordDshCheckpoint(sessionRef: string, operationId: string, checkpoint: DshTurnCheckpoint) {
    if (!Number.isSafeInteger(checkpoint.afterSeq) || checkpoint.afterSeq < 0 || !/^[0-9a-f]{64}$/.test(checkpoint.promptDigest))
      fail('invalid_dsh_turn_checkpoint');
    const recorded = this.db.prepare(`UPDATE workspace_session_uses SET dsh_checkpoint=?
      WHERE owner_id=? AND operation_id=? AND session_ref=? AND state='launching'
        AND EXISTS (SELECT 1 FROM workspace_sessions WHERE owner_id=? AND id=? AND backend='dsh')`)
      .run(JSON.stringify(checkpoint),this.ownerId,operationId,sessionRef,this.ownerId,sessionRef);
    if (!recorded.changes) fail('session_operation_mismatch');
  }

  finishSession(sessionRef:string,receipt:SessionReceipt):{status:'recorded';session:SessionRecord;receipt:SessionReceipt}|RegistryDenial {
    return this.guard(()=>this.transaction(()=>{
      token.parse(receipt.operationId);
      if (!['completed','failed','unknown','not_started'].includes(receipt.outcome)) fail('invalid_session_outcome');
      if (stable(receipt).length>128_000) fail('session_receipt_too_large');
      const use=this.use(receipt.operationId),session=this.sessionRow(sessionRef);
      if (!use || !session || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      if (use.state==='finished') {
        const prior=JSON.parse(String(use.receipt)) as SessionReceipt;
        const fenced=prior.reason==='execution_revoked' && receipt.outcome!=='failed'
          && stable(prior)===stable({...receipt,outcome:'failed',reason:'execution_revoked'});
        if (!fenced && stable(prior)!==stable(receipt)) fail('session_receipt_conflict');
        return {status:'recorded' as const,session:this.session(sessionRef)!,receipt:prior};
      }
      if (use.state==='unknown' && receipt.outcome!=='unknown') fail('session_reconciliation_required');
      if (receipt.outputRef) {
        const artifact=this.artifact(receipt.outputRef);
        if (!artifact || artifact.sessionRef!==sessionRef || artifact.projectId!==session.project_id) fail('session_output_scope_conflict');
        if (!artifact.available) fail('session_output_unavailable');
      }
      if (receipt.outcome==='completed' && use.state!=='launching') fail('session_not_launching');
      if (executionAttempt(this.db,this.ownerId,receipt.operationId)) {
        const observed=recordExecution(this.db,this.ownerId,receipt.operationId,{
          kind:receipt.outcome==='failed'?'stopped':receipt.outcome,
          evidenceRef:receipt.outputRef??hash(stable(receipt)),now:this.now()});
        if (observed.status==='blocked') fail(observed.reason);
        if (observed.state==='stopped' && receipt.outcome!=='failed')
          receipt={...receipt,outcome:'failed',reason:'execution_revoked'};
      }
      const state=receipt.outcome==='not_started'?'prepared':receipt.outcome==='unknown'?'unknown':'finished';
      this.db.prepare('UPDATE workspace_session_uses SET state=?,receipt=?,finished_at=? WHERE owner_id=? AND operation_id=?')
        .run(state,JSON.stringify(receipt),state==='prepared'?null:this.now(),this.ownerId,receipt.operationId);
      if (!this.retireRejectedDshContext(sessionRef,session,receipt))
        this.db.prepare('UPDATE workspace_sessions SET updated_at=? WHERE owner_id=? AND id=?').run(this.now(),this.ownerId,sessionRef);
      return {status:'recorded' as const,session:this.session(sessionRef)!,receipt};
    }));
  }

  // A known rejection permanently disqualifies this context for automatic native resumption.
  // Keep the native ID and history to inspect, and mark it in the same transaction as the failed receipt.
  private retireRejectedDshContext(sessionRef:string,session:Row,receipt:SessionReceipt) {
    if (session.backend!=='dsh' || receipt.outcome!=='failed' || !receipt.reason || !['image_unscreenable','no_adapter','dsh_preset_refused','dsh_turn_limit'].includes(receipt.reason)) return false;
    this.db.prepare("UPDATE workspace_sessions SET availability='unavailable',reason=?,updated_at=? WHERE owner_id=? AND id=?")
      .run(receipt.reason,this.now(),this.ownerId,sessionRef);
    return true;
  }

  /** Stops offering a native session for resumption after a finished, failed
   * turn in it. Its history and receipts stay; the next task turn starts fresh
   * with this session as predecessor. */
  retireSession(sessionRef:string,reason:string):{status:'recorded';session:SessionRecord}|RegistryDenial {
    return this.guard(()=>this.transaction(()=>{
      if (typeof reason!=='string' || !reason.trim() || reason.length>200) fail('retirement_reason_required');
      const session=this.sessionRow(sessionRef) ?? fail('session_not_found');
      if (this.db.prepare("SELECT 1 FROM workspace_session_uses WHERE owner_id=? AND session_ref=? AND state IN ('launching','unknown')")
        .get(this.ownerId,sessionRef)) fail('session_reconciliation_required');
      if (session.availability==='available') this.db.prepare("UPDATE workspace_sessions SET availability='unavailable',reason=?,updated_at=? WHERE owner_id=? AND id=?")
        .run(reason,this.now(),this.ownerId,sessionRef);
      return {status:'recorded' as const,session:this.session(sessionRef)!};
    }));
  }

  /** Called once by the daemon after acquiring its normal exclusive lock. It
   * records uncertainty, never asserts that the old worker has stopped. */
  recoverLaunching() {
    return this.transaction(()=>{
      recoverExecutions(this.db,this.ownerId,this.now());
      const changed=this.db.prepare("UPDATE workspace_session_uses SET state='unknown' WHERE owner_id=? AND state='launching'").run(this.ownerId);
      return {recovered:Number(changed.changes)};
    });
  }

  cancelPrepared(sessionRef:string,input:{operationId:string;reason:string}):{status:'recorded';session:SessionRecord;receipt:SessionReceipt}|RegistryDenial {
    return this.guard(()=>this.transaction(()=>{
      if (typeof input.reason!=='string' || !input.reason.trim() || input.reason.length>2000) fail('cancellation_reason_required');
      const use=this.use(input.operationId),session=this.sessionRow(sessionRef);
      if (!use || !session || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      const receipt:SessionReceipt={operationId:input.operationId,outcome:'not_started',reason:'cancelled_before_launch',evidence:{reason:input.reason}};
      if (use.state==='finished' && stable(JSON.parse(String(use.receipt)))===stable(receipt)) return {status:'recorded' as const,session:this.session(sessionRef)!,receipt};
      if (use.state!=='prepared') fail('session_not_prepared');
      this.db.prepare("UPDATE workspace_session_uses SET state='finished',receipt=?,finished_at=? WHERE owner_id=? AND operation_id=? AND state='prepared'")
        .run(JSON.stringify(receipt),this.now(),this.ownerId,input.operationId);
      return {status:'recorded' as const,session:this.session(sessionRef)!,receipt};
    }));
  }

  /** A native session may contain several turns. Only canonical output roles
   * of this exact operation can prove its result; an input, diagnostic, or
   * output of another attempt is not a receipt for this use. */
  private isExactReconciledOutput(sessionRef:string, session:Row, operationId:string, artifactOperation:string):boolean {
    if (artifactOperation===operationId+':output' || artifactOperation===operationId+':'+sessionRef+':output') return true;
    if (session.backend!=='dsh') return false;
    if (session.scope_kind==='project' && operationId.startsWith('operations-writer:'))
      return artifactOperation===operationId+':late-dsh-writer-receipt';
    if (session.scope_kind==='project' && operationId.startsWith('operations-review:'))
      return artifactOperation===operationId+':late-dsh-editorial-receipt';
    if (session.scope_kind==='idea' && operationId.startsWith('idea-operation-'))
      return artifactOperation===operationId+':late-dsh-research-receipt';
    return false;
  }

  reconcileSession(sessionRef:string,input:{operationId:string;processStopped:true;evidence:string;
    outcome?:'completed'|'failed'|'not_started';outputRef?:string;checkpoint?:unknown;failureCode?:DshTerminalFailure|'no_adapter'|'dsh_turn_limit'}) {
    return this.guard(()=>this.transaction(()=>{
      if (input.processStopped!==true || typeof input.evidence!=='string' || !input.evidence.trim() || input.evidence.length>8000)
        fail('process_stop_evidence_required');
      const use=this.use(input.operationId),session=this.sessionRow(sessionRef);
      if (!use || !session || use.session_ref!==sessionRef) fail('session_operation_mismatch');
      const outcome=input.outcome ?? 'failed';
      const secretaryFailure=(input.failureCode==='no_adapter' || input.failureCode==='dsh_turn_limit') &&
        session.scope_kind==='owner' && session.task_ref==='secretary:'+session.employee_id && !!use.dsh_checkpoint;
      if (input.failureCode && ((!secretaryFailure && !['image_unscreenable','rate_limited'].includes(input.failureCode))
          || session.backend!=='dsh' || outcome!=='failed'))
        fail('invalid_session_outcome');
      const receipt:SessionReceipt={operationId:input.operationId,outcome,
        evidence:{processStopped:true,text:input.evidence},reason:input.failureCode ?? 'process_stop_reconciled',
        ...(input.outputRef?{outputRef:input.outputRef}:{}),...(input.checkpoint===undefined?{}:{checkpoint:input.checkpoint})};
      if (use.state==='finished') {
        const prior=JSON.parse(String(use.receipt)) as SessionReceipt;
        const fenced=prior.reason==='execution_revoked' && receipt.outcome!=='failed'
          && stable(prior)===stable({...receipt,outcome:'failed',reason:'execution_revoked'});
        if (!fenced && stable(prior)!==stable(receipt)) fail('session_receipt_conflict');
        return {status:'recorded' as const,session:this.session(sessionRef)!,receipt:prior};
      }
      if (!['unknown','launching'].includes(String(use.state))) fail('session_not_pending_reconciliation');
      if (input.outputRef) {
        const artifact=this.artifact(input.outputRef);
        if (!artifact || artifact.sessionRef!==sessionRef || artifact.projectId!==session.project_id || !artifact.available)
          fail('session_output_scope_conflict');
        if (!this.isExactReconciledOutput(sessionRef,session,input.operationId,artifact.operationId))
          fail('session_output_operation_mismatch');
      }
      if (receipt.outcome==='completed' && !receipt.outputRef) fail('reconciled_output_required');
      if (executionAttempt(this.db,this.ownerId,input.operationId)) {
        const observed=recordExecution(this.db,this.ownerId,input.operationId,{
          kind:outcome==='failed'?'stopped':outcome,evidenceRef:input.outputRef??hash(stable(receipt)),now:this.now()});
        if(observed.status==='blocked') fail(observed.reason);
        if (observed.state==='stopped' && outcome!=='failed') {
          receipt.outcome='failed';
          receipt.reason='execution_revoked';
        }
      }
      // This is only the native writer's reconciliation. No domain execution,
      // budget, evaluation or publication row is changed here.
      this.db.prepare('UPDATE workspace_session_uses SET state=?,receipt=?,finished_at=? WHERE owner_id=? AND operation_id=?')
        .run(receipt.outcome==='not_started'?'prepared':'finished',JSON.stringify(receipt),this.now(),this.ownerId,input.operationId);
      this.retireRejectedDshContext(sessionRef,session,receipt);
      return {status:'recorded' as const,session:this.session(sessionRef)!,receipt};
    }));
  }

  adoptSecretarySession(employeeId:string,input:{backend:AgentKind;nativeSessionId:string;cwd:string;
    nativeWorkspaceId?:string|null;capabilities?:SessionCapabilities;integrationRef?:string}):SessionRecord|RegistryDenial {
    return this.guard(()=>{
      const employee=this.employee(employeeId,true);
      if (this.currentSecretary()!==employeeId || !employee.roles.includes('secretary')) fail('invalid_owner_coordination_scope');
      const recorded=this.db.prepare('SELECT agent,session_id FROM secretary_sessions WHERE owner_id=?').get(this.ownerId);
      if (!recorded || recorded.agent!==input.backend || recorded.session_id!==input.nativeSessionId) fail('secretary_session_source_mismatch');
      const home=this.employeeHome(employeeId),cwd=canonical(input.cwd);
      if (cwd!==home.path) fail('session_cwd_outside_scope');
      const integration=input.integrationRef ?? 'default';
      const old=this.db.prepare('SELECT * FROM workspace_sessions WHERE node_id=? AND backend=? AND integration_ref=? AND native_session_id=?')
        .get(this.nodeId,input.backend,integration,input.nativeSessionId) as Row|undefined;
      if (old) {
        if (old.owner_id!==this.ownerId || old.employee_id!==employeeId || old.scope_kind!=='owner' || old.task_ref!=='secretary:'+employeeId)
          fail('native_session_scope_conflict');
        return this.session(String(old.id))!;
      }
      const sessionRef='session-'+hash(this.ownerId+'\nlegacy-secretary\n'+input.backend+'\n'+input.nativeSessionId);
      this.db.prepare(`INSERT INTO workspace_sessions
        (id,owner_id,employee_id,scope_kind,task_ref,backend,integration_ref,node_id,cwd,workspace_id,native_session_id,native_workspace_id,
         capabilities,reason,source_ref,created_at,updated_at) VALUES (?,?,?,'owner',?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(sessionRef,this.ownerId,employeeId,'secretary:'+employeeId,input.backend,integration,this.nodeId,cwd,home.id,
          token.parse(input.nativeSessionId),input.nativeWorkspaceId ?? null,JSON.stringify(input.capabilities ?? {persistent:true,historyReadable:false,resumable:true,openable:false}),
          'legacy_secretary_compatibility','secretary_sessions:'+this.ownerId,this.now(),this.now());
      return this.session(sessionRef)!;
    });
  }

  adoptProjectSession(raw:SessionInput,receipt:{nativeSessionId:string;sourceRef:string;capabilities?:SessionCapabilities}):SessionResult {
    return this.guard(()=>{
      const input=this.normalizedInput(raw);
      if (input.scopeKind!=='project' || !input.projectId) fail('project_session_required');
      const source=this.db.prepare('SELECT project_id,employee_id,requested_session FROM engineering_delivery WHERE owner_id=? AND report_id=?')
        .get(this.ownerId,receipt.sourceRef);
      const selection=source?.requested_session?JSON.parse(String(source.requested_session)):null;
      if (!source || source.project_id!==input.projectId || source.employee_id!==input.employeeId || selection?.mode!=='resume'
        || selection.tool!==input.backend || selection.sessionId!==receipt.nativeSessionId) fail('explicit_session_source_mismatch');
      const indexed=this.db.prepare('SELECT * FROM workspace_sessions WHERE node_id=? AND backend=? AND integration_ref=? AND native_session_id=?')
        .get(this.nodeId,input.backend,input.integrationRef!,receipt.nativeSessionId) as Row|undefined;
      if (indexed && (indexed.owner_id!==this.ownerId || !this.sameScope(indexed,input))) fail('native_session_scope_conflict');
      const result=this.beginSession(input);
      if (result.status!=='ready') return result;
      if (indexed && indexed.id!==result.session.sessionRef) fail('native_session_scope_conflict');
      this.db.prepare(`UPDATE workspace_sessions SET native_session_id=?,capabilities=?,source_ref=?,reason='explicit_owner_selection'
        WHERE owner_id=? AND id=?`).run(token.parse(receipt.nativeSessionId),JSON.stringify(receipt.capabilities ?? {persistent:true,historyReadable:false,resumable:true,openable:false}),
          'engineering_delivery:'+receipt.sourceRef,this.ownerId,result.session.sessionRef);
      return {status:'ready' as const,session:this.session(result.session.sessionRef)!,shouldStart:true as const};
    });
  }

  /** Discovery can record native facts, never invent a historical employee or
   * a task assignment. Future explicit adoption needs independent evidence. */
  recordHistory(input:{backend:AgentKind;nativeSessionId:string;cwd:string;sourceRef:string;integrationRef?:string;
    nativeWorkspaceId?:string;capabilities?:SessionCapabilities;nodeId?:string}):SessionRecord|RegistryDenial {
    return this.guard(()=>{
      this.local(input.nodeId); token.parse(input.nativeSessionId); token.parse(input.sourceRef);
      const integration=input.integrationRef ?? 'default',cwd=canonical(input.cwd,true);
      const old=this.db.prepare('SELECT id,owner_id FROM workspace_sessions WHERE node_id=? AND backend=? AND integration_ref=? AND native_session_id=?')
        .get(this.nodeId,input.backend,integration,input.nativeSessionId);
      if (old) { if (old.owner_id!==this.ownerId) fail('native_session_scope_conflict'); return this.session(String(old.id))!; }
      const ref='history-'+hash(this.ownerId+'\n'+input.backend+'\n'+integration+'\n'+input.nativeSessionId);
      this.db.prepare(`INSERT INTO workspace_sessions
        (id,owner_id,scope_kind,backend,integration_ref,node_id,cwd,native_session_id,native_workspace_id,capabilities,source_ref,availability,created_at,updated_at)
        VALUES (?,?,'unassigned',?,?,?,?,?,?,?,?,'unassigned',?,?)`).run(ref,this.ownerId,input.backend,integration,this.nodeId,cwd,
          input.nativeSessionId,input.nativeWorkspaceId ?? null,JSON.stringify(input.capabilities ?? emptyCapabilities),input.sourceRef,this.now(),this.now());
      return this.session(ref)!;
    });
  }

  private artifactRow(artifactId:string) {
    return this.db.prepare('SELECT * FROM workspace_artifacts WHERE owner_id=? AND id=?').get(this.ownerId,artifactId) as Row|undefined;
  }

  artifact(artifactId:string,verifyContent=true):ArtifactRecord|undefined {
    const row=this.artifactRow(artifactId); if (!row) return;
    let unavailableReason:string|null=null;
    try {
      if (row.pruned_at!==null && row.pruned_at!==undefined) fail('artifact_pruned');
      this.local(String(row.node_id));
      const workspace=this.location(String(row.workspace_id)) ?? fail('artifact_workspace_missing');
      const isRegistryEvidence=workspace.kind==='execution' && workspace.purpose==='evidence';
      if (workspace.project_id!==row.project_id || (!isRegistryEvidence && workspace.idea_id!==row.idea_id))
        fail('artifact_scope_conflict');
      if (row.project_id===null && (workspace.kind!=='employee' || workspace.employee_id!==row.employee_id)) fail('artifact_scope_conflict');
      const expected=join(String(workspace.path),relativePath(String(row.relative_path)));
      // Repeated evidence points at the first saved copy of the same content in the same evidence directory.
      if (row.path!==expected && !(isRegistryEvidence && this.sharedCopy(row))) fail('artifact_path_escape');
      if (verifyContent) {
        const bytes=readBounded(String(workspace.path),String(row.path),this.maxArtifactBytes);
        if (bytes.length!==Number(row.size) || hash(bytes)!==row.digest) fail('artifact_digest_mismatch');
      } else {
        // Listing only checks indexed metadata and filesystem presence. Actual
        // bytes are verified on explicit read/download, never on every poll.
        const entry=lstatSync(String(row.path));
        if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink!==1) fail('artifact_not_regular');
      }
    } catch (error) { unavailableReason=error instanceof WorkspaceRegistryError?error.reason:'artifact_unavailable'; }
    return {id:String(row.id),ownerId:this.ownerId,operationId:String(row.operation_id),workspaceId:String(row.workspace_id),
      projectId:row.project_id as string|null,ideaId:row.idea_id as string|null,employeeId:row.employee_id as string|null,
      sessionRef:row.session_ref as string|null,taskRef:row.task_ref as string|null,relativePath:String(row.relative_path),
      path:String(row.path),storageRef:String(row.id),nodeId:String(row.node_id),digest:String(row.digest),size:Number(row.size),
      mediaType:String(row.media_type),sourceRef:row.source_ref as string|null,sourceDigest:row.source_digest as string|null,
      createdAt:Number(row.created_at),available:unavailableReason===null,unavailableReason};
  }

  artifacts(filters:RegistryFilter={},limit?:number):ArtifactRecord[] {
    const where=['a.owner_id=?'],parameters:Array<string|number>=[this.ownerId];
    for (const [value,column] of [[filters.employeeId,'employee_id'],[filters.projectId,'project_id'],
      [filters.ideaId,'idea_id'],[filters.taskRef,'task_ref'],[filters.sessionRef,'session_ref']] as Array<[string|undefined,string]>) {
      if (value) { where.push('a.'+column+'=?'); parameters.push(value); }
    }
    if (filters.workRequestId || filters.taskId) {
      const scope=['s.owner_id=a.owner_id','s.id=a.session_ref'];
      if (filters.workRequestId) { scope.push('s.work_request_id=?'); parameters.push(filters.workRequestId); }
      if (filters.taskId) { scope.push('s.task_id=?'); parameters.push(filters.taskId); }
      where.push('EXISTS (SELECT 1 FROM workspace_sessions s WHERE '+scope.join(' AND ')+')');
    }
    if (limit!==undefined) parameters.push(Math.max(1,Math.min(limit,500)));
    const rows=this.db.prepare('SELECT a.id FROM workspace_artifacts a WHERE '+where.join(' AND ')
      +' ORDER BY a.created_at DESC,a.id DESC'+(limit===undefined?'':' LIMIT ?')).all(...parameters);
    return rows.map(row=>this.artifact(String(row.id),false)!);
  }

  readArtifact(artifactId:string):{status:'read';artifact:ArtifactRecord;content:string;encoding:'utf8'|'base64'}|RegistryDenial {
    return this.guard(()=>{
      const artifact=this.artifact(artifactId) ?? fail('artifact_not_found');
      if (!artifact.available) fail(artifact.unavailableReason!);
      const workspace=this.location(artifact.workspaceId)!;
      const bytes=readBounded(String(workspace.path),artifact.path,this.maxArtifactBytes);
      if (hash(bytes)!==artifact.digest || bytes.length!==artifact.size) fail('artifact_digest_mismatch');
      const text=/^(text\/|application\/(json|[a-z0-9.+-]+\+json|xml|yaml|x-yaml))/.test(artifact.mediaType);
      return {status:'read' as const,artifact,content:bytes.toString(text?'utf8':'base64'),encoding:text?'utf8' as const:'base64' as const};
    });
  }

  saveArtifact(input:ArtifactInput):ArtifactRecord {
    token.parse(input.operationId); relativePath(input.relativePath);
    if (input.storage && !['project','registry','employee'].includes(input.storage)) fail('invalid_artifact_storage');
    if (input.storage==='employee') {
      if (input.projectId!==undefined || input.ideaId!==undefined || !input.employeeId || !input.sessionRef) fail('owner_artifact_scope_required');
      const session=this.sessionRow(input.sessionRef) ?? fail('session_not_found');
      if (session.scope_kind!=='owner' || session.employee_id!==input.employeeId || session.project_id!==null || session.idea_id!==null)
        fail('artifact_session_scope_conflict');
    } else {
      if (!input.projectId) fail('artifact_project_required');
      this.project(input.projectId);
    }
    if (input.employeeId) this.employee(input.employeeId);
    if (input.sourceDigest) digest.parse(input.sourceDigest);
    if (input.sourceRef && input.sourceRef.length>8000) fail('invalid_artifact_source');
    if (typeof input.content!=='string' && !(input.content instanceof Uint8Array)) fail('invalid_artifact_content');
    const content=typeof input.content==='string'?Buffer.from(input.content,'utf8'):Buffer.from(input.content);
    if (content.length>this.maxArtifactBytes) fail('artifact_too_large');
    const mediaType=input.mediaType ?? (typeof input.content==='string'?'text/plain; charset=utf-8':'application/octet-stream');
    if (!mediaType || mediaType.length>200 || /[\r\n\0]/.test(mediaType)) fail('invalid_artifact_media_type');
    const requestDigest=hash(stable({...input,content:hash(content),mediaType}));
    const old=this.db.prepare('SELECT * FROM workspace_artifacts WHERE owner_id=? AND operation_id=?').get(this.ownerId,input.operationId) as Row|undefined;
    if (old) {
      if (old.payload_digest!==requestDigest) fail('operation_payload_conflict');
      const saved=this.artifact(String(old.id))!;
      if (!saved.available) fail(saved.unavailableReason!);
      return saved;
    }
    // Private evidence can be stored outside a project checkout while still
    // being indexed to its authorized Idea. Verify that Idea's lab scope first.
    if (input.storage==='registry' && input.ideaId) this.ideaDirectory(input.projectId!,input.ideaId);
    const workspace=input.storage==='employee'?this.employeeHome(input.employeeId!)
      :input.storage==='registry'?this.evidenceDirectory(input.projectId!)
      :input.ideaId?this.ideaDirectory(input.projectId!,input.ideaId):this.projectDirectory(input.projectId!);
    if (!workspace.available) fail(workspace.unavailableReason!);
    if (input.sessionRef) {
      const session=this.sessionRow(input.sessionRef) ?? fail('session_not_found');
      if (session.project_id!==(input.projectId ?? null) || session.idea_id!==(input.ideaId ?? null)
        || (input.employeeId && session.employee_id!==input.employeeId) || (input.taskRef && session.task_ref!==input.taskRef)) fail('artifact_session_scope_conflict');
    }
    const path=join(workspace.path,input.relativePath),contentDigest=hash(content);
    const previous=this.db.prepare('SELECT digest FROM workspace_artifacts WHERE node_id=? AND (path=? OR (workspace_id=? AND relative_path=?))')
      .all(this.nodeId,path,workspace.id,input.relativePath);
    if (previous.some(item=>item.digest!==contentDigest)) fail('artifact_path_conflict');
    // Evidence repeats the same material across reviews and turns: one copy on disk is enough.
    const shared=workspace.kind==='execution' && workspace.purpose==='evidence' && !existsSync(path)
      ? this.firstCopy(workspace.id,workspace.path,contentDigest) : undefined;
    if (!shared) immutableFile(workspace.path,path,content,this.maxArtifactBytes);
    const stored=shared ?? path;
    const artifactId='artifact-'+hash(this.ownerId+'\n'+input.operationId);
    this.transaction(()=>{
      this.db.prepare(`INSERT INTO workspace_artifacts
        (id,owner_id,operation_id,payload_digest,workspace_id,project_id,idea_id,employee_id,session_ref,task_ref,relative_path,path,node_id,
         digest,size,media_type,source_ref,source_digest,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(artifactId,this.ownerId,input.operationId,requestDigest,workspace.id,input.projectId ?? null,input.ideaId ?? null,input.employeeId ?? null,
          input.sessionRef ?? null,input.taskRef ?? null,input.relativePath,stored,this.nodeId,contentDigest,content.length,mediaType,
          input.sourceRef ?? null,input.sourceDigest ?? null,this.now());
    });
    return this.artifact(artifactId)!;
  }

  private evidenceDirectory(projectId:string):WorkspaceRecord {
    const project=this.projectDirectory(projectId);
    const ref='evidence-'+hash(this.ownerId+'\n'+projectId),old=this.location(ref);
    if (old) { const value=this.workspace(old); if (!value.available) fail(value.unavailableReason!); return value; }
    this.ensureDataDirectory(); const path=join(this.dataDirectory,'workspace-evidence',projectId);
    this.ownership(path,projectId,null); safeDirectory(this.dataDirectory,path,true);
    return this.insertLocation({id:ref,kind:'execution',projectId,parentId:project.id,path,purpose:'evidence',managed:true});
  }

  /** The file of the first saved artifact with this content in an evidence directory, if it still holds that content. */
  private firstCopy(workspaceId:string,root:string,digest:string) {
    for (const row of this.db.prepare('SELECT path,relative_path FROM workspace_artifacts WHERE owner_id=? AND workspace_id=? AND digest=? ORDER BY created_at,id')
      .all(this.ownerId,workspaceId,digest) as Row[]) {
      const path=String(row.path);
      if (path!==join(root,relativePath(String(row.relative_path)))) continue;
      try { if (hash(readBounded(root,path,this.maxArtifactBytes))===digest) return path; } catch { /* try the next copy */ }
    }
    return undefined;
  }

  /** A row pointing away from its own location is valid only when another artifact of the same content owns that file. */
  private sharedCopy(row:Row) {
    const workspace=this.location(String(row.workspace_id))!;
    return (this.db.prepare('SELECT relative_path FROM workspace_artifacts WHERE owner_id=? AND workspace_id=? AND digest=? AND path=? AND id<>?')
      .all(this.ownerId,row.workspace_id as string,row.digest as string,row.path as string,row.id as string) as Row[])
      .some(owner=>join(String(workspace.path),relativePath(String(owner.relative_path)))===row.path);
  }

  /** Evidence saved before copies were shared: point repeats at the first copy and remove the extra files.
   * A file that no longer matches its recorded digest is left alone. */
  shareDuplicateEvidence() {
    const groups=this.db.prepare(`SELECT a.workspace_id,a.digest FROM workspace_artifacts a JOIN workspace_locations l
      ON l.owner_id=a.owner_id AND l.id=a.workspace_id WHERE a.owner_id=? AND l.kind='execution' AND l.purpose='evidence'
      AND a.pruned_at IS NULL GROUP BY a.workspace_id,a.digest HAVING count(DISTINCT a.path)>1`).all(this.ownerId) as Row[];
    let shared=0,bytes=0;
    for (const group of groups) {
      const workspace=this.location(String(group.workspace_id))!,root=String(workspace.path),digest=String(group.digest);
      const first=this.firstCopy(String(group.workspace_id),root,digest);
      if (!first) continue;
      const extra=(this.db.prepare('SELECT id,path,size FROM workspace_artifacts WHERE owner_id=? AND workspace_id=? AND digest=? AND path<>? AND pruned_at IS NULL')
        .all(this.ownerId,group.workspace_id as string,digest,first) as Row[]).filter(row=>{
          try { return hash(readBounded(root,String(row.path),this.maxArtifactBytes))===digest; } catch { return false; }
        });
      if (!extra.length) continue;
      this.transaction(()=>{ for (const row of extra) this.db.prepare('UPDATE workspace_artifacts SET path=? WHERE owner_id=? AND id=?').run(first,this.ownerId,row.id as string); });
      for (const row of extra) {
        try { unlinkSync(String(row.path)); shared++; bytes+=Number(row.size); } catch { /* the row already reads the first copy */ }
      }
    }
    return {shared,bytes};
  }

  /** A week after a draft's ticket closes: remove its call process files (prompt, input, sources, raw output) and
   * keep the review conclusion, frozen package, draft files and receipts. Returns how many files were removed. */
  pruneDraftProcess(projectId:string,draftId:string) {
    const prefix='draft-history/'+encodeURIComponent(draftId)+'/';
    const rows=(this.db.prepare(`SELECT a.id,a.path,a.relative_path FROM workspace_artifacts a JOIN workspace_locations l ON l.owner_id=a.owner_id AND l.id=a.workspace_id
      WHERE a.owner_id=? AND a.project_id=? AND l.kind='execution' AND l.purpose='evidence' AND a.pruned_at IS NULL
      AND substr(a.relative_path,1,length(?))=? AND a.relative_path LIKE '%/sessions/%'`).all(this.ownerId,projectId,prefix,prefix) as Row[])
      // Judge each artifact by its own name: a shared row's path may be another artifact's file.
      .filter(row=>processFile.test(String(row.relative_path)));
    if (!rows.length) return 0;
    this.transaction(()=>{ for (const row of rows) this.db.prepare('UPDATE workspace_artifacts SET pruned_at=? WHERE owner_id=? AND id=?').run(this.now(),this.ownerId,row.id as string); });
    let removed=0;
    for (const path of new Set(rows.map(row=>String(row.path)))) {
      // A shared copy still read by a kept artifact stays.
      if (this.db.prepare('SELECT 1 FROM workspace_artifacts WHERE owner_id=? AND path=? AND pruned_at IS NULL').get(this.ownerId,path)) continue;
      try { unlinkSync(path); removed++; } catch { /* already gone */ }
    }
    return removed;
  }

  /** The workspace's artifact list as of now, read from the artifacts themselves. */
  manifest(workspaceId:string) {
    const workspace=this.location(workspaceId);
    if (!workspace) return undefined;
    const files=this.db.prepare(`SELECT id,relative_path AS relativePath,digest,size,media_type AS mediaType,source_ref AS sourceRef,source_digest AS sourceDigest,
      created_at AS createdAt FROM workspace_artifacts WHERE owner_id=? AND workspace_id=? AND pruned_at IS NULL ORDER BY relative_path,id`).all(this.ownerId,workspaceId) as Row[];
    if (!files.length) return undefined;
    const createdAt=files.reduce((latest,file)=>Math.max(latest,Number(file.createdAt)),0);
    const body={workspaceId,nodeId:workspace.node_id,root:workspace.path,files:files.map(({createdAt:_at,...file})=>file)};
    return {revision:files.length,digest:hash(JSON.stringify(body)),body,createdAt};
  }

  overview(filters:RegistryFilter={}) {
    const all=(this.db.prepare('SELECT * FROM workspace_locations WHERE owner_id=? ORDER BY kind,path').all(this.ownerId) as Row[])
      .map(row=>this.workspace(row));
    const sessions=this.sessions(filters,200),artifacts=this.artifacts(filters,200),constrained=Object.values(filters).some(Boolean);
    const projectIds=new Set([...(filters.projectId?[filters.projectId]:[]),...sessions.map(item=>item.projectId),...artifacts.map(item=>item.projectId)].filter(nonempty));
    const employeeIds=new Set([...(filters.employeeId?[filters.employeeId]:[]),...sessions.map(item=>item.employeeId),...artifacts.map(item=>item.employeeId)].filter(nonempty));
    const workspaceIds=new Set([...sessions.map(item=>item.workspaceId),...artifacts.map(item=>item.workspaceId)].filter(nonempty));
    if (filters.ideaId) for (const item of all) if (item.ideaId===filters.ideaId && (!filters.projectId || item.projectId===filters.projectId)) {
      workspaceIds.add(item.id); if (item.projectId) projectIds.add(item.projectId);
    }
    const onlyProject=!!filters.projectId && Object.entries(filters).every(([key,value])=>key==='projectId' || !value);
    const workspaces=all.filter(item=>item.kind!=='employee' && (!constrained || workspaceIds.has(item.id)
      || (item.kind==='project' && projectIds.has(item.projectId)) || (onlyProject && item.projectId===filters.projectId)));
    const personalSpaces=all.filter(item=>item.kind==='employee' && (!constrained || employeeIds.has(item.employeeId)));
    const projects=this.db.prepare('SELECT id,workspace FROM projects WHERE owner_id=? ORDER BY id').all(this.ownerId)
      .filter(item=>!constrained || projectIds.has(String(item.id))).map(item=>{
        const workspace=all.find(row=>row.kind==='project' && row.projectId===item.id);
        return {projectId:String(item.id),registered:!!workspace,configuredPath:String(item.workspace),
          suggestedManagedPath:join(this.managedRoot,String(item.id)),version:workspace?.version ?? 0};
      });
    return {dataDirectory:this.dataDirectory,managedRoot:this.managedRoot,nodeId:this.nodeId,projects,workspaces,personalSpaces,
      sessions,artifacts};
  }
}
