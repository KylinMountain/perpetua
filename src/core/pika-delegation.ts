import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { MessageSource } from './pika-message-store.js';

export const pikaDelegationMigration = `
  CREATE TABLE pika_delegation_bundles (
    owner_id TEXT NOT NULL, turn_id TEXT NOT NULL, scope_key TEXT NOT NULL,
    digest TEXT NOT NULL, pending_questions TEXT NOT NULL CHECK(json_valid(pending_questions)),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,turn_id)
  ) STRICT;
  CREATE TABLE pika_delegation_commands (
    owner_id TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL CHECK(position>=0),
    operation_id TEXT NOT NULL, label TEXT NOT NULL,
    depends_on INTEGER CHECK(depends_on>=0 AND depends_on<position),
    next_check_at INTEGER, checks INTEGER NOT NULL DEFAULT 0 CHECK(checks>=0),
    PRIMARY KEY(owner_id,turn_id,position), UNIQUE(owner_id,operation_id),
    FOREIGN KEY(owner_id,turn_id) REFERENCES pika_delegation_bundles(owner_id,turn_id),
    FOREIGN KEY(owner_id,operation_id) REFERENCES secretary_tool_receipts(owner_id,operation_id),
    FOREIGN KEY(owner_id,turn_id,depends_on) REFERENCES pika_delegation_commands(owner_id,turn_id,position)
  ) STRICT;
  CREATE INDEX pika_delegation_due ON pika_delegation_commands(owner_id,next_check_at);
`;

export const delegationSpec = z.strictObject({
  commands: z.array(z.strictObject({
    args: z.array(z.string().max(8_000)).min(1).max(64),
    sourceMessageId: z.string().min(1).max(220).optional(),
    label: z.string().trim().min(1).max(180),
    after: z.number().int().positive().optional(),
  })).min(1).max(8),
  pendingQuestions: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
});
export type DelegationSpec = z.infer<typeof delegationSpec>;
export type Delegation = {turnId:string; scopeKey:string; digest:string; questions:string[]};
export type DelegationCommand = {operationId:string; messageId:string; label:string; digest:string;
  dependsOn:number|null; payload:unknown};
export type DelegationResult = {
  factId:string; sourceMessageId:string; createdAt:number; text:string; thread:string;
};
export type DelegationCommandRow = {
  position:number; operation_id:string; message_id:string; label:string; state:'started'|'completed';
  response:string|null; dependency_ok:number|null; depends_on:number|null; scope_key:string; turn_id:string;
  next_check_at:number|null; checks:number; completed_at:number|null;
  dependency_state:'started'|'completed'|null; dependency_check_at:number|null;
};
export function delegationDigest(data:unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
export function delegationOperationId(ownerId:string,turnId:string,position:number) {
  return 'pika-delegation-'+delegationDigest([ownerId,turnId,position]);
}

export class PikaDelegationStore {
  constructor(private readonly db:DatabaseSync,private readonly ownerId:string) {}

  get(turnId:string) {
    const bundle=this.db.prepare('SELECT scope_key,digest,pending_questions FROM pika_delegation_bundles WHERE owner_id=? AND turn_id=?')
      .get(this.ownerId,turnId);
    return bundle ? {scopeKey:String(bundle.scope_key),digest:String(bundle.digest),questions:JSON.parse(String(bundle.pending_questions)) as string[]} : undefined;
  }

  // Must run in the caller's department transaction. The list and every operation identity
  // become visible together, before any downstream work is allowed.
  insert(bundle:Delegation,commands:readonly DelegationCommand[],now:number) {
    if (!this.db.isTransaction) throw new Error('Delegations must be registered atomically');
    this.db.prepare('INSERT INTO pika_delegation_bundles VALUES (?,?,?,?,?,?)')
      .run(this.ownerId,bundle.turnId,bundle.scopeKey,bundle.digest,JSON.stringify(bundle.questions),now);
    const receipt=this.db.prepare(`INSERT INTO secretary_tool_receipts
      (owner_id,operation_id,message_id,request_digest,state,response,created_at) VALUES (?,?,?,?,'started',?,?)`);
    const command=this.db.prepare(`INSERT INTO pika_delegation_commands
      (owner_id,turn_id,position,operation_id,label,depends_on,next_check_at) VALUES (?,?,?,?,?,?,?)`);
    commands.forEach((item,i)=>{
      receipt.run(this.ownerId,item.operationId,item.messageId,item.digest,JSON.stringify(item.payload),now);
      command.run(this.ownerId,bundle.turnId,i,item.operationId,item.label,item.dependsOn,now);
    });
  }

  private query() {
    return `SELECT c.position,c.operation_id,c.label,r.message_id,r.state,r.response,c.depends_on,c.next_check_at,c.checks,r.completed_at,
      b.scope_key,b.turn_id,prior.state AS dependency_state,parent.next_check_at AS dependency_check_at,
      CASE WHEN prior.state='completed' THEN json_extract(prior.response,'$.ok') END AS dependency_ok
      FROM pika_delegation_commands c
      JOIN pika_delegation_bundles b ON b.owner_id=c.owner_id AND b.turn_id=c.turn_id
      JOIN secretary_tool_receipts r ON r.owner_id=c.owner_id AND r.operation_id=c.operation_id
      LEFT JOIN pika_delegation_commands parent ON parent.owner_id=c.owner_id AND parent.turn_id=c.turn_id AND parent.position=c.depends_on
      LEFT JOIN secretary_tool_receipts prior ON prior.owner_id=parent.owner_id AND prior.operation_id=parent.operation_id
      WHERE c.owner_id=?`;
  }

  list(turnId:string) {
    return this.db.prepare(this.query()+' AND c.turn_id=? ORDER BY c.position').all(this.ownerId,turnId) as DelegationCommandRow[];
  }

  private resultSource() {
    return `SELECT b.turn_id,b.created_at,m.id AS message_id,s.thread
      FROM pika_delegation_bundles b
      JOIN secretary_turn_members r ON r.owner_id=b.owner_id AND r.operation_id=b.turn_id
        AND r.scope_key=b.scope_key AND r.position=r.member_count-1 AND r.origin='owner'
      JOIN secretary_messages m ON m.owner_id=r.owner_id AND m.id=r.message_id AND m.origin='owner'
        AND m.state='answered' AND m.reply IS NOT NULL
      JOIN pika_message_sources s ON s.owner_id=m.owner_id AND s.message_id=m.id
        AND b.scope_key=json_object('channel',s.channel,'account',s.account,'binding',s.binding,'thread',s.thread)
      WHERE b.owner_id=?`;
  }

  /** A separate follow-up for completed adjudication, never an edit or replay of
   * the original acknowledgment. Intake completion is not Worker completion. */
  result(turnId:string):DelegationResult|undefined {
    const source=this.db.prepare(this.resultSource()+' AND b.turn_id=?').get(this.ownerId,turnId);
    if (!source) return;
    const commands=this.list(turnId);
    if (!commands.length || commands.some(c=>c.state!=='completed' || c.completed_at===null)) return;
    const lines=['委托办单结果（不是开工或完成通知）：'];
    const plain=(text:string,max:number)=>text.replace(/\s+/g,' ').trim().slice(0,max);
    for (const command of commands) {
      const receipt=JSON.parse(command.response ?? 'null') as {ok?:unknown;ticketKey?:unknown;output?:unknown}|null;
      if (receipt?.ok===true) {
        if (typeof receipt.ticketKey!=='string' || !/^[A-Z]{2,5}-[0-9]{5,}$/.test(receipt.ticketKey)) return;
        lines.push(`${command.position+1}. ${plain(command.label,180)}：工单已登记（${receipt.ticketKey}）`);
      } else if (receipt?.ok===false) {
        const reason=typeof receipt.output==='string' ? plain(receipt.output,120) : '';
        lines.push(`${command.position+1}. ${plain(command.label,180)}：未派出${reason?'。'+reason:''}`);
      } else return;
    }
    return {factId:'delegation-result:'+turnId,sourceMessageId:String(source.message_id),thread:String(source.thread),
      createdAt:Math.max(...commands.map(c=>c.completed_at!)),text:lines.join('\n')};
  }

  /** Feishu sees only a completed result on the original authenticated binding.
   * The sender owns the outbox claim. Wait for the original ack to be attempted
   * and settled; an unknown ack is not replayed to make room for this new fact. */
  nextResultForChannel(scope:Pick<MessageSource,'channel'|'account'|'binding'>,since:number):DelegationResult|undefined {
    const candidates=this.db.prepare(this.resultSource()+` AND s.channel=? AND s.account=? AND s.binding=? AND s.created_at>=?
      AND EXISTS (SELECT 1 FROM pika_channel_deliveries a WHERE a.owner_id=b.owner_id AND a.channel=s.channel
        AND a.kind='reply' AND a.fact_id=m.id AND a.account=s.account AND a.binding=s.binding AND a.thread=s.thread
        AND a.state IN ('accepted','unknown'))
      AND NOT EXISTS (SELECT 1 FROM pika_channel_deliveries sent WHERE sent.owner_id=b.owner_id AND sent.channel=s.channel
        AND sent.kind='reply' AND sent.fact_id='delegation-result:' || b.turn_id)
      AND NOT EXISTS (SELECT 1 FROM pika_delegation_commands p
        JOIN secretary_tool_receipts command ON command.owner_id=p.owner_id AND command.operation_id=p.operation_id
        WHERE p.owner_id=b.owner_id AND p.turn_id=b.turn_id AND (command.state<>'completed' OR command.completed_at IS NULL
          OR json_type(command.response,'$.ok') NOT IN ('true','false') OR json_type(command.response,'$.ok') IS NULL
          OR (json_type(command.response,'$.ok')='true' AND coalesce(json_type(command.response,'$.ticketKey'),'')<>'text')))
      ORDER BY b.created_at,b.rowid`).iterate(this.ownerId,scope.channel,scope.account,scope.binding,since);
    for (const row of candidates) {
      const result=this.result(String(row.turn_id));
      if (result) return result;
    }
  }

  nextScheduledCheck():number|undefined {
    const row=this.db.prepare(`SELECT min(next_check_at) AS due FROM (`+this.query()+`
      AND r.state='started' AND c.next_check_at IS NOT NULL
      AND (c.depends_on IS NULL OR prior.state='completed'))`).get(this.ownerId);
    return typeof row?.due==='number' && Number.isSafeInteger(row.due) ? row.due : undefined;
  }

  next(now:number) {
    return this.db.prepare(this.query()+` AND r.state='started' AND c.next_check_at<=?
      AND (c.depends_on IS NULL OR prior.state='completed') ORDER BY b.rowid,c.position LIMIT 1`)
      .get(this.ownerId,now) as DelegationCommandRow|undefined;
  }

  /** Bounded read-only reconciliation roster. NULL disables new admission,
   * not the ability to observe exact durable evidence that arrives later. */
  dormant(after:string,limit=8) {
    return this.db.prepare(this.query()+` AND r.state='started' AND c.next_check_at IS NULL
      AND c.operation_id>? AND (c.depends_on IS NULL OR (prior.state='completed' AND json_extract(prior.response,'$.ok')=1))
      ORDER BY c.operation_id LIMIT ?`).all(this.ownerId,after,limit) as DelegationCommandRow[];
  }

  dormantOperation(operationId:string) {
    return this.db.prepare(this.query()+` AND r.state='started' AND c.next_check_at IS NULL
      AND c.operation_id=? AND (c.depends_on IS NULL OR (prior.state='completed' AND json_extract(prior.response,'$.ok')=1))`)
      .get(this.ownerId,operationId) as DelegationCommandRow|undefined;
  }

  quarantine(operationId:string) {
    this.db.prepare(`UPDATE pika_delegation_commands SET next_check_at=NULL
      WHERE owner_id=? AND operation_id=?`).run(this.ownerId,operationId);
  }

  defer(operationId:string,nextCheckAt:number) {
    // A known downstream acceptance is checked before any repeat admission. This backoff
    // is just for a failed local check, not an execution timeout or permission to rerun a worker.
    this.db.prepare(`UPDATE pika_delegation_commands SET checks=checks+1,
      next_check_at=CASE WHEN checks>=5 THEN NULL ELSE ? END WHERE owner_id=? AND operation_id=?`)
      .run(nextCheckAt,this.ownerId,operationId);
  }
}
