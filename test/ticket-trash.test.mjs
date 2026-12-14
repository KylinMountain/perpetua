import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Operations } from '../dist/business/editorial/operations.js';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { ticketBoard } from '../dist/core/ticket-board.js';
import { TicketTrash } from '../dist/core/ticket-trash.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'perpetua-ticket-trash-'));
  const storage = await Storage.open(':memory:');
  const kernel = new Governance(storage);
  const db=storage.db;
  const ops=new Operations(db,kernel,'owner', {writer:{kind:'claude',bin:'/fixture/claude'},
    runWriter:async (_agent,dir)=>{
      await mkdir(join(dir,'sources'),{recursive:true});
      await writeFile(join(dir,'sources','source.md'),'fixture source');
      await writeFile(join(dir,'final.md'),'# fixture article');
      return '{"title":"fixture"}';
    }});
  t.after(async ()=>{storage.close();await rm(root,{recursive:true,force:true});});
  assert.equal(kernel.command('owner',{type:'CreateProject',commandId:'create',projectId:'wechat',version:1,
    payload:{title:'公众号',workspace:root}}).verdict,'allow');
  const draft=ops.startDraftFromLinks({projectId:'wechat',operationId:'fixture-article',title:'fixture',urls:['https://example.test/a']});
  assert.equal(draft.status,'accepted');
  const key=ops.drafts()[0].ticketKey;
  const source=db.prepare('SELECT directory FROM operations_drafts WHERE owner_id=? AND directive_id=?').get('owner',draft.draftId).directory;
  const trash=new TicketTrash(db,kernel,'owner');
  return {root,db,kernel,ops,trash,key,source,draftId:draft.draftId};
}

test('owner control quarantines one draft package, archives its card, and repeats safely after a crash window',async t=>{
  const f=await fixture(t);
  assert.equal(f.trash.preview(f.key).reason,'draft_not_terminal');
  await f.ops.writeChosenDrafts();
  const server=controlServer(f.kernel,{ownerId:'owner',token:'owner-token',operations:f.ops,ticketTrash:f.trash});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port+'/v1/tickets/'+f.key+'/trash';
  const call=(method='GET',body,token='owner-token')=>fetch(base,{method,headers:{
    authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal((await call('GET',undefined,'incorrect-token')).status,401);
  assert.equal((await call('POST',{})).status,400);
  const initial=await (await call()).json();
  assert.equal(initial.status,'ready');
  assert.ok(initial.files>=2);
  await writeFile(join(f.source,'appendix.md'),'new after preview');
  assert.equal((await (await call('POST',{confirmation:initial.confirmation})).json()).reason,'confirmation_changed');
  const preview=await (await call()).json();
  assert.equal((await (await call('POST',{confirmation:preview.confirmation})).json()).status,'archived');
  const saved=f.db.prepare("SELECT * FROM ticket_trash WHERE owner_id='owner' AND ticket_key=?").get(f.key);
  assert.equal(await readFile(join(saved.destination,'final.md'),'utf8'),'# fixture article');
  assert.equal(await readFile(join(saved.destination,'appendix.md'),'utf8'),'new after preview');
  await assert.rejects(lstat(f.source),{code:'ENOENT'});
  assert.equal(f.ops.draftStatus(f.draftId),undefined);
  assert.equal(await f.ops.draftText(f.draftId),undefined);
  assert.equal(f.ops.overview().jobs.length,0);
  assert.equal(f.ops.reviseDraft({draftId:f.draftId,note:'Cannot reopen archived draft'}),false);
  assert.equal(ticketBoard(f.db,'owner',{drafts:f.ops.drafts()},Date.now()).length,0);
  // The persisted move intent still refers to the same tree if a process stopped after rename.
  f.db.prepare("UPDATE ticket_trash SET state='moving' WHERE owner_id='owner' AND ticket_key=?").run(f.key);
  const recovery=await fetch('http://127.0.0.1:'+server.address().port+'/v1/tickets/trash',
    {headers:{authorization:'Bearer owner-token'}});
  assert.deepEqual((await recovery.json()).pending.map(x=>x.key),[f.key]);
  assert.equal((await (await call()).json()).resuming,true);
  assert.equal((await (await call('POST',{confirmation:preview.confirmation})).json()).status,'archived');
  assert.deepEqual(f.trash.pending(), []);
  assert.equal(f.ops.startDraftFromLinks({projectId:'wechat',operationId:'fixture-article',title:'fixture',urls:['https://example.test/a']}).draftId,f.draftId);
  assert.equal(f.ops.drafts().length,0);
});

test('removal rejects symlinks and any attempted external upload even if no media ID was recorded',async t=>{
  const f=await fixture(t);
  await f.ops.writeChosenDrafts();
  const outside=join(f.root,'outside.txt'), link=join(f.source,'external.txt');
  await writeFile(outside,'keep');
  await symlink(outside,link);
  assert.equal(f.trash.preview(f.key).reason,'unsafe_draft_directory');
  await rm(link);
  assert.equal(await readFile(outside,'utf8'),'keep');
  f.db.prepare("UPDATE operations_publications SET attempts=1 WHERE owner_id='owner' AND draft_id=?").run(f.draftId);
  assert.equal(f.trash.preview(f.key).reason,'external_effects_present');
  assert.equal(await readFile(join(f.source,'final.md'),'utf8'),'# fixture article');
});


test('a registered unassigned session with a null task ref protects its nested working directory',async t=>{
  const f=await fixture(t);
  await f.ops.writeChosenDrafts();
  f.db.prepare(`INSERT INTO workspace_sessions(id,owner_id,scope_kind,backend,integration_ref,node_id,cwd,
    capabilities,availability,created_at,updated_at) VALUES ('unassigned-fixture','owner','unassigned','dsh','fixture',
      'local',?,'{}','unassigned',1000,1000)`).run(join(f.source,'sources'));
  assert.equal(f.trash.preview(f.key).reason,'shared_draft_directory');
  assert.equal(await readFile(join(f.source,'final.md'),'utf8'),'# fixture article');
});

test('a failed move keeps the draft visible and requires a fresh preview after edits',async t=>{
  const f=await fixture(t);
  await f.ops.writeChosenDrafts();
  const base=join(f.root,'drafts','.perpetua-ticket-trash');
  await writeFile(base,'occupied');
  const first=f.trash.preview(f.key);
  assert.equal(f.trash.archive(f.key,first.confirmation).status,'denied');
  assert.ok(f.ops.draftStatus(f.draftId));
  assert.deepEqual(f.trash.pending(),[]);
  await rm(base);
  await writeFile(join(f.source,'new.md'),'added after failure');
  assert.equal(f.trash.archive(f.key,first.confirmation).reason,'confirmation_changed');
  const fresh=f.trash.preview(f.key);
  assert.equal(f.trash.archive(f.key,fresh.confirmation).status,'archived');
});
