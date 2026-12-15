import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';
import { TicketIndex } from '../dist/core/tickets.js';

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'receipt-test-'));
  const storage = await Storage.open(':memory:');
  const db = storage.db, kernel = new Governance(storage), ownerId = 'owner';
  t.after(() => { storage.close(); return rm(workspace,{recursive:true,force:true}); });
  const replies = [];
  const agent = new SecretaryAgent(db, kernel, ownerId, {
    workspace, agent: () => ({kind:'dsh',bin:'synthetic'}),
    turn: async () => ({text:replies.shift(), sessionId:'fake'}),
  });
  function seed(id, uploaded, owner = ownerId) {
    const ticket = new TicketIndex(db, owner).open({
      projectId:'wechat',department:'operations',title:'Title',recordKind:'draft',recordId:id
    });
    db.prepare("INSERT INTO operations_draft_jobs(owner_id,draft_id,stage,state,revision,updated_at) VALUES (?,?,'write','complete',3,1)").run(owner,id);
    db.prepare(`INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,created_at,
      uploaded_revision,media_id,uploaded_account_id,uploaded_report_id)
      VALUES (?,?,'wechat','rep','published',1,?,'media-secret','account-secret','rep')`).run(owner,id,uploaded);
    return ticket.key;
  }
  const old = seed('draft-a',2), current = seed('draft-b',3);
  seed('draft-a',3,'other');
  const query = text => agent.messages(1,agent.say(text))[0];
  return {db,kernel,agent,replies,old,current,query};
}

test('HTTP secretary answers explicit draft upload questions by owner and revision without a model or a write', async t => {
  const {agent, kernel, old, current, db} = await fixture(t);
  const server = controlServer(kernel,{ownerId:'owner',token:'synthetic',secretary:agent});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => server.close());
  const before = db.prepare('SELECT * FROM operations_publications').all();
  const post = async text => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/secretary/messages',{
      method:'POST',headers:{Authorization:'Bearer synthetic','Content-Type':'application/json'},body:JSON.stringify({text})
    });
    assert.equal(res.ok,true);
    const {id,receipt,messages} = await res.json();
    assert.equal(receipt.replyState,'answered');
    assert.deepEqual(agent.messageReceipt(id).domainCommands,[]);
    return messages.find(m=>m.id===id).reply;
  };
  for (const text of [old+' 第4版已经在草稿箱里了吗？',old+' 第 4 版可以在公众号后台的草稿列表里找到吗？',
    old+' 上传到公众号草稿箱了吗？',old+' 推送到公众号了吗？']) {
    assert.match(await post(text),/第 4 版.*没有可核验.*第 3 版/);
  }
  assert.match(await post(current+' 第3版在草稿箱里吗？'),/不能用当前回执确认第 3 版/);
  const lines = (await post(old+'、'+current+' 都上传了吗？')).split('\n');
  assert.equal(lines.length,2);
  assert.match(lines[0],/第 4 版.*没有可核验/);
  assert.match(lines[1],/第 4 版.*有公众号草稿箱上传回执/);
  assert.doesNotMatch(lines.join(''),/secret|已公开|已发表|已经在/);
  assert.equal(await agent.answerNext(),false);
  assert.deepEqual(db.prepare('SELECT * FROM operations_publications').all(),before);
});

test('uncertain, in-flight or inconsistent receipts cannot confirm the current version', async t => {
  const {current, query, db} = await fixture(t);
  const ask = () => query('/草稿回执 '+current).reply;
  const set = clause => db.exec("UPDATE operations_publications SET "+clause+" WHERE draft_id='draft-b'");
  assert.match(ask(),/有公众号草稿箱上传回执/);
  db.prepare(`INSERT INTO operations_upload_attempts(owner_id,draft_id,report_id,revision,digest,host,expected_account_id,started_at)
    VALUES ('owner','draft-b','rep',3,'test','test','mismatched-account',1)`).run();
  assert.match(ask(),/没有可核验/);
  db.exec("UPDATE operations_upload_attempts SET expected_account_id='account-secret'");
  assert.match(ask(),/有公众号草稿箱上传回执/);
  set("report_id='another'");
  assert.match(ask(),/没有可核验/);
  set("report_id='rep',uploaded_account_id='  '");
  assert.match(ask(),/没有可核验/);
  set("uploaded_account_id='restored',state='publishing'");
  assert.match(ask(),/正在上传/);
  for(const detail of ['upload_outcome_unknown','cancelled_upload_outcome_unknown']){
    set("state='failed',detail='"+detail+"'");
    assert.match(ask(),/结果待核对/);
  }
  set("state='waiting',detail='公众号接口 draft\/update 返回 40007：invalid media_id'");
  assert.match(ask(),/40007/);
  assert.match(query('/草稿回执 WX-99999').reply,/未找到/);
  assert.match(query('/草稿回执 '+current+' 然后上传').reply,/用法/);
});

test('an upload order, a mixed question and a public-post question must not be consumed as a receipt lookup',async t=>{
  const {old,query}=await fixture(t);
  for (const body of ['帮我推到公众号草稿箱','上传了吗？没有就再推','已经发表了吗？','上传失败了，帮我查查原因','传到知乎了吗？']) {
    assert.equal(query(old+' '+body).state,'thinking');
  }
});

test('a paraphrased affirmative claim on an ordinary model turn cannot redeem an earlier receipt',async t=>{
  const {old,agent,replies}=await fixture(t);
  for(const claim of ['已经在公众号后台的草稿列表里了。','已经收到公众号草稿箱上传回执。',
    '公众号后台的草稿列表里已有这篇。','有公众号草稿箱上传成功回执。','已经在草稿箱里。','可以在公众号后台的草稿列表里找到。','公众号后台的草稿列表里能找到。']){
    const id=agent.say('请帮我解释一下 '+old+' 的进度。');
    replies.push(old+' 第4版'+claim);
    await agent.answerNext();
    assert.match(agent.messages(1,id)[0].reply,/第 4 版.*没有可核验.*第 3 版/);
  }
});

test('instructions and negative replies about checking a receipt are not upload claims',async t=>{
  const {old,agent,replies}=await fixture(t);
  for(const message of ['请在公众号后台的草稿列表里核实。','没有收到公众号草稿箱上传回执。','是否已收到公众号草稿箱上传回执？','可以在公众号后台的草稿列表里找到吗？']){
    const id=agent.say('请帮我解释一下 '+old+' 的进度。');
    replies.push(message);
    await agent.answerNext();
    assert.equal(agent.messages(1,id)[0].reply,message);
  }
});
