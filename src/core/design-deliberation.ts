import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

// Isolated Phase A store. The future production caller must supply an authenticated
// owner/project scope and use the existing task/attempt and mandate mechanisms.
const label = z.string().trim().min(1).max(250);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const terms = z.object({
  kind: z.enum(['fact', 'tradeoff']),
  question: label,
  scope: label,
  acceptance: label,
  evidence: label,
  options: z.tuple([label, label]).refine(([a, b]) => a !== b),
}).strict();
const proposal = z.object({ artifact: sha, terms }).strict();
const choice = z.union([z.literal(0), z.literal(1)]);
const escalation = z.strictObject({
  recommended: choice, reason: label, consequence: label,
  due: z.number().int().positive().max(8640000000000000).optional(),
});
const command = z.union([
  z.object({kind:z.literal('freeze'), proposal, lead:label, reviewers:z.tuple([label,label])}).strict(),
  z.object({kind:z.literal('review'), revision:sha, choice, evidence:label}).strict(),
  z.object({kind:z.literal('rebut'), revision:sha, evidence:label}).strict(),
  z.object({kind:z.literal('closeDiscussion'), revision:sha, evidence:label, verifiedChoice:choice.optional(), escalation:escalation.optional()}).strict(),
  z.object({kind:z.literal('decide'), revision:sha, issue:sha, choice}).strict(),
  z.object({kind:z.literal('revise'), revision:sha, proposal, appliedChoice:choice.optional()}).strict(),
  z.object({kind:z.literal('verify'), revision:sha, accepted:z.boolean(), evidence:label}).strict(),
  z.object({kind:z.literal('authorizeImplementation'), revision:sha}).strict(),
]);
type Command = z.infer<typeof command>;
type Proposal = z.infer<typeof proposal>;
type Choice = z.infer<typeof choice>;

type Review = { reviewer:string; revision:string; choice:Choice; evidence:string };
type Contribution = { reviewer:string; revision:string; evidence:string };
type Decision = { issue:string; revision:string; choice:Choice; authority:string };
type Room = {
  lead:string;
  reviewers:[string,string];
  proposal:Proposal;
  revision:string;
  issue:string;
  phase:'independentReview'|'discussion'|'awaitingOwner'|'revising'|'verification'|'ready';
  reviews:Review[];
  rebuttals:Contribution[];
  discussionEvidence?:string;
  escalation?:z.infer<typeof escalation>;
  teamChoice?:Choice;
  decision?:Decision;
  verifications:Contribution[];
  lastRejection?:Contribution;
  authorization?:{ revision:string; issue:string; owner:string };
};

type Scope = { owner:string; project:string };
type EventRow = { sequence:number; fingerprint:string; snapshot:string };
const hash = (input:unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const requireCondition: (test:unknown, message:string)=>asserts test = (test, message) => {
  if (!test) throw new Error(message);
};

function freeze(value: Proposal, previous?: string) {
  const issue = hash(value.terms);
  return {proposal:value,issue,revision:hash([previous ?? null,value.artifact,issue])};
}

function transition(owner:string, previous:Room|undefined, actor:string, c:Command):Room {
  if (c.kind === 'freeze') {
    requireCondition(!previous, 'Room is already frozen');
    requireCondition(actor === c.lead, 'Only the designated lead freezes the proposal');
    requireCondition(new Set([owner,c.lead,...c.reviewers]).size===4,'Reviewers must be independent of each other, the owner and the lead');
    return {lead:c.lead,reviewers:c.reviewers,...freeze(c.proposal),phase:'independentReview',reviews:[],rebuttals:[],verifications:[]};
  }
  requireCondition(previous, 'Unknown room');
  requireCondition(c.revision === previous.revision, 'Stale proposal revision');
  const next = {...previous};
  const isReviewer = next.reviewers.includes(actor);
  switch (c.kind) {
    case 'review':
      requireCondition(next.phase==='independentReview' && isReviewer,'Only independent reviewers may submit an initial review');
      requireCondition(!next.reviews.some(r=>r.reviewer===actor),'Initial review already recorded');
      next.reviews=[...next.reviews,{reviewer:actor,revision:c.revision,choice:c.choice,evidence:c.evidence}];
      if (next.reviews.length===next.reviewers.length) {
        const first=next.reviews[0].choice;
        if (next.reviews.every(r=>r.choice===first)) {
          next.teamChoice=first;
          next.phase='revising';
        } else next.phase='discussion';
      }
      break;
    case 'rebut':
      requireCondition(next.phase==='discussion' && isReviewer,'Only the reviewers may rebut a disputed finding');
      requireCondition(!next.rebuttals.some(r=>r.reviewer===actor),'One rebuttal per reviewer');
      next.rebuttals=[...next.rebuttals,{reviewer:actor,revision:c.revision,evidence:c.evidence}];
      break;
    case 'closeDiscussion':
      requireCondition(next.phase==='discussion' && next.rebuttals.length,'Discussion requires a recorded rebuttal');
      next.discussionEvidence=c.evidence;
      if (c.verifiedChoice !== undefined) {
        requireCondition(isReviewer,'The lead cannot independently close a contested finding');
        requireCondition(next.rebuttals.some(reply=>reply.reviewer!==actor),
          'A different reviewer must check the rebuttal');
        next.teamChoice=c.verifiedChoice;
        next.phase='revising';
      } else {
        requireCondition(actor===next.lead && next.proposal.terms.kind==='tradeoff','Only unresolved trade-offs may go to the owner');
        next.escalation=c.escalation;
        next.phase='awaitingOwner';
      }
      break;
    case 'decide':
      requireCondition(next.phase==='awaitingOwner' && actor===owner && c.issue===next.issue,'No current owner decision for this issue');
      next.decision={issue:next.issue,revision:next.revision,choice:c.choice,authority:actor};
      next.phase='revising';
      break;
    case 'revise': {
      requireCondition(actor===next.lead && ['revising','verification','ready'].includes(next.phase),'Revision requires the lead and a resolved issue');
      const revised=freeze(c.proposal,next.revision);
      requireCondition(revised.proposal.artifact!==next.proposal.artifact || revised.issue!==next.issue,'Revision did not change');
      if (revised.issue===next.issue) {
        requireCondition(c.appliedChoice===(next.decision?.choice ?? next.teamChoice),'Revision must apply the recorded decision');
        return {...next,...revised,phase:'verification',verifications:[],authorization:undefined};
      }
      return {lead:next.lead,reviewers:next.reviewers,...revised,phase:'independentReview',reviews:[],rebuttals:[],verifications:[]};
    }
    case 'verify':
      requireCondition(isReviewer && next.phase==='verification','Only independent reviewers verify the current revision');
      requireCondition(!next.verifications.some(r=>r.reviewer===actor),'Verification already recorded');
      if (!c.accepted) {
        next.lastRejection={reviewer:actor,revision:c.revision,evidence:c.evidence};
        next.verifications=[];
        next.phase='revising';
        break;
      }
      next.verifications=[...next.verifications,{reviewer:actor,revision:c.revision,evidence:c.evidence}];
      if (next.verifications.length===next.reviewers.length) {
        next.phase='ready';
        delete next.lastRejection;
      }
      break;
    case 'authorizeImplementation':
      requireCondition(actor===owner && next.phase==='ready','Separate owner authorization requires verified revision');
      requireCondition(!next.authorization,'Implementation authorization already recorded');
      next.authorization={revision:next.revision,issue:next.issue,owner};
      break;
  }
  return next;
}

// Persist state and its command identity in the same local transaction. This module
// is not registered as a live coordinator or able to launch a provider/task.
export class DesignDeliberation {
  private readonly scope:Scope;
  constructor(private readonly db:DatabaseSync, scope:Scope) {
    this.scope={owner:label.parse(scope.owner),project:label.parse(scope.project)};
    this.db.exec(`CREATE TABLE IF NOT EXISTS design_deliberation_events (
      owner TEXT NOT NULL, project TEXT NOT NULL, room TEXT NOT NULL,
      sequence INTEGER NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
      actor TEXT NOT NULL, command TEXT NOT NULL CHECK(json_valid(command)),
      snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
      PRIMARY KEY (owner,project,room,sequence), UNIQUE(owner,project,room,operation)
    ) STRICT`);
  }

  get(room:string, actor:string) {
    const state=this.latest(room);
    return state && this.view(JSON.parse(state.snapshot) as Room,label.parse(actor));
  }

  ownerContext(room: string, owner: string) {
    requireCondition(owner === this.scope.owner, 'Owner context requires the room owner');
    const key = [owner, this.scope.project, label.parse(room)] as const;
    const {version} = this.db.prepare(`SELECT COUNT(*) AS version FROM design_deliberation_events
      WHERE owner=? AND project=? AND room=? AND json_extract(command,'$.kind') IN ('freeze','revise')`)
      .get(...key) as {version:number};
    const last = this.db.prepare(`SELECT snapshot FROM design_deliberation_events
      WHERE owner=? AND project=? AND room=? AND json_extract(command,'$.kind')='decide'
      ORDER BY sequence DESC LIMIT 1`).get(...key) as {snapshot:string}|undefined;
    if (!last) return {version};
    const prior = JSON.parse(last.snapshot) as Room;
    return {version, previous: {terms:prior.proposal.terms, selection:prior.decision!.choice}};
  }

  apply(room:string, actor:string, operation:string, input:unknown) {
    const c=command.parse(input);
    const key=[this.scope.owner,this.scope.project,label.parse(room)] as const;
    const operationId=label.parse(operation);
    const agent=label.parse(actor);
    const fingerprint=hash([agent,c]);
    this.db.exec('SAVEPOINT design_deliberation_command');
    try {
      const existing=this.db.prepare(`SELECT sequence,fingerprint,snapshot FROM design_deliberation_events
        WHERE owner=? AND project=? AND room=? AND operation=?`).get(...key,operationId) as EventRow|undefined;
      requireCondition(!existing || existing.fingerprint===fingerprint,'Command identity conflict');
      if (!existing) {
        const current=this.latest(room);
        // Enforce the same scope authorization on replay and on reads, not only transitions.
        if (current) this.view(JSON.parse(current.snapshot) as Room,agent);
        const next=transition(this.scope.owner,current && JSON.parse(current.snapshot) as Room,agent,c);
        this.db.prepare(`INSERT INTO design_deliberation_events VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(...key,(current?.sequence ?? 0)+1,operationId,fingerprint,agent,JSON.stringify(c),JSON.stringify(next));
      }
      const result=this.get(room,agent);
      this.db.exec('RELEASE design_deliberation_command');
      return result!;
    } catch (error) {
      this.db.exec('ROLLBACK TO design_deliberation_command; RELEASE design_deliberation_command');
      throw error;
    }
  }

  private latest(room:string) {
    return this.db.prepare(`SELECT sequence,fingerprint,snapshot FROM design_deliberation_events
      WHERE owner=? AND project=? AND room=? ORDER BY sequence DESC LIMIT 1`)
      .get(this.scope.owner,this.scope.project,label.parse(room)) as EventRow|undefined;
  }

  private view(state:Room, actor:string):Room {
    requireCondition(actor===this.scope.owner || actor===state.lead || state.reviewers.includes(actor),'Not a room participant');
    return state.phase==='independentReview'
      ? {...state,reviews:state.reviews.filter(review=>review.reviewer===actor)}
      : state;
  }
}

// The harness registers each room out of band. A browser cannot select a project,
// impersonate a reviewer, supply a command, or request implementation.
export class OwnerDecisionPreview {
  private readonly rooms = new Map<string, {store: DesignDeliberation; project: string; room: string}>();

  constructor(db: DatabaseSync, readonly owner: string, registrations: { project: string; room: string }[]) {
    for (const registration of registrations) {
      const project = label.parse(registration.project);
      const room = label.parse(registration.room);
      const key = hash([owner, project, room]);
      this.rooms.set(key, { store: new DesignDeliberation(db, {owner, project}), project, room });
    }
  }

  cards() {
    return [...this.rooms].flatMap(([key, {store, project, room}]) => {
      const current = store.get(room, this.owner);
      if (!current || !current.escalation || (!current.decision && current.phase !== 'awaitingOwner')) return [];
      const {revision, issue, lead, proposal, reviews, rebuttals, discussionEvidence, escalation, decision, phase, lastRejection} = current;
      const {version, previous} = store.ownerContext(room, this.owner);
      return [{key, project, revision, issue, lead, version, previous: decision ? undefined : previous, terms: proposal.terms, reviews, rebuttals, discussionEvidence,
        escalation, selected: decision?.choice, phase, rejection: lastRejection?.evidence}];
    }).sort((a,b) => Number(a.selected !== undefined) - Number(b.selected !== undefined)
      || (a.escalation.due ?? Infinity) - (b.escalation.due ?? Infinity));
  }

  choose(input: unknown) {
    const {key, revision, issue, selection} = z.strictObject({key:sha, revision:sha, issue:sha, selection:choice}).parse(input);
    const entry = this.rooms.get(key);
    const current = entry?.store.get(entry.room, this.owner);
    if (!entry || !current?.escalation || current.issue !== issue || current.revision !== revision) return false;
    if (current.decision) return current.decision.choice === selection;
    if (current.phase !== 'awaitingOwner') return false;
    entry.store.apply(entry.room, this.owner, hash(['owner-choice', revision, issue]), {
      kind:'decide', revision, issue, choice:selection
    });
    return true;
  }
}
