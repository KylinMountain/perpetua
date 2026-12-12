import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DesignDeliberation } from '../dist/core/design-deliberation.js';

const scope={owner:'owner',project:'project-a'};
const fixture=(t)=>{
  const directory=mkdtempSync(join(tmpdir(),'deliberation-'));
  const path=join(directory,'phase-a.sqlite');
  let db=new DatabaseSync(path);
  let store=new DesignDeliberation(db,scope);
  t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
  return {apply:(actor,op,command)=>store.apply('room',actor,op,command),get:actor=>store.get('room',actor),
    restart:()=>{db.close();db=new DatabaseSync(path);store=new DesignDeliberation(db,scope);},
    table:()=>db.prepare('SELECT count(*) AS n FROM design_deliberation_events').get().n,
    otherProject:()=>new DesignDeliberation(db,{...scope,project:'project-b'})};
};
const proposal=(artifact='a',kind='tradeoff')=>({artifact:artifact.repeat(64),
  terms:{kind,question:'Should the draft queue skip old material?',scope:'Owner draft queue only',
    acceptance:'No change to automatic recommendations',evidence:'Archived policy v1',
    options:['Keep old material available','Prefer current sources']}});
const fakeReviewer=(choice,evidence)=>async snapshot=>{
  assert.equal(snapshot.reviews.length,0,'initial peer findings must not appear in the adapter view');
  return {kind:'review',revision:snapshot.revision,choice,evidence};
};
const freeze=(room,p=proposal())=>room.apply('lead','freeze',{kind:'freeze',proposal:p,lead:'lead',reviewers:['one','two']});
const dispute=async(room,p=proposal())=>{
  const draft=freeze(room,p);
  await Promise.all([
    fakeReviewer(0,'Retain access to evidence')(room.get('one')).then(result=>room.apply('one','review-1',result)),
    fakeReviewer(1,'Reduce reviewer workload')(room.get('two')).then(result=>room.apply('two','review-2',result)),
  ]);
  const {revision,issue}=draft;
  room.apply('one','rebut',{kind:'rebut',revision,evidence:'Owner access and auto-recommendations can be separated'});
  return {revision,issue};
};

test('Phase A supports independent review, bounded rebuttal, owner issue choice, revision and separate authority across restart',async t=>{
  const room=fixture(t);
  const {revision,issue}=await dispute(room);
  room.apply('lead','escalate',{kind:'closeDiscussion',revision,evidence:'Both options remain viable'});
  assert.equal(room.get('owner').phase,'awaitingOwner');
  assert.throws(()=>room.apply('lead','premature',{kind:'revise',revision,proposal:proposal('b'),appliedChoice:0}),/resolved issue/);
  room.restart();
  const decision={kind:'decide',revision,issue,choice:0};
  assert.throws(()=>room.apply('lead','wrong-authority',decision),/No current owner decision/);
  room.apply('owner','decision',decision);
  room.restart();
  const n=room.table();
  assert.equal(room.apply('owner','decision',decision).decision.choice,0);
  assert.equal(room.table(),n);
  assert.throws(()=>room.apply('owner','decision',{...decision,choice:1}),/identity conflict/);
  assert.throws(()=>room.apply('lead','wrong-edit',{kind:'revise',revision,proposal:proposal('b'),appliedChoice:1}),/apply the recorded decision/);
  const current=room.apply('lead','revise',{kind:'revise',revision,proposal:proposal('b'),appliedChoice:0});
  assert.equal(current.decision.revision,revision,'unchanged terms preserve the issue decision');
  assert.notEqual(current.revision,revision);
  assert.equal(current.authorization,undefined,'owner issue choice is not implementation authority');
  assert.throws(()=>room.apply('one','late',{kind:'verify',revision,accepted:true,evidence:'Old revision'}),/Stale proposal revision/);
  assert.throws(()=>room.apply('lead','self-verification',{kind:'verify',revision:current.revision,accepted:true,evidence:'I wrote it'}),/Only independent reviewers/);
  room.apply('one','verify-1',{kind:'verify',revision:current.revision,accepted:true,evidence:'Decision is reflected'});
  assert.throws(()=>room.apply('owner','early-authorize',{kind:'authorizeImplementation',revision:current.revision}),/verified revision/);
  room.apply('two','verify-2',{kind:'verify',revision:current.revision,accepted:true,evidence:'Acceptance stays unchanged'});
  assert.equal(room.get('owner').authorization,undefined);
  room.apply('owner','authorize',{kind:'authorizeImplementation',revision:current.revision});
  room.restart();
  assert.deepEqual(room.get('owner').authorization,{revision:current.revision,issue,owner:'owner'});
  const changed=proposal('c');
  changed.terms.scope='All automated recommendations';
  const replacement=room.apply('lead','reopen',{kind:'revise',revision:current.revision,proposal:changed});
  assert.equal(replacement.phase,'independentReview');
  assert.equal(replacement.decision,undefined);
  assert.equal(replacement.authorization,undefined);
  assert.throws(()=>room.apply('owner','reuse',{kind:'authorizeImplementation',revision:current.revision}),/Stale proposal revision/);
  assert.throws(()=>room.apply('owner','replace',{kind:'authorizeImplementation',revision:replacement.revision}),/verified revision/);
});

test('first-round reviews are hidden from peers and a repeated reviewer cannot fill a second seat',t=>{
  const room=fixture(t);
  const {revision}=freeze(room);
  room.apply('one','first',{kind:'review',revision,choice:0,evidence:'private first review'});
  assert.deepEqual(room.get('two').reviews,[]);
  assert.throws(()=>room.apply('one','second',{kind:'review',revision,choice:0,evidence:'same seat'}),/already recorded/);
  assert.throws(()=>room.apply('lead','review',{kind:'review',revision,choice:1,evidence:'self-review'}),/Only independent/);
  assert.throws(()=>room.apply('one','rebut-early',{kind:'rebut',revision,evidence:'before release'}),/disputed finding/);
  assert.throws(()=>room.get('outsider'),/Not a room participant/);
  assert.equal(room.otherProject().get('room','owner'),undefined);
});

test('a factual dispute needs independent evidence rather than an owner vote',async t=>{
  const room=fixture(t);
  const {revision}=await dispute(room,proposal('a','fact'));
  assert.throws(()=>room.apply('lead','escalate',{kind:'closeDiscussion',revision,evidence:'Ask the owner to guess'}),/trade-offs/);
  assert.throws(()=>room.apply('lead','close',{kind:'closeDiscussion',revision,evidence:'Trust the author',verifiedChoice:0}),/independently close/);
  const after=room.apply('two','verified',{kind:'closeDiscussion',revision,evidence:'Reproduced in an isolated fixture',verifiedChoice:0});
  assert.equal(after.phase,'revising');
  assert.equal(after.teamChoice,0);
});

test('owner cannot occupy a review seat and rebuttals need a second reader',async t=>{
  const room=fixture(t);
  assert.throws(()=>room.apply('lead','freeze',{kind:'freeze',proposal:proposal(),lead:'lead',reviewers:['one',' owner ']}),/independent/);
  const {revision}=await dispute(room,proposal('a','fact'));
  assert.throws(()=>room.apply('one','self',{kind:'closeDiscussion',revision,evidence:'I agree with myself',verifiedChoice:0}),/different reviewer/);
  assert.equal(room.get('owner').phase,'discussion');
});

test('a rejected revision keeps its reason through restart and correction until both reviewers verify',t=>{
  const room=fixture(t);
  const {revision}=freeze(room);
  for(const actor of ['one','two']) room.apply(actor,actor,{kind:'review',revision,choice:1,evidence:'Compare archived sources'});
  const revise=(revision,artifact)=>room.apply('lead',artifact,{kind:'revise',revision,proposal:proposal(artifact),appliedChoice:1});
  const second=revise(revision,'b');
  const verify=(revision,actor,accepted)=>room.apply(actor,revision+actor,{kind:'verify',revision,accepted,evidence:'Check archive access'});
  verify(second.revision,'one',true);
  verify(second.revision,'two',false);
  room.restart();
  const rejected=room.get('lead');
  assert.equal(rejected.phase,'revising');
  assert.deepEqual(rejected.lastRejection,{reviewer:'two',revision:second.revision,evidence:'Check archive access'});
  const third=revise(second.revision,'c');
  assert.deepEqual(third.lastRejection,rejected.lastRejection);
  assert.deepEqual(third.verifications,[]);
  assert.equal(verify(third.revision,'two',true).phase,'verification');
  const ready=verify(third.revision,'one',true);
  assert.equal(ready.phase,'ready');
  assert.equal(ready.lastRejection,undefined);
  assert.equal(ready.authorization,undefined);
});

test('store binds a validated scope once, independently of caller mutations',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  assert.throws(()=>new DesignDeliberation(db,{...scope,project:' '}));
  const input={...scope};
  const store=new DesignDeliberation(db,input);
  input.project='other';
  store.apply('room','lead','freeze',{kind:'freeze',proposal:proposal(),lead:'lead',reviewers:['one','two']});
  assert.equal(new DesignDeliberation(db,input).get('room','owner'),undefined);
  assert.equal(new DesignDeliberation(db,scope).get('room','owner').phase,'independentReview');
});
