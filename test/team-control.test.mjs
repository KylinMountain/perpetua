import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { IdeaExploration } from '../dist/business/lab/idea-exploration.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { controlServer } from '../dist/core/control.js';

const researchReport = { summary:'The supplied evidence supports a bounded prototype.',
  facts:[{ claim:'A source is available.',source:'https://example.test/source' }],inferences:[],
  unknowns:['Actual demand.'],counterEvidence:['An existing alternative.'],
  recommendation:{ action:'validate',reason:'Demand is unknown.',nextStep:'One prototype.',estimatedUnits:1,stopCondition:'One use case.' } };

test('the production CLI initializes the complete module graph before serving a schema',async () => {
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../dist/cli.js',import.meta.url)),'employee','schema'],
    {timeout:10_000,maxBuffer:2*1024*1024});
  const schema=JSON.parse(stdout);
  assert.ok(schema.oneOf.length>0,'the real entry point loads without circular initialization errors');
});

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(),'perpetua-team-control-'));
  const storage = await Storage.open(':memory:');
  const now = () => Date.now();
  const governance = new Governance(storage,{ now },localFixtureNode(4));
  const delivery = new EngineeringDelivery(storage.db,governance,'owner',() => undefined,undefined,undefined,now);
  delivery.team.initializeDefaults();
  let calls = 0;
  const exploration = new IdeaExploration(storage.db,governance,{ now,
    agentFor:() => ({ kind:'codex',bin:'fixture-codex' }),
    runAgent:async () => { calls++; return JSON.stringify(researchReport); } });
  const secretary = new SecretaryAgent(storage.db,governance,'owner',{ now,workspace:join(root,'secretary'),agent:() => undefined });
  const command = (projectId,type,payload) => {
    const current = governance.status('owner').find(row => row.id === projectId);
    const result = governance.command('owner',{version:1,commandId:randomUUID(),projectId,type,payload,
      ...(current ? { expectedVersion:current.version } : {}) });
    assert.equal(result.verdict,'allow',result.reason);
  };
  for (const [projectId,department] of [['lab','lab'],['engineering','engineering']]) {
    command(projectId,'CreateProject',{title:projectId,workspace:root});
    command(projectId,'ActivateCharter',{purpose:'Authorized test work',reportIntervalMs:60_000});
    command(projectId,'SetBudget',{units:20});
    command(projectId,'RecordProjectDirective',{kind:'handover',payload:{department}});
  }
  const server = controlServer(governance,{ ownerId:'owner',token:'team-control-token',delivery,exploration,secretary,now });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); storage.close(); await rm(root,{recursive:true,force:true}); });
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const request = async (path,input,authorized=true) => {
    const response = await fetch(base+path,{ method:input === undefined ? 'GET' : 'POST',
      headers:{ 'Content-Type':'application/json',...(authorized ? {Authorization:'Bearer team-control-token'} : {}) },
      ...(input === undefined ? {} : {body:JSON.stringify(input)}) });
    return { status:response.status,body:await response.json() };
  };
  return { storage,delivery,exploration,secretary,request,calls:() => calls };
}

test('team controls preserve seven identities, apply version checks, and withdraw scoped memory',async t => {
  const { delivery,request } = await setup(t);
  assert.equal((await request('/employees',undefined,false)).status,401);
  const roster = await request('/employees');
  assert.equal(roster.body.employees.length,10); assert.equal(roster.body.teams.length,4);
  const engineer = roster.body.employees.find(row => row.role === 'engineer');
  const suspended = await request('/employees/status',{employeeId:engineer.id,status:'suspended',expectedVersion:engineer.version});
  assert.equal(suspended.status,200);
  assert.equal((await request('/employees/status',{employeeId:engineer.id,status:'active',expectedVersion:engineer.version})).status,409);
  assert.equal(delivery.team.resolveRecipient({role:'engineer'}).status,'denied');
  delivery.team.initializeDefaults();
  assert.equal((await request('/employees')).body.employees.length,10,'initialization does not replace a suspended employee');
  const record = {employeeId:engineer.id,memoryId:'remember-check',projectId:'engineering',text:'Check nested tables.',
    sourceRef:'owner-note',sourceDigest:'a'.repeat(64),validUntil:Date.now()+60_000};
  assert.equal((await request('/employees/memory',record)).status,200);
  assert.equal(delivery.team.memories.recall(engineer.id,'lab').length,0);
  assert.equal(delivery.team.memories.recall(engineer.id,'engineering').length,1);
  assert.equal((await request('/employees/memory/withdraw',{employeeId:engineer.id,memoryId:record.memoryId,expectedVersion:1})).status,200);
  assert.equal(delivery.team.memories.recall(engineer.id,'engineering').length,0);
  const history = await request('/employees/'+engineer.id+'/memory');
  assert.equal(history.body.records[0].state,'withdrawn'); assert.equal(history.body.records[0].text,null);
});

test('laboratory HTTP flows keep capture inert, send the conclusion straight to In Review and bind conversion to the shown report',async t => {
  const { request,exploration,calls } = await setup(t);
  assert.equal((await request('/lab',undefined,false)).status,401);
  const capture = {ideaId:'export-idea',messageId:'idea-message',text:'Study export demand.'};
  assert.equal((await request('/lab/capture',capture)).status,200);
  assert.equal((await request('/lab/capture',capture)).body.replayed,true);
  assert.equal((await request('/lab/capture',{...capture,text:'Different text.'})).status,409);
  assert.equal(await exploration.tick(),false); assert.equal(calls(),0);
  assert.equal((await request('/lab/configure',{projectId:'lab',weeklyUnits:5,maxConcurrent:1})).status,200);
  const start = {requestId:'start-export',ideaId:capture.ideaId,expectedVersion:1,projectId:'lab',
    question:'Which uncertainty should be tested?',criteria:'Cite evidence, unknowns and a counterexample.',
    maxUnits:3,maxAttempts:3,deadline:Date.now()+60_000,reviewAt:Date.now()+30_000};
  assert.equal((await request('/lab/start',start)).status,200);
  assert.equal((await request('/lab/start',start)).status,200,'replayed request keeps the original exploration');
  await exploration.tick(); assert.equal(calls(),1);
  const reviewed = (await request('/lab/ideas/'+capture.ideaId)).body;
  assert.deepEqual([reviewed.status,reviewed.statusLabel],['in_review','In Review']);
  assert.equal((await request('/lab/review',{ideaId:capture.ideaId})).status,404,'there is no separate review step');
  assert.equal((await request('/lab/decide',{decisionId:'stale-convert',ideaId:capture.ideaId,expectedVersion:reviewed.version,
    reportDigest:'c'.repeat(64),action:'convert',reason:'Stale.',target:{projectId:'engineering'}})).status,409);
  const decide = {decisionId:'convert-export',ideaId:capture.ideaId,expectedVersion:reviewed.version,
    reportDigest:reviewed.latestReportDigest,action:'convert',reason:'Proceed in the existing engineering project.',target:{projectId:'engineering'}};
  assert.equal((await request('/lab/decide',decide)).body.state,'converted');
  assert.equal((await request('/lab/decide',decide)).body.state,'converted');
  assert.equal(await exploration.tick(),false); assert.equal(calls(),1);
});

test('control requests deduplicate message and dispatch intent and reject stale cancellation',async t => {
  const { storage,request,secretary } = await setup(t);
  const message = {messageId:'owner-message',text:'Fix export.'};
  assert.equal((await request('/secretary/messages',message)).status,200);
  assert.equal((await request('/secretary/messages',message)).body.id,message.messageId);
  assert.equal((await request('/secretary/messages',{...message,text:'A different instruction.'})).status,409);
  assert.equal(secretary.messages().length,1);
  const work = {projectId:'engineering',goal:'Fix export.',teamId:'engineering',session:{mode:'new',tool:'codex'},operationId:'dispatch-once'};
  const receipt = await request('/engineering/dispatch',work);
  assert.equal(receipt.status,200,JSON.stringify(receipt.body));
  const again = await request('/engineering/dispatch',work);
  assert.equal(again.body.reportId,receipt.body.reportId);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n,1);
  assert.equal((await request('/engineering/cancel',{reportId:receipt.body.reportId,attempt:2})).status,409);
  assert.equal((await request('/engineering/cancel',{reportId:receipt.body.reportId,attempt:1,note:'Owner cancelled.'})).status,200);
  assert.equal(storage.db.prepare('SELECT state FROM engineering_delivery').get().state,'cancelled');
});
