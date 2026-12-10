import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DshTurnCheckpoint } from './dsh-desktop.js';

export const dshReceiptChecksMigration=`
  CREATE TABLE dsh_receipt_checks (
    owner_id TEXT NOT NULL,operation_id TEXT NOT NULL,session_ref TEXT NOT NULL,native_session_id TEXT NOT NULL,
    after_seq INTEGER NOT NULL,prompt_digest TEXT NOT NULL,automatic_checks INTEGER NOT NULL DEFAULT 0,
    next_check_at INTEGER,checked_at INTEGER,last_evidence TEXT,
    claim TEXT,claim_until INTEGER,
    PRIMARY KEY(owner_id,operation_id),
    FOREIGN KEY(owner_id,operation_id) REFERENCES workspace_session_uses(owner_id,operation_id)
  ) STRICT;
`;

// N local journal reads over a few minutes; exhaustion stops polling, never writes a terminal receipt.
export const dshReceiptBackoffMs=[5_000,15_000,60_000,180_000,600_000] as const;
const claimMs=30_000;
export type DshReceiptTarget={operationId:string;sessionRef:string;nativeSessionId:string;checkpoint:DshTurnCheckpoint};
export type DshCheckEvidence='unavailable'|'running'|'terminal_without_output'|'terminal_output'|'image_unscreenable'|'rate_limited';
type CheckRow={automatic_checks:number;next_check_at:number|null;checked_at:number|null;last_evidence:DshCheckEvidence|null;
  claim:string|null;claim_until:number|null};

function fields(owner:string,target:DshReceiptTarget) {
  return [owner,target.operationId,target.sessionRef,target.nativeSessionId,target.checkpoint.afterSeq,target.checkpoint.promptDigest] as const;
}
const scope='owner_id=? AND operation_id=? AND session_ref=? AND native_session_id=? AND after_seq=? AND prompt_digest=?';
export function dshReceiptCheckStatus(db:DatabaseSync,owner:string,target:DshReceiptTarget) {
  const row=db.prepare('SELECT * FROM dsh_receipt_checks WHERE '+scope).get(...fields(owner,target)) as CheckRow|undefined;
  if (!row) return;
  return {automaticChecks:row.automatic_checks,nextCheckAt:row.next_check_at,lastCheckedAt:row.checked_at,lastEvidence:row.last_evidence};
}

export function claimDshReceiptCheck(db:DatabaseSync,owner:string,target:DshReceiptTarget,now:number,manual:boolean) {
  // Keep the full correlation tuple, not just a session or the parent ticket. A different checkpoint
  // must never inherit this plan. A failed compare-and-set must not cause another read/adoption.
  const key=fields(owner,target);
  // The row is keyed by operation. If the use now points at another session or checkpoint, that
  // older plan describes a different turn: rebind it to the current one and start counting again.
  db.prepare(`UPDATE dsh_receipt_checks SET session_ref=?,native_session_id=?,after_seq=?,prompt_digest=?,
    automatic_checks=0,next_check_at=?,checked_at=NULL,last_evidence=NULL,claim=NULL,claim_until=NULL
    WHERE owner_id=? AND operation_id=? AND NOT (session_ref=? AND native_session_id=? AND after_seq=? AND prompt_digest=?)
      AND (claim_until IS NULL OR claim_until<=?)`)
    .run(target.sessionRef,target.nativeSessionId,target.checkpoint.afterSeq,target.checkpoint.promptDigest,now,
      owner,target.operationId,target.sessionRef,target.nativeSessionId,target.checkpoint.afterSeq,target.checkpoint.promptDigest,now);
  db.prepare(`INSERT OR IGNORE INTO dsh_receipt_checks(owner_id,operation_id,session_ref,native_session_id,after_seq,prompt_digest,next_check_at)
    VALUES (?,?,?,?,?,?,?)`).run(...key,now);
  const row=db.prepare('SELECT * FROM dsh_receipt_checks WHERE '+scope).get(...key) as CheckRow|undefined;
  if (!row || (!manual && (row.next_check_at===null || row.next_check_at>now))) return undefined;
  const claim=randomUUID();
  const delay=dshReceiptBackoffMs[row.automatic_checks];
  const next=manual?row.next_check_at:delay===undefined?null:now+delay;
  if (!db.prepare(`UPDATE dsh_receipt_checks SET claim=?,claim_until=?,next_check_at=?,automatic_checks=automatic_checks+?
    WHERE ${scope} AND automatic_checks=? AND next_check_at IS ? AND (claim_until IS NULL OR claim_until<=?)`)
    .run(claim,now+claimMs,next,Number(!manual),...key,row.automatic_checks,row.next_check_at,now).changes) return undefined;
  return claim;
}

export function finishDshReceiptCheck(db:DatabaseSync,owner:string,target:DshReceiptTarget,claim:string,now:number,
  evidence:DshCheckEvidence|null) {
  return !!db.prepare(`UPDATE dsh_receipt_checks SET checked_at=?,last_evidence=?,claim=NULL,claim_until=NULL
    WHERE ${scope} AND claim=?`).run(now,evidence,...fields(owner,target),claim).changes;
}
