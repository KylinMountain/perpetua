import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id, type OwnerCommand, type ProjectScope } from './domain.js';
import { EmployeeTeam, type EmployeeDepartment, type EmployeeRole, type RecipientResolution } from './employee-team.js';

type Proposal = Extract<OwnerCommand, { type: 'ProposeWorkRequest' }>['payload'];
export type WorkRequestRow = ProjectScope & { id: string; goal_id: string; goal_version: number; charter_revision: number;
  responsibility_generation: number; expected: string; max_units: number; deadline: number; task_id: string | null;
  cancelled_at: number | null; dsh_prompt: string | null; response: 'accepted' | 'rejected' | null };

export const workRequestTransferInput = z.strictObject({ transferId:id,projectId:id,requestId:id,
  expectedAssignmentVersion:z.number().int().positive(),recipientType:z.enum(['employee','team']),recipientId:id,
  reason:z.string().trim().min(1).max(2000) });
export type WorkRequestTransfer = z.input<typeof workRequestTransferInput>;
type TransferResult = {status:'transferred'|'duplicate';requestId:string;leadEmployeeId:string;assignmentVersion:number;
  readyToSchedule:boolean;retainedTaskId:string|null} | {status:'denied';reason:string};

// WorkRequest's older functional vocabulary is intentionally mapped to the
// configured positions. Names and loose historical department labels are never
// used to invent an employee's role. Operations accepts its explicitly staffed
// content/channel roles; a team-addressed request uses that team's intake.
const workRecipientRoles:Record<string,{department:EmployeeDepartment;role?:EmployeeRole;roles?:EmployeeRole[]}> = {
  chief_of_staff:{department:'secretary',role:'secretary'},secretary:{department:'secretary',role:'secretary'},
  engineering:{department:'engineering',role:'engineer'},engineer:{department:'engineering',role:'engineer'},
  product:{department:'engineering',role:'engineer'},infrastructure:{department:'engineering',role:'engineer'},
  qa:{department:'engineering',role:'qa'},research:{department:'lab',role:'researcher'},researcher:{department:'lab',role:'researcher'},
  analytics:{department:'operations',role:'channel_operator'},channel_operator:{department:'operations',role:'channel_operator'},
  editor:{department:'operations',role:'editor'},reviewer:{department:'operations',role:'reviewer'},
  operations:{department:'operations',roles:['editor','reviewer','channel_operator']},
};
function resolveWorkRecipient(team:EmployeeTeam,type:'employee'|'team',recipientId:string,toRole:string):RecipientResolution {
  const constraint=workRecipientRoles[toRole];
  if (!constraint) return {status:'denied',reason:'work_request_role_unmapped'};
  const result=team.resolveRecipient({... (type==='employee' ? {employeeId:recipientId} : {teamId:recipientId}),
    ...(constraint.role ? {role:constraint.role} : {})});
  if (result.status==='denied') return result;
  if (result.employee.department!==constraint.department || (constraint.roles && !constraint.roles.some(role=>result.employee.roles.includes(role))))
    return {status:'denied',reason:'employee_role_mismatch'};
  return result;
}

type AssignmentRow = {lead_employee_id:string|null;assignment_version:number;task_id:string|null;response:string|null;
  cancelled_at:number|null;evaluation_id:string|null;deadline:number;to_role:string;goal_current:number;authority_current:number;
  project_state:string;stopped_at:number|null;task_state:string|null};
function assignmentRow(db:DatabaseSync,ownerId:string,projectId:string,requestId:string) {
  return db.prepare(`SELECT w.*,p.state AS project_state,d.stopped_at,t.state AS task_state,
    g.version=w.goal_version AS goal_current,
    r.charter_revision=w.charter_revision AND r.generation=w.responsibility_generation AS authority_current
    FROM work_requests w JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id
    JOIN goals g ON g.owner_id=w.owner_id AND g.project_id=w.project_id AND g.id=w.goal_id
    LEFT JOIN responsibilities r ON r.owner_id=w.owner_id AND r.project_id=w.project_id
    LEFT JOIN project_department d ON d.owner_id=w.owner_id AND d.project_id=w.project_id
    LEFT JOIN tasks t ON t.id=w.task_id
    WHERE w.owner_id=? AND w.project_id=? AND w.id=?`).get(ownerId,projectId,requestId) as AssignmentRow|undefined;
}
function transferBlocker(db:DatabaseSync,ownerId:string,projectId:string,requestId:string,row:AssignmentRow|undefined,now:number) {
  if (!row || !row.lead_employee_id) return 'work_request_named_lead_required';
  if (row.response !== 'accepted') return 'work_request_transfer_requires_acceptance';
  if (row.cancelled_at !== null || row.evaluation_id !== null || row.deadline<=now) return 'work_request_not_transferable';
  if (row.project_state !== 'active' || row.stopped_at !== null || !row.goal_current || !row.authority_current
    || db.prepare("SELECT 1 FROM responsibility_transfers WHERE owner_id=? AND project_id=? AND state='pending'").get(ownerId,projectId))
    return 'work_request_authorization_changed';
  if (row.task_state === 'verifying' || (row.task_id && db.prepare(`SELECT 1 FROM dispatches d LEFT JOIN reservations r ON r.dispatch_id=d.id
    LEFT JOIN local_placements p ON p.dispatch_id=d.id WHERE d.task_id=? AND (d.state IN ('claimed','running','unknown')
      OR r.state='pending_reconciliation' OR p.state='release_pending'
      OR (r.state='held' AND d.state!='queued') OR (d.state='queued' AND d.launch_committed_at IS NOT NULL))`).get(row.task_id)))
    return 'work_request_execution_requires_reconciliation';
  const has = (name:string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // These workflows own additional author snapshots, acceptances and process
  // handles. Updating only the generic request would split responsibility.
  if ((has('idea_explorations') && db.prepare('SELECT 1 FROM idea_explorations WHERE owner_id=? AND project_id=? AND work_request_id=?').get(ownerId,projectId,requestId))
    || db.prepare('SELECT 1 FROM engineering_delivery WHERE owner_id=? AND project_id=? AND parent_request_id=?').get(ownerId,projectId,requestId)
    || (has('operations_draft_assignments') && db.prepare(`SELECT 1 FROM operations_draft_assignments a
      JOIN operations_drafts d ON d.owner_id=a.owner_id AND d.directive_id=a.draft_id
      WHERE a.owner_id=? AND d.project_id=? AND a.parent_request_id=?`).get(ownerId,projectId,requestId)))
    return 'work_request_specialized_handoff_required';
  return undefined;
}

/** Owner-authorized reassignment preserves scope, dependencies, grants and spent
 * budget. A known terminal execution stays attached; it is never replayed just
 * because a new member takes responsibility for explaining its blocked result. */
export function transferWorkRequest(db:DatabaseSync,ownerId:string,raw:unknown,now=Date.now()):TransferResult {
  id.parse(ownerId); const input=workRequestTransferInput.parse(raw);
  const requestDigest=createHash('sha256').update(JSON.stringify(input)).digest('hex');
  db.exec('SAVEPOINT work_request_transfer');
  try {
    const result=(():TransferResult => {
      const prior=db.prepare('SELECT request_digest,result FROM work_request_assignment_transfers WHERE owner_id=? AND transfer_id=?').get(ownerId,input.transferId);
      if (prior) return prior.request_digest===requestDigest ? {...JSON.parse(String(prior.result)),status:'duplicate'}
        : {status:'denied',reason:'work_request_transfer_identity_conflict'};
      const row=assignmentRow(db,ownerId,input.projectId,input.requestId);
      if (row && row.assignment_version!==input.expectedAssignmentVersion) return {status:'denied',reason:'work_request_assignment_version_conflict'};
      const blocker=transferBlocker(db,ownerId,input.projectId,input.requestId,row,now);
      if (blocker || !row?.lead_employee_id) return {status:'denied',reason:blocker ?? 'work_request_named_lead_required'};
      const team=new EmployeeTeam(db,ownerId,()=>now);
      const recipient=resolveWorkRecipient(team,input.recipientType,input.recipientId,row.to_role);
      if (recipient.status==='denied') return recipient;
      if (recipient.employeeId===row.lead_employee_id) return {status:'denied',reason:'work_request_recipient_unchanged'};
      let retainedTaskId=row.task_id;
      if (row.task_id && row.task_state==='queued' && !db.prepare(`SELECT 1 FROM dispatches d LEFT JOIN reservations r ON r.dispatch_id=d.id
        WHERE d.task_id=? AND (d.launch_committed_at IS NOT NULL OR coalesce(r.used,0)>0)`).get(row.task_id)) {
        db.prepare("UPDATE dispatches SET state='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE task_id=? AND state='queued'").run(row.task_id);
        db.prepare("UPDATE reservations SET state='released',used=0 WHERE dispatch_id IN (SELECT id FROM dispatches WHERE task_id=?) AND state='held'").run(row.task_id);
        db.prepare("UPDATE local_placements SET state='released',updated_at=? WHERE dispatch_id IN (SELECT id FROM dispatches WHERE task_id=?) AND state='held'").run(now,row.task_id);
        db.prepare("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=? AND state='queued'").run(now,row.task_id);
        retainedTaskId=null;
      }
      const version=row.assignment_version+1;
      db.prepare(`UPDATE work_requests SET recipient_type=?,recipient_id=?,lead_employee_id=?,assignment_version=?,task_id=?
        WHERE owner_id=? AND project_id=? AND id=? AND assignment_version=?`).run(input.recipientType,input.recipientId,recipient.employeeId,
          version,retainedTaskId,ownerId,input.projectId,input.requestId,row.assignment_version);
      const result:TransferResult={status:'transferred',requestId:input.requestId,leadEmployeeId:recipient.employeeId,
        assignmentVersion:version,readyToSchedule:retainedTaskId===null,retainedTaskId};
      db.prepare(`INSERT INTO work_request_assignment_transfers(owner_id,transfer_id,project_id,request_id,request_digest,from_version,to_version,
        from_employee_id,to_employee_id,recipient_type,recipient_id,old_task_id,reason,from_snapshot,to_snapshot,result,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ownerId,input.transferId,input.projectId,input.requestId,requestDigest,row.assignment_version,
          version,row.lead_employee_id,recipient.employeeId,input.recipientType,input.recipientId,row.task_id,input.reason,
          JSON.stringify(team.snapshot(row.lead_employee_id,undefined)),JSON.stringify(team.snapshot(recipient.employeeId,undefined)),JSON.stringify(result),now);
      db.prepare(`INSERT INTO outbox(event_id,owner_id,project_id,type,occurred_at,correlation_id,payload) VALUES (?,?,?,'work_request.transferred',?,?,?)`)
        .run(randomUUID(),ownerId,input.projectId,now,input.transferId,JSON.stringify({requestId:input.requestId,fromEmployeeId:row.lead_employee_id,
          leadEmployeeId:recipient.employeeId,assignmentVersion:version,oldTaskId:row.task_id,retainedTaskId,reason:input.reason}));
      const wake=db.prepare('SELECT reasons FROM wakeups WHERE owner_id=? AND project_id=? AND pending=1').get(ownerId,input.projectId);
      const reasons=[...new Set([...(wake ? JSON.parse(String(wake.reasons)) as string[] : []),'work_request_transferred'])];
      db.prepare(`INSERT INTO wakeups(owner_id,project_id,generation,due_at,reasons) VALUES (?,?,1,?,?)
        ON CONFLICT(owner_id,project_id) DO UPDATE SET generation=wakeups.generation+1,due_at=CASE WHEN wakeups.pending=1
          THEN min(wakeups.due_at,excluded.due_at) ELSE excluded.due_at END,reasons=excluded.reasons,pending=1`)
        .run(ownerId,input.projectId,now,JSON.stringify(reasons));
      return result;
    })();
    db.exec('RELEASE work_request_transfer'); return result;
  } catch(error) { db.exec('ROLLBACK TO work_request_transfer'); db.exec('RELEASE work_request_transfer'); throw error; }
}

export function proposeWorkRequest(db: DatabaseSync, scope: ProjectScope, data: Proposal, authority: {
  goalVersion: number; charterRevision: number; generation: number; dshPrompt?: string;
}, now: number): string | undefined {
  if (data.fromRole === data.toRole || data.deadline <= now) return 'invalid_work_request';
  if (new Set(data.dependencies).size !== data.dependencies.length) return 'work_request_duplicate_dependency';
  const prior = db.prepare('SELECT depth FROM work_requests WHERE owner_id=? AND project_id=? AND id=?');
  let depth = 1;
  for (const dependency of data.dependencies) {
    const row = prior.get(scope.ownerId, scope.projectId, dependency);
    if (!row) return 'work_request_dependency_unavailable';
    depth = Math.max(depth, Number(row.depth) + 1);
  }
  if (depth > 3) return 'work_request_depth_exceeded';
  const recipient = data as Proposal & { recipientType?: 'employee' | 'team'; recipientId?: string;
    commitmentId?: string; correlationId?: string; parentRequestId?: string };
  if (Boolean(recipient.recipientType) !== Boolean(recipient.recipientId)) return 'work_request_recipient_incomplete';
  const team = new EmployeeTeam(db, scope.ownerId);
  const assigned = recipient.recipientType ? resolveWorkRecipient(team,recipient.recipientType,recipient.recipientId!,data.toRole) : undefined;
  if (assigned?.status === 'denied') return assigned.reason;
  if (recipient.commitmentId && !db.prepare(`SELECT 1 FROM commitments WHERE owner_id=? AND project_id=? AND id=? AND goal_id=?`)
    .get(scope.ownerId,scope.projectId,recipient.commitmentId,data.goalId)) return 'work_request_commitment_unavailable';
  if (recipient.parentRequestId && !prior.get(scope.ownerId,scope.projectId,recipient.parentRequestId)) return 'work_request_parent_unavailable';
  const inserted = db.prepare(`INSERT INTO work_requests(owner_id,project_id,id,goal_id,goal_version,charter_revision,responsibility_generation,
    from_role,to_role,deliverable,expected,evidence_digest,acceptance_digest,deadline,max_units,depth,created_at,dsh_prompt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(scope.ownerId, scope.projectId, data.requestId, data.goalId,
    authority.goalVersion, authority.charterRevision, authority.generation, data.fromRole, data.toRole, data.deliverable, data.expected,
    data.evidenceDigest, data.acceptanceDigest, data.deadline, data.maxUnits, depth, now, authority.dshPrompt ?? null);
  if (!inserted.changes) return 'work_request_identity_in_use';
  if (assigned?.status === 'resolved') db.prepare(`UPDATE work_requests SET recipient_type=?,recipient_id=?,lead_employee_id=?,
    commitment_id=?,correlation_id=?,parent_request_id=? WHERE owner_id=? AND project_id=? AND id=?`)
    .run(recipient.recipientType!,recipient.recipientId!,assigned.employeeId,recipient.commitmentId ?? null,
      recipient.correlationId ?? null,recipient.parentRequestId ?? null,scope.ownerId,scope.projectId,data.requestId);
  const link = db.prepare('INSERT INTO work_request_dependencies VALUES (?,?,?,?)');
  for (const dependency of data.dependencies) link.run(scope.ownerId, scope.projectId, data.requestId, dependency);
}

export function respondToWorkRequest(db: DatabaseSync, ownerId: string, requestId: string, token: string,
  response: 'accepted' | 'rejected', now: number): ProjectScope | undefined {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  const row = db.prepare(`SELECT w.project_id,w.acceptance_digest FROM work_requests w
    JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id
    JOIN goals g ON g.owner_id=w.owner_id AND g.project_id=w.project_id AND g.id=w.goal_id AND g.version=w.goal_version
    JOIN responsibilities r ON r.owner_id=w.owner_id AND r.project_id=w.project_id AND r.charter_revision=w.charter_revision
      AND r.generation=w.responsibility_generation
    WHERE w.owner_id=? AND w.id=? AND w.response IS NULL AND w.cancelled_at IS NULL AND w.deadline>? AND p.state='active'
      AND (w.lead_employee_id IS NULL OR EXISTS (SELECT 1 FROM employees e WHERE e.owner_id=w.owner_id AND e.id=w.lead_employee_id AND e.status='active'))
      AND NOT EXISTS (SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=w.owner_id AND tr.project_id=w.project_id AND tr.state='pending')`)
    .get(ownerId, requestId, now);
  if (!row || !timingSafeEqual(Buffer.from(String(row.acceptance_digest), 'hex'), createHash('sha256').update(token).digest())) return;
  db.prepare('UPDATE work_requests SET response=?,responded_at=? WHERE owner_id=? AND id=?').run(response, now, ownerId, requestId);
  return { ownerId, projectId: String(row.project_id) };
}

export function eligibleWorkRequests(db: DatabaseSync, now: number): WorkRequestRow[] {
  return db.prepare(`SELECT w.*,w.owner_id AS ownerId,w.project_id AS projectId FROM work_requests w
    JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id AND p.state='active'
    WHERE w.response='accepted' AND w.cancelled_at IS NULL AND w.task_id IS NULL AND w.deadline>?
    AND (w.lead_employee_id IS NULL OR EXISTS (SELECT 1 FROM employees e WHERE e.owner_id=w.owner_id AND e.id=w.lead_employee_id AND e.status='active'))
    AND NOT EXISTS (SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=w.owner_id AND tr.project_id=w.project_id AND tr.state='pending')
    AND NOT EXISTS (SELECT 1 FROM work_request_dependencies d JOIN work_requests prior ON prior.owner_id=d.owner_id
      AND prior.project_id=d.project_id AND prior.id=d.dependency_id
      WHERE d.owner_id=w.owner_id AND d.project_id=w.project_id AND d.request_id=w.id AND prior.evaluation_id IS NULL)
    ORDER BY p.priority DESC,w.deadline,w.sequence`).all(now) as unknown as WorkRequestRow[];
}

export function taskWorkRequest(db: DatabaseSync, scope: ProjectScope, taskId: string): WorkRequestRow | undefined {
  const row = db.prepare('SELECT * FROM work_requests WHERE owner_id=? AND project_id=? AND task_id=?')
    .get(scope.ownerId, scope.projectId, taskId) as WorkRequestRow | undefined;
  return row ? { ...row, ownerId: scope.ownerId, projectId: scope.projectId } : undefined;
}

export function dshRequestMandate(db: DatabaseSync, request: WorkRequestRow, now: number) {
  return db.prepare(`SELECT version,? AS max_units FROM dsh_work_request_mandates WHERE owner_id=? AND project_id=?
    AND request_id=? AND revoked_at IS NULL AND expires_at>?`)
    .get(request.max_units, request.ownerId, request.projectId, request.id, now);
}

export function projectWorkRequests(db: DatabaseSync, scope: ProjectScope, now: number) {
  const dependencies = db.prepare(`SELECT d.dependency_id AS id,prior.evaluation_id IS NOT NULL AS completed FROM work_request_dependencies d
    JOIN work_requests prior ON prior.owner_id=d.owner_id AND prior.project_id=d.project_id AND prior.id=d.dependency_id
    WHERE d.owner_id=? AND d.project_id=? AND d.request_id=? ORDER BY d.dependency_id`);
  const rows = db.prepare(`SELECT w.id,w.goal_id AS goalId,w.from_role AS fromRole,w.to_role AS toRole,w.deliverable,w.expected,
      w.recipient_type AS recipientType,w.recipient_id AS recipientId,w.lead_employee_id AS leadEmployeeId,
      e.status AS leadStatus,
      w.commitment_id AS commitmentId,w.correlation_id AS correlationId,w.parent_request_id AS parentRequestId,w.assignment_version AS assignmentVersion,
      w.deadline,w.max_units AS maxUnits,w.depth,w.response,w.responded_at AS respondedAt,w.cancelled_at AS cancelledAt,
      w.cancel_reason AS cancelReason,w.evaluation_id AS evaluationId,w.task_id AS taskId,t.state AS taskState,
      CASE WHEN w.dsh_prompt IS NULL THEN 'fixture' ELSE 'dsh' END AS adapter,
      m.expires_at AS mandateExpiresAt,m.revoked_at AS mandateRevokedAt,
      w.evidence_digest AS evidenceDigest,(g.version<>w.goal_version OR r.generation<>w.responsibility_generation
        OR r.charter_revision<>w.charter_revision) AS stale
    FROM work_requests w JOIN goals g ON g.owner_id=w.owner_id AND g.project_id=w.project_id AND g.id=w.goal_id
    JOIN responsibilities r ON r.owner_id=w.owner_id AND r.project_id=w.project_id
    LEFT JOIN tasks t ON t.id=w.task_id
    LEFT JOIN employees e ON e.owner_id=w.owner_id AND e.id=w.lead_employee_id
    LEFT JOIN dsh_work_request_mandates m ON m.owner_id=w.owner_id AND m.project_id=w.project_id AND m.request_id=w.id
    WHERE w.owner_id=? AND w.project_id=? ORDER BY w.sequence`)
    .all(scope.ownerId, scope.projectId);
  // One history query for the project; the detailed transfer check runs only for requests that pass the cheap
  // per-row rules, so a long list does not cost several extra statements per request.
  const histories = new Map<string, unknown[]>();
  for (const { requestId, fromSnapshot, toSnapshot, ...history } of db.prepare(`SELECT request_id AS requestId,transfer_id AS transferId,
      from_version AS fromVersion,to_version AS toVersion,from_employee_id AS fromEmployeeId,to_employee_id AS toEmployeeId,
      old_task_id AS oldTaskId,reason,created_at AS createdAt,from_snapshot AS fromSnapshot,to_snapshot AS toSnapshot
      FROM work_request_assignment_transfers WHERE owner_id=? AND project_id=? ORDER BY request_id,to_version`).all(scope.ownerId, scope.projectId)) {
    const list = histories.get(String(requestId)) ?? [];
    list.push({ ...history, fromSnapshot: JSON.parse(String(fromSnapshot)), toSnapshot: JSON.parse(String(toSnapshot)) });
    histories.set(String(requestId), list);
  }
  return rows.map(({ stale, ...row }) => {
    const requires = dependencies.all(scope.ownerId, scope.projectId, row.id).map(item => ({ id: item.id, completed: item.completed === 1 }));
    let state = 'accepted';
    if (row.evaluationId !== null) state = 'completed';
    else if (row.cancelledAt !== null) state = 'cancelled';
    else if (row.response === 'rejected') state = 'rejected';
    else if (Number(row.deadline) <= now) state = 'expired';
    else if (stale || ['failed','unknown','cancelled'].includes(String(row.taskState)) || (row.leadEmployeeId && row.leadStatus!=='active')) state = 'blocked';
    else if (row.response === null) state = 'proposed';
    else if (requires.some(item => !item.completed)) state = 'blocked';
    // Same order and reasons as transferBlocker's first checks.
    const blocker = !row.leadEmployeeId ? 'work_request_named_lead_required'
      : row.response !== 'accepted' ? 'work_request_transfer_requires_acceptance'
      : row.cancelledAt !== null || row.evaluationId !== null || Number(row.deadline) <= now ? 'work_request_not_transferable'
      : transferBlocker(db,scope.ownerId,scope.projectId,String(row.id),assignmentRow(db,scope.ownerId,scope.projectId,String(row.id)),now);
    const assignmentHistory = histories.get(String(row.id)) ?? [];
    return { ...row, state, dependencies: requires,transferable:!blocker,transferBlockedReason:blocker ?? null,assignmentHistory };
  });
}
