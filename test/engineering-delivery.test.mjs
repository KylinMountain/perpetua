import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery } from '../dist/core/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/core/engineering.js';

// The Linux verifier needs a bubblewrap that can create namespaces; CI runners may lack it or restrict user namespaces.
function sandboxUnavailable() {
  if (process.platform === 'darwin') return false;
  if (process.platform !== 'linux') return '当前平台尚无受控验收环境';
  try { execFileSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore' }); return false; }
  catch { return '/usr/bin/bwrap 不存在或无法创建隔离环境'; }
}

test('one approval delivers a tested Git change and verifies it after restart without another model call',
  {skip: sandboxUnavailable()}, async t => {
  const root = await mkdtemp(join(tmpdir(),'perpetua-delivery-check-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo = join(root,'repo');
  await mkdir(repo);
  const git = (...args)=>execFileSync('git',['-C',repo,...args]);
  git('init','-q');
  await writeFile(join(repo,'value.mjs'),'export default 0;');
  await writeFile(join(repo,'value.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import value from './value.mjs'; test('value',()=>assert.equal(value,1));");
  git('add','.');
  git('-c','user.email=t@t','-c','user.name=T','commit','-qm','base');
  const path = join(root,'employee.sqlite');
  let storage = await Storage.open(path);
  t.after(()=>storage.close());
  let calls = 0;
  const open = () => {
    const g = new Governance(storage);
    const delivery = new EngineeringDelivery(storage.db,g,'owner',join(root,'out'),()=>({kind:'codex',bin:'fixture'}),
      undefined, async (_a, prompt, _dir, _signal, receipt) => {
        calls++;
        assert.match(prompt,/failedCheck/);
        receipt('{"type":"turn.completed","usage":{"input_tokens":17,"output_tokens":8}}');
        return JSON.stringify({files:[{path:'value.mjs',text:'export default 1;'}]});
      });
    return {g,delivery,patrol:new EngineeringPatrol(storage.db,g,'owner',{discover:async()=>[],delivery})};
  };
  let {g,delivery,patrol} = open();
  g.command('owner',{version:1,projectId:'demo',type:'CreateProject',commandId:'create',payload:{title:'demo',workspace:repo}});
  storage.db.prepare("UPDATE projects SET state='active' WHERE id='demo'").run();
  g.command('owner',{version:1,projectId:'demo',type:'SetBudget',commandId:'budget',expectedVersion:1,payload:{units:2}});
  assert.ok(await delivery.setup({projectId:'demo',goal:'value must be 1',files:['value.mjs'],check:'value.test.mjs'}));
  const [report] = g.departmentReports('owner',0);
  assert.equal(await delivery.next(),false);
  const version = g.status('owner')[0].version;
  assert.equal(g.command('owner',{version:1,projectId:'demo',expectedVersion:version,commandId:'go',type:'RecordProjectDirective',
    payload:{kind:'choose',sourceReportId:report.reportId,payload:{optionId:'continue'}}}).verdict,'allow');
  assert.ok(patrol.applyAnswers());
  assert.ok(await delivery.next());
  assert.equal(calls,1,JSON.stringify(g.departmentReports('owner',0)));
  storage.close(); storage = await Storage.open(path);
  ({g,delivery,patrol} = open());
  assert.ok(await delivery.next());
  const job = storage.db.prepare('SELECT * FROM engineering_delivery').get();
  assert.equal(job.state,'done',JSON.stringify(g.departmentReports('owner',0)));
  assert.equal(JSON.parse(job.evidence).passed,true);
  assert.equal(await readFile(join(repo,'value.mjs'),'utf8'),'export default 0;');
  assert.equal(await readFile(join(job.directory,'value.mjs'),'utf8'),'export default 1;');
  assert.equal(await delivery.next(),false);
  assert.equal(calls,1);
  assert.equal(JSON.parse(storage.db.prepare('SELECT usage FROM department_calls').get().usage)[0].input_tokens,17);

  // A later commit is not covered by a previously issued decision.
  const scope = {projectId:'demo',goal:'value must be 1',files:['value.mjs'],check:'value.test.mjs'};
  assert.ok(await delivery.setup(scope));
  const newOffer = g.departmentReports('owner',0).at(-1);
  assert.notEqual(report.reportId,newOffer.reportId);
  g.command('owner',{version:1,projectId:'demo',expectedVersion:g.status('owner')[0].version,commandId:'again',
    type:'RecordProjectDirective',payload:{kind:'choose',sourceReportId:newOffer.reportId,payload:{optionId:'continue'}}});
  assert.ok(patrol.applyAnswers());
  await writeFile(join(repo,'README'),'New revision');
  git('add','README'); git('-c','user.email=t@t','-c','user.name=T','commit','-qm','later');
  assert.ok(await delivery.next());
  assert.equal(storage.db.prepare('SELECT state FROM engineering_delivery WHERE report_id=?').get(newOffer.reportId).state,'blocked');
  assert.equal(calls,1);

  // No repeat model request after an interrupted call with no working change.
  await writeFile(join(job.directory,'value.mjs'),'export default 0;');
  storage.db.prepare("UPDATE engineering_delivery SET state='running',project_version=? WHERE report_id=?")
    .run(g.status('owner')[0].version,report.reportId);
  ({g,delivery,patrol} = open());
  assert.ok(await delivery.next());
  assert.equal(storage.db.prepare('SELECT state FROM engineering_delivery WHERE report_id=?').get(report.reportId).state,'blocked');
  assert.equal(calls,1);
});
