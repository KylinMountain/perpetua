import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** Only execution facts are stored here. Ticket, review, publication and project truth stays with its department. */
export const executionProtocolMigration = `
  CREATE TABLE execution_routes (
    owner_id TEXT NOT NULL, domain TEXT NOT NULL, task_id TEXT NOT NULL,
    lane TEXT NOT NULL CHECK(lane IN ('legacy','pika')), epoch INTEGER NOT NULL CHECK(epoch>0),
    phase TEXT NOT NULL CHECK(phase IN ('open','draining','revoked')), changed_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,domain,task_id)
  ) STRICT;
  CREATE TABLE execution_attempts (
    owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, domain TEXT NOT NULL, task_id TEXT NOT NULL,
    lane TEXT NOT NULL CHECK(lane IN ('legacy','pika')), route_epoch INTEGER NOT NULL,
    input_version TEXT NOT NULL, spec_digest TEXT NOT NULL, resources TEXT NOT NULL CHECK(json_valid(resources)),
    cost_ref TEXT, occupies_slot INTEGER NOT NULL CHECK(occupies_slot IN (0,1)), state TEXT NOT NULL CHECK(state IN ('launch_committed','running','unknown','not_started','stopped','completed')),
    claimed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER, evidence_ref TEXT,
    PRIMARY KEY(owner_id,operation_id),
    FOREIGN KEY(owner_id,domain,task_id) REFERENCES execution_routes(owner_id,domain,task_id)
  ) STRICT;
  CREATE UNIQUE INDEX execution_one_unsettled_attempt ON execution_attempts(owner_id,domain,task_id)
    WHERE state IN ('launch_committed','running','unknown');
  CREATE INDEX execution_admission_resources ON execution_attempts(owner_id,state,domain,task_id);
  CREATE TABLE execution_evidence (
    owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, kind TEXT NOT NULL,
    ref TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY(owner_id,operation_id,kind,ref),
    FOREIGN KEY(owner_id,operation_id) REFERENCES execution_attempts(owner_id,operation_id)
  ) STRICT;
`;

export type ExecutionDomain = 'secretary'|'editorial'|'lab'|'engineering';
export type ExecutionLane = 'legacy'|'pika';
export type ExecutionResource = {kind:'write_path'|'session'|'git_ref'|'external'|'provider'|'git_layout_prepare'|'git_layout_cleanup';key:string};
type State = 'launch_committed'|'running'|'unknown'|'not_started'|'stopped'|'completed';
type Row = {owner_id:string;operation_id:string;domain:ExecutionDomain;task_id:string;lane:ExecutionLane;route_epoch:number;
  input_version:string;spec_digest:string;resources:string;cost_ref:string|null;occupies_slot:number;state:State;revoked_at:number|null;evidence_ref:string|null};
type Route = {lane:ExecutionLane;epoch:number;phase:'open'|'draining'|'revoked'};
const inFlight = (state:State) => state==='launch_committed'||state==='running'||state==='unknown';
const hash = (v:unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const denied = (reason:string) => ({status:'blocked' as const,reason});
const activeSql = "state IN ('launch_committed','running','unknown')";
const transientAdmissionReasons = new Set(['execution_slot_busy','execution_resource_busy','execution_task_busy',
  'execution_legacy_resource_unconfirmed','execution_provider_capacity_unconfirmed','session_intent_pending','session_busy','session_result_unknown']);
export function executionAdmissionWaits(reason:string):boolean { return transientAdmissionReasons.has(reason); }
/** Owner-facing diagnostic only. Elapsed time never proves a detached provider turn stopped. */
export const uncertainCapacityAlertMs = 60 * 60_000;


function tx<T>(db:DatabaseSync, act:()=>T):T {
  if (db.isTransaction) return act();
  db.exec('BEGIN IMMEDIATE');
  try { const result=act(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function route(db:DatabaseSync, owner:string, domain:ExecutionDomain, task:string) {
  return db.prepare('SELECT lane,epoch,phase FROM execution_routes WHERE owner_id=? AND domain=? AND task_id=?')
    .get(owner,domain,task) as Route|undefined;
}
export function executionAttempt(db:DatabaseSync,owner:string,op:string) {
  return db.prepare('SELECT * FROM execution_attempts WHERE owner_id=? AND operation_id=?').get(owner,op) as Row|undefined;
}
function within(root:string,path:string) {
  const rel=relative(root,path);
  return !rel || (!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));
}
const isGitLayout=(resource:ExecutionResource)=>resource.kind==='git_layout_prepare'||resource.kind==='git_layout_cleanup';
function overlaps(a:ExecutionResource,b:ExecutionResource) {
  // Git serializes its short operations on independent branches/checkouts; preparation need not
  // serialize against other preparation. Destructive cleanup alone requires the repository layout.
  if (isGitLayout(a)||isGitLayout(b)) return isGitLayout(a)&&isGitLayout(b)&&a.key===b.key
    && (a.kind==='git_layout_cleanup'||b.kind==='git_layout_cleanup');
  return a.kind===b.kind && a.kind!=='provider' && (a.kind==='write_path' ? within(a.key,b.key)||within(b.key,a.key) : a.key===b.key);
}
function resourcesFor(raw:ExecutionResource[]) {
  const byKey=new Map<string,ExecutionResource>();
  for(const r of raw) {
    if (!r.key || r.key.length>4096 || r.key.includes('\0') || !['write_path','session','git_ref','external','provider','git_layout_prepare','git_layout_cleanup'].includes(r.kind)) return;
    const pathKey=r.kind==='write_path'||isGitLayout(r);
    if (pathKey && !isAbsolute(r.key)) return;
    const key=pathKey?resolve(r.key):r.key;
    byKey.set(r.kind+':'+key,{kind:r.kind,key});
  }
  return [...byKey].sort(([a],[b])=>a.localeCompare(b)).map(([,r])=>r);
}
function regEvidence(db:DatabaseSync,owner:string,op:string,kind:string,ref:string,now:number) {
  db.prepare('INSERT OR IGNORE INTO execution_evidence VALUES (?,?,?,?,?)').run(owner,op,kind,ref,now);
}

export type ExecutionStart = { ownerId:string;domain:ExecutionDomain;taskId:string;operationId:string;
  inputVersion:string;lane:ExecutionLane;resources:ExecutionResource[];now:number;expectedEpoch?:number;
  costRef?:string;parallelLimit?:number;occupiesSlot?:boolean;authorize?:()=>boolean;
  provider?:{key:string;limit:number}; replacePrepared?:boolean };
/** Only a newly committed result authorizes the adapter call, and only after the caller's outer
 * transaction (including its existing quota reservation) commits. There is no IO in this function. */
export function beginExecution(db:DatabaseSync,input:ExecutionStart) {
  const {ownerId:owner,operationId:op,taskId:task,domain,lane,inputVersion,now}=input;
  if (![owner,op,task,inputVersion].every(x=>typeof x==='string'&&x.length>0&&x.length<=1024)
    || input.resources.length>16 || !Number.isSafeInteger(now) || now<0) return denied('invalid_execution_identity');
  if(input.resources.some(r=>r.kind==='provider') || (input.provider &&
    (!Number.isSafeInteger(input.provider.limit)||input.provider.limit<1||input.provider.limit>32)))
    return denied('invalid_execution_provider_limit');
  const resources=resourcesFor([...input.resources,...(input.provider?[{kind:'provider' as const,key:input.provider.key}]:[])]);
  if (!resources) return denied('invalid_execution_resource');
  const occupiesSlot=input.occupiesSlot!==false;
  const spec=hash([domain,task,lane,inputVersion,resources,occupiesSlot]);
  return tx(db,()=>{
    const old=executionAttempt(db,owner,op);
    const safeRefresh=old?.state==='not_started'&&input.replacePrepared&&old.domain===domain&&old.task_id===task&&old.lane===lane;
    if (old && old.spec_digest!==spec && !safeRefresh) return denied('execution_operation_conflict');
    if (old && old.state!=='not_started') return {status:'replayed' as const,state:old.state,epoch:old.route_epoch};
    if (old?.revoked_at!=null) return denied('execution_revoked');
    const current=route(db,owner,domain,task);
    if (current && (current.phase!=='open' || current.lane!==lane)) return denied('execution_route_fenced');
    const epoch=current?.epoch??1;
    if ((input.expectedEpoch!==undefined && input.expectedEpoch!==epoch)||(old && old.route_epoch!==epoch))
      return denied('execution_epoch_changed');
    if (input.authorize?.()===false) return denied('execution_not_authorized');
    const active = db.prepare('SELECT domain,task_id,state,resources,occupies_slot FROM execution_attempts WHERE owner_id=? AND '+activeSql)
      .all(owner) as Pick<Row,'domain'|'task_id'|'state'|'resources'|'occupies_slot'>[];
    if (active.some(r=>r.domain===domain&&r.task_id===task)) return denied('execution_task_busy');
    if (occupiesSlot&&input.parallelLimit!==undefined && active.filter(r=>r.domain!=='secretary'&&r.occupies_slot===1&&r.state!=='unknown').length>=input.parallelLimit)
      return denied('execution_slot_busy');
    if (active.some(r=>(JSON.parse(r.resources) as ExecutionResource[]).some(a=>resources.some(b=>overlaps(a,b)))))
      return denied('execution_resource_busy');
    // The migration does not declare pre-existing detached workers safe. Existing native records
    // without a new protocol row still fence their actual workspace until their own receipt settles.
    const native=db.prepare(`SELECT s.cwd,s.id,s.backend,s.scope_kind FROM workspace_session_uses u JOIN workspace_sessions s
      ON s.owner_id=u.owner_id AND s.id=u.session_ref LEFT JOIN execution_attempts a
      ON a.owner_id=u.owner_id AND a.operation_id=u.operation_id
      WHERE u.owner_id=? AND a.operation_id IS NULL AND u.state IN ('launching','unknown')`).all(owner);
    if(native.some(row=>resources.some(b=>overlaps({kind:'write_path',key:String(row.cwd)},b)
      || overlaps({kind:'session',key:String(row.id)},b)))) return denied('execution_legacy_resource_unconfirmed');
    const provider=input.provider;
    if (provider && (active.filter(r=>(JSON.parse(r.resources) as ExecutionResource[])
      .some(a=>a.kind==='provider'&&a.key===provider.key)).length
      + native.filter(r=>r.scope_kind!=='owner'&&r.backend===provider.key).length)>=provider.limit)
      return denied('execution_provider_capacity_unconfirmed');
    if (!current) db.prepare("INSERT INTO execution_routes VALUES (?,?,?, ?,1,'open',?)").run(owner,domain,task,lane,now);
    if (old) db.prepare("UPDATE execution_attempts SET state='launch_committed',claimed_at=?,updated_at=?,cost_ref=?,input_version=?,spec_digest=?,resources=?,occupies_slot=?,evidence_ref=NULL WHERE owner_id=? AND operation_id=?")
      .run(now,now,input.costRef??null,inputVersion,spec,JSON.stringify(resources),Number(occupiesSlot),owner,op);
    else db.prepare("INSERT INTO execution_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?, 'launch_committed',?,?,NULL,NULL)")
      .run(owner,op,domain,task,lane,epoch,inputVersion,spec,JSON.stringify(resources),input.costRef??null,Number(occupiesSlot),now,now);
    return {status:'committed' as const,epoch};
  });
}

export type ExecutionObservation = {kind:'running'|'unknown'|'not_started'|'stopped'|'completed';evidenceRef:string;now:number};
/** Exact terminal evidence may release resources of a revoked operation; it cannot advance its task. */
export function recordExecution(db:DatabaseSync,owner:string,op:string,event:ExecutionObservation) {
  if (!event.evidenceRef || event.evidenceRef.length>4096 || !Number.isSafeInteger(event.now)) return denied('execution_evidence_required');
  return tx(db,()=>{
    const a=executionAttempt(db,owner,op);
    if (!a) return denied('execution_not_registered');
    const current=route(db,owner,a.domain,a.task_id);
    const fenced=a.revoked_at!==null||!current||current.epoch!==a.route_epoch||current.lane!==a.lane||current.phase!=='open';
    const state=fenced&&(event.kind==='completed'||event.kind==='not_started')?'stopped':event.kind;
    if (a.state===state&&a.evidence_ref===event.evidenceRef)
      return {status:'replayed' as const,state,mayAdopt:state==='completed'&&!fenced};
    if (!inFlight(a.state)) {
      return denied('execution_already_settled');
    }
    if ((event.kind==='running'&&a.state==='unknown')||(event.kind==='not_started'&&a.state==='running'))
      return denied('execution_observation_conflict');
    regEvidence(db,owner,op,event.kind,event.evidenceRef,event.now);
    db.prepare('UPDATE execution_attempts SET state=?,updated_at=?,evidence_ref=? WHERE owner_id=? AND operation_id=?')
      .run(state,event.now,event.evidenceRef,owner,op);
    return {status:'recorded' as const,state,mayAdopt:state==='completed'&&!fenced};
  });
}
/** Identity/admission and native activity are distinct. Persist a matching adapter's
 * actual activity without turning an unknown/revoked attempt back into running. */
export function confirmExecutionActivity(db:DatabaseSync,owner:string,op:string,sessionRef:string,now:number) {
  return tx(db,()=>{
    const attempt=executionAttempt(db,owner,op);
    if (!attempt || attempt.revoked_at!==null || !['launch_committed','running'].includes(attempt.state)) return false;
    const current=route(db,owner,attempt.domain,attempt.task_id);
    if (!current || current.epoch!==attempt.route_epoch || current.lane!==attempt.lane || current.phase!=='open') return false;
    const ref='native-activity:'+sessionRef;
    const result=recordExecution(db,owner,op,{kind:'running',evidenceRef:ref,now});
    return result.status!=='blocked';
  });
}
/** This marker remains separate from generic execution evidence and survives terminal settlement. */
export const confirmedNativeActivitySql=(owner:string,operation:string)=>`(SELECT min(ev.recorded_at) FROM execution_evidence ev
  WHERE ev.owner_id=${owner} AND ev.operation_id=${operation} AND ev.kind='running' AND ev.ref GLOB 'native-activity:*')`;

export function revokeExecution(db:DatabaseSync,owner:string,op:string,now:number) {
  return tx(db,()=>Number(db.prepare('UPDATE execution_attempts SET revoked_at=?,updated_at=? WHERE owner_id=? AND operation_id=? AND revoked_at IS NULL AND '+activeSql)
    .run(now,now,owner,op).changes)>0);
}
/** Fencing must be in the same transaction as the domain withdrawal. No rollback path releases unknown I/O. */
export function drainExecutionRoute(db:DatabaseSync,owner:string,domain:ExecutionDomain,task:string,epoch:number,now:number) {
  return tx(db,()=>{
    const changed=db.prepare("UPDATE execution_routes SET phase='draining',changed_at=? WHERE owner_id=? AND domain=? AND task_id=? AND epoch=? AND phase='open'")
      .run(now,owner,domain,task,epoch).changes;
    if(changed) db.prepare('UPDATE execution_attempts SET revoked_at=coalesce(revoked_at,?),updated_at=? WHERE owner_id=? AND domain=? AND task_id=? AND '+activeSql)
      .run(now,now,owner,domain,task);
    return Boolean(changed);
  });
}
export function switchExecutionLane(db:DatabaseSync,owner:string,domain:ExecutionDomain,task:string,epoch:number,lane:ExecutionLane,now:number) {
  return tx(db,()=>{
    if (db.prepare('SELECT 1 FROM execution_attempts WHERE owner_id=? AND domain=? AND task_id=? AND '+activeSql).get(owner,domain,task))
      return denied('execution_route_not_quiescent');
    const changed=db.prepare("UPDATE execution_routes SET lane=?,epoch=epoch+1,phase='open',changed_at=? WHERE owner_id=? AND domain=? AND task_id=? AND epoch=? AND phase='draining'")
      .run(lane,now,owner,domain,task,epoch).changes;
    return changed ? {status:'switched' as const,epoch:epoch+1} : denied('execution_epoch_changed');
  });
}
export function recoverExecutions(db:DatabaseSync,owner:string,now:number) {
  return tx(db,()=>{
    const rows=db.prepare("SELECT operation_id FROM execution_attempts WHERE owner_id=? AND state IN ('launch_committed','running')").all(owner);
    for (const {operation_id} of rows) recordExecution(db,owner,String(operation_id),{
      kind:'unknown',evidenceRef:'daemon_restart_before_terminal_receipt',now});
    return rows.length;
  });
}
export function executionCapacity(db:DatabaseSync,owner:string,now=Date.now()) {
  return db.prepare(`SELECT
    count(CASE WHEN occupies_slot=1 AND state IN ('launch_committed','running') THEN 1 END) AS running,
    count(CASE WHEN occupies_slot=1 AND state='unknown' THEN 1 END) AS uncertain,
    count(CASE WHEN occupies_slot=1 AND state='unknown' AND updated_at<=? THEN 1 END) AS needsReconciliation,
    count(CASE WHEN (
      cost_ref LIKE 'dispatch:%' AND EXISTS(SELECT 1 FROM reservations r
        WHERE r.dispatch_id=substr(cost_ref,10) AND r.state IN ('held','pending_reconciliation'))
    ) OR (cost_ref IS NOT NULL AND cost_ref NOT LIKE 'dispatch:%' AND
      (${activeSql} OR EXISTS(SELECT 1 FROM department_calls c
        WHERE c.id=cost_ref AND c.owner_id=execution_attempts.owner_id AND c.state IN ('held','unknown'))))
    THEN 1 END) AS unsettledCostRefs
    FROM execution_attempts WHERE owner_id=? AND domain<>'secretary'`).get(now-uncertainCapacityAlertMs,owner);
}
