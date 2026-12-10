import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { beginExecution, executionAttempt, recordExecution, recoverExecutions } from '../dist/core/execution-protocol.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding:'utf8' }).trim();

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pika-cleanup-git-')));
  const dbPath = join(root,'work.sqlite');
  let store = await Storage.open(dbPath);
  t.after(async () => { store.close(); await rm(root,{ recursive:true,force:true }); });
  let at = Date.now();
  let consumption = 0;
  const now = () => at;
  const service = () => {
    const g = new Governance(store, { now });
    return new EngineeringDelivery(store.db,g,'owner',() => ({kind:'codex',bin:'fixture'}),async()=>{},async () => {
      consumption++; return 'Fixture report';
    },now);
  };
  let delivery=service();
  async function closeTicket(name) {
    const repo=join(root,name);
    await mkdir(repo); git(repo,'init','-q','-b','main'); await writeFile(join(repo,'tracked'),'test');
    git(repo,'add','tracked'); git(repo,'commit','-qm','fixture');
    const g=new Governance(store,{now});
    let version;
    for (const [type,payload] of [
      ['CreateProject',{title:name,workspace:repo}],
      ['ActivateCharter',{purpose:'Run fixture.',reportIntervalMs:60_000}],
      ['SetBudget',{units:30}],
      ['RecordProjectDirective',{kind:'handover',payload:{department:'engineering'}}],
    ]) {
      const result=g.command('owner',{version:1,projectId:name,commandId:name+'-'+type,type,payload,...(version?{expectedVersion:version}:{})});
      assert.equal(result.verdict,'allow',result.reason);
      version=g.status('owner').find(row=>row.id===name).version;
    }
    const ticket=await delivery.dispatch({projectId:name,goal:'Test cleanup',workspace:'worktree',
      session:{tool:'codex',mode:'new'},operationId:'dispatch-'+name});
    assert.equal(ticket.status,'queued',ticket.reason);
    await delivery.next();
    assert.ok(delivery.close({reportId:ticket.reportId}));
    const row=()=>store.db.prepare('SELECT * FROM engineering_delivery WHERE report_id=?').get(ticket.reportId);
    const tree=row().worktree;
    const branch=git(tree,'symbolic-ref','--short','HEAD');
    return {repo,tree,branch,row,ticket};
  }
  const bump=()=>{at+=11*60_000;};
  const start=(operationId,resources)=>beginExecution(store.db,{ownerId:'owner',domain:'lab',taskId:operationId,operationId,
    inputVersion:'1',lane:'legacy',occupiesSlot:false,resources,now:at});
  const stop=operationId=>recordExecution(store.db,'owner',operationId,{kind:'stopped',evidenceRef:'positive-fixture-stop',now:at});
  const restart=async()=>{store.close();store=await Storage.open(dbPath);recoverExecutions(store.db,'owner',at);delivery=service();};
  return {root,closeTicket,bump,start,stop,restart,get db(){return store.db;},get delivery(){return delivery;},get calls(){return consumption;}};
}

test('real Git cleanup holds an unknown other use across restart, but reclaims an unrelated repo',async t=>{
  const f=await fixture(t);
  const first=await f.closeTicket('first'), other=await f.closeTicket('other');
  const exactRef=JSON.stringify([git(first.repo,'rev-parse','--path-format=absolute','--git-common-dir'),'refs/heads/'+first.branch]);
  assert.equal(f.start('unconfirmed-ref',[{kind:'git_ref',key:exactRef}]).status,'committed');
  await f.restart(); f.bump();
  assert.equal(executionAttempt(f.db,'owner','unconfirmed-ref').state,'unknown');
  assert.equal(await f.delivery.cleanupWorktrees(),true);
  await access(first.tree);
  assert.match(first.row().worktree_kept,/执行|占用/);
  assert.equal(git(first.tree,'symbolic-ref','--short','HEAD'),first.branch);
  await assert.rejects(access(other.tree),{code:'ENOENT'});
  assert.ok(other.row().worktree_removed_at);
  assert.equal(f.calls,2,'restart and cleanup never redispatch either closed issue');
  assert.equal(f.stop('unconfirmed-ref').status,'recorded');
  f.bump(); await f.delivery.cleanupWorktrees();
  await assert.rejects(access(first.tree),{code:'ENOENT'});
  assert.equal(git(first.repo,'branch','--list',first.branch),'');
});

test('real Git cleanup avoids destructive work when another linked checkout outside the project is active',async t=>{
  const f=await fixture(t);
  const first=await f.closeTicket('first');
  const sibling=join(f.root,'linked-sibling');
  git(first.repo,'worktree','add','-qb','sibling',sibling);
  assert.equal(f.start('sibling-active',[{kind:'write_path',key:sibling}]).status,'committed');
  f.bump(); await f.delivery.cleanupWorktrees();
  await access(first.tree);
  await access(sibling);
  assert.match(first.row().worktree_kept,/执行|占用/);
  assert.equal(f.stop('sibling-active').status,'recorded');
  f.bump(); await f.delivery.cleanupWorktrees();
  await assert.rejects(access(first.tree),{code:'ENOENT'});
  await access(sibling);
});

test('removing one missing checkout must not prune another checkout’s Git registration',async t=>{
  const f=await fixture(t);
  const first=await f.closeTicket('first');
  const sibling=join(f.root,'missing-sibling');
  git(first.repo,'worktree','add','-qb','missing',sibling);
  await rm(first.tree,{recursive:true}); await rm(sibling,{recursive:true});
  f.bump(); await f.delivery.cleanupWorktrees();
  const rows=git(first.repo,'worktree','list','--porcelain');
  assert.ok(rows.includes(sibling),'a different Git registration remains for explicit recovery');
  assert.ok(rows.includes(first.tree),'a missing but still registered checkout is not settled as deleted');
  assert.equal(first.row().worktree_removed_at,null);
});

test('a restarted cleanup lease defers ticket recreation until its original Git work is confirmed stopped',async t=>{
  const f=await fixture(t);
  const first=await f.closeTicket('first');
  const head=git(first.tree,'rev-parse','HEAD');
  const common=git(first.repo,'rev-parse','--path-format=absolute','--git-common-dir');
  assert.equal(f.start('cleanup-intent-before-restart',[{kind:'git_layout_cleanup',key:common},
    {kind:'write_path',key:first.repo}]).status,'committed');
  // Observed crash point: Git removed the checkout, but the daemon has yet to settle its intent. Seal the
  // ticket metadata independently to exercise the reopen allocation rather than the missing-directory error.
  git(first.repo,'worktree','remove',first.tree);
  f.db.prepare('UPDATE engineering_delivery SET worktree_removed_at=1,worktree_branch=?,worktree_head=? WHERE report_id=?')
    .run(first.branch,head,first.ticket.reportId);
  await f.restart(); f.bump();
  assert.equal(f.delivery.revise({reportId:first.ticket.reportId,note:'Continue existing work'}).status,'queued');
  assert.equal(await f.delivery.next(),true);
  await assert.rejects(access(first.tree),{code:'ENOENT'});
  assert.equal(f.calls,1);
  assert.equal(first.row().wait_reason,'execution_resource_busy');
  assert.equal(f.stop('cleanup-intent-before-restart').status,'recorded');
  f.bump(); assert.equal(await f.delivery.next(),true);
  await access(first.tree);
  assert.equal(f.calls,2);
});

test('ignored files such as dependencies and build output do not keep a closed ticket checkout',async t=>{
  const f=await fixture(t);
  const work=await f.closeTicket('first');
  const exclude=git(work.repo,'rev-parse','--path-format=absolute','--git-path','info/exclude');
  await writeFile(exclude,'*.local-notes\n');
  const ignored=join(work.tree,'private.local-notes');
  await writeFile(ignored,'still needed');
  await mkdir(join(work.tree,'node_modules'),{recursive:true});
  await writeFile(exclude,'*.local-notes\nnode_modules/\n');
  await writeFile(join(work.tree,'node_modules','dep.js'),'regenerable');
  f.bump(); await f.delivery.cleanupWorktrees();
  await assert.rejects(access(work.tree),{code:'ENOENT'});
  assert.notEqual(work.row().worktree_removed_at,null);
  assert.equal(work.row().worktree_kept,null);
});

test('shared Git preparations coexist but fence exclusive cleanup only in their own canonical repository',async t=>{
  const f=await fixture(t);
  const first=await f.closeTicket('first'), other=await f.closeTicket('other');
  const common=git(first.repo,'rev-parse','--path-format=absolute','--git-common-dir');
  const otherCommon=git(other.repo,'rev-parse','--path-format=absolute','--git-common-dir');
  const claim=(id,kind,key)=>f.start(id,[{kind,key}]);
  assert.equal(claim('bad','git_layout_prepare','relative/.git').reason,'invalid_execution_resource');
  assert.equal(claim('prepare-a','git_layout_prepare',common).status,'committed');
  assert.equal(claim('prepare-b','git_layout_prepare',common).status,'committed');
  assert.equal(claim('cleanup-a','git_layout_cleanup',common).reason,'execution_resource_busy');
  assert.equal(claim('cleanup-other','git_layout_cleanup',otherCommon).status,'committed');
  await f.restart();
  assert.equal(executionAttempt(f.db,'owner','prepare-a').state,'unknown');
  assert.equal(claim('cleanup-a','git_layout_cleanup',common).reason,'execution_resource_busy');
  assert.equal(f.stop('prepare-a').status,'recorded');
  assert.equal(f.stop('prepare-b').status,'recorded');
  assert.equal(claim('cleanup-a','git_layout_cleanup',common).status,'committed');
  assert.equal(claim('prepare-c','git_layout_prepare',common).reason,'execution_resource_busy');
});

test('cleaning a managed checkout keeps a non-ticket branch but remembers it for reopen',async t=>{
  const f=await fixture(t);
  const work=await f.closeTicket('first');
  git(work.tree,'switch','-qc','local-owner-branch');
  const head=git(work.tree,'rev-parse','HEAD');
  f.bump(); await f.delivery.cleanupWorktrees();
  await assert.rejects(access(work.tree),{code:'ENOENT'});
  assert.equal(work.row().worktree_branch,'local-owner-branch');
  assert.equal(work.row().worktree_head,head);
  assert.equal(git(work.repo,'rev-parse','refs/heads/local-owner-branch'),head);
  // Advance the owner's reference independently before the next round. Git can no longer resume on that ref, but
  // the owner branch must stay unchanged while the ticket safely gets a checkout on its original base.
  git(work.repo,'switch','-q','local-owner-branch');
  await writeFile(join(work.repo,'tracked'),'owner changes');
  git(work.repo,'commit','-qam','owner moves the branch');
  const advanced=git(work.repo,'rev-parse','HEAD');
  git(work.repo,'switch','-q','main');
  f.bump();
  assert.equal(f.delivery.revise({reportId:work.ticket.reportId,note:'Continue checkout'}).status,'queued');
  await f.delivery.next();
  await access(work.tree);
  assert.equal(git(work.repo,'rev-parse','refs/heads/local-owner-branch'),advanced);
  assert.equal(git(work.tree,'rev-parse','HEAD'),head);
});

test('a pre-ledger engineering row with unconfirmed exit still keeps its repository intact',async t=>{
  const f=await fixture(t);
  const work=await f.closeTicket('first');
  const old=await f.delivery.dispatch({projectId:'first',goal:'Old detached work',workspace:'main',
    session:{tool:'codex',mode:'new'},operationId:'prior-legacy-work',backlog:true});
  assert.equal(old.status,'queued');
  f.db.prepare("UPDATE engineering_delivery SET state='blocked',attempt_count=1,exit_confirmed=0 WHERE report_id=?")
    .run(old.reportId);
  f.bump(); await f.delivery.cleanupWorktrees();
  await access(work.tree);
  assert.match(work.row().worktree_kept,/未确认退出的旧执行/);
  f.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1 WHERE report_id=?').run(old.reportId);
  f.bump(); await f.delivery.cleanupWorktrees();
  await assert.rejects(access(work.tree),{code:'ENOENT'});
});
