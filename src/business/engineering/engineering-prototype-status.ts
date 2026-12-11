import type { DatabaseSync } from 'node:sqlite';
import { confirmedNativeActivitySql } from '../../core/execution-protocol.js';
import type { PrototypeStatus } from '../../core/prototype-status.js';

/** Project the real child ticket, not the parent's launch intent, into the Lab. */
export function engineeringPrototypeStatus(db:DatabaseSync,owner:string,reportId:string):PrototypeStatus {
  const job=db.prepare(`SELECT j.state,j.exit_confirmed,j.attempt,j.attempt_count,j.detail,j.wait_reason,
      j.artifact_digest,j.worker_pid,a.state AS attempt_state,a.finished_at,
      e.state AS execution_state,${confirmedNativeActivitySql('e.owner_id','e.operation_id')} AS native_started_at
    FROM engineering_delivery j LEFT JOIN engineering_delivery_attempts a ON a.owner_id=j.owner_id
      AND a.report_id=j.report_id AND a.attempt=j.attempt_count
    LEFT JOIN execution_attempts e ON e.owner_id=j.owner_id AND e.operation_id='engineering:'||j.report_id||':'||j.attempt_count
    WHERE j.owner_id=? AND j.report_id=? AND json_extract(j.goal,'$.parentExplorationId') IS NOT NULL`).get(owner,reportId);
  if (!job) return {state:'unknown',reason:'prototype_receipt_missing'};
  const state=String(job.state),stopped=Boolean(job.exit_confirmed);
  const completed=state==='done' && stopped && job.attempt_state==='done' && job.finished_at!=null
    && typeof job.artifact_digest==='string' && /^[a-f0-9]{64}$/.test(job.artifact_digest);
  const activity=job.native_started_at!=null || Number(job.worker_pid)>0; // confirmed CLI spawn, also on older versions
  // DSH confirmed the original turn is still working: that is progress, not an unknown outcome.
  const stillRunning=state==='awaiting_worker' && job.wait_reason==='dsh_still_running' && job.execution_state!=='unknown';
  const projected:PrototypeStatus['state']=completed?'completed':state==='cancelled'&&stopped?'cancelled'
    : stillRunning ? 'running'
    : ['unknown_start','interrupted','draining','awaiting_worker','in_review'].includes(state) || job.execution_state==='unknown'
      || ((state==='done'||state==='cancelled')&&!stopped) ? 'unknown'
    : state==='running' ? activity?'running':'queued'
    : ['queued','awaiting_resource','backlog','offered'].includes(state) ? 'queued' : 'failed';
  return {state:projected,usedUnits:Number(job.attempt_count),processStopped:stopped,
    reason:job.wait_reason==null ? job.detail==null?undefined:String(job.detail) : String(job.wait_reason),
    evidence:{reportId,attempt:Number(job.attempt),state,artifactDigest:job.artifact_digest??null,detail:job.detail??null}};
}
