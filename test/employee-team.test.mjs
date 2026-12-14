import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'perpetua-team-'));
  const path = join(directory,'employee.sqlite');
  const state = { storage:await Storage.open(path),at:100_000 };
  t.after(async () => { state.storage.close(); await rm(directory,{ recursive:true,force:true }); });
  const now = () => state.at;
  state.team = () => new EmployeeTeam(state.storage.db,'owner',now);
  state.reopen = async () => { state.storage.close(); state.storage = await Storage.open(path); return state.team(); };
  state.project = (projectId,ownerId = 'owner') => {
    const g = new Governance(state.storage,{ now });
    assert.equal(g.command(ownerId,{ version:1,type:'CreateProject',commandId:'create-' + projectId,projectId,
      payload:{ title:projectId,workspace:directory } }).verdict,'allow');
    assert.equal(g.command(ownerId,{ version:1,type:'ActivateCharter',commandId:'activate-' + projectId,projectId,expectedVersion:1,
      payload:{ purpose:'Verify scoped employee behavior',reportIntervalMs:60_000 } }).verdict,'allow');
    return g;
  };
  return state;
}

const saved = employee => ({ id:employee.id,name:employee.name,department:employee.department,
  instructions:employee.instructions,runtime:employee.runtime,expectedVersion:employee.version });
const person = (team,role) => {
  const resolved = team.resolveRecipient({ role });
  assert.equal(resolved.status,'resolved',JSON.stringify(resolved));
  return resolved.employee;
};

test('fresh owners receive ten durable identities and four teams, without a later anonymous employee',async t => {
  const state = await fixture(t);
  const team = state.team();
  const first = team.initializeDefaults();
  assert.equal(first.employees.length,10);
  assert.equal(person(team,'secretary').name,'Pika');
  assert.deepEqual(first.teams.map(value => value.id),['business','engineering','lab','operations']);
  assert.equal(first.teams.find(value => value.id === 'lab').memberIds.length,1);
  assert.equal(person(team,'researcher').name,'阿禾');
  // An untouched default that still carries the old role title is renamed once, without a new version.
  const researcher=person(team,'researcher');
  state.storage.db.prepare("UPDATE employees SET name='研究／探索员' WHERE id=?").run(researcher.id);
  team.initializeDefaults();
  assert.equal(person(team,'researcher').name,'阿禾');
  assert.equal(person(team,'researcher').version,researcher.version,'renaming keeps in-flight guards valid');
  state.project('product');
  assert.equal(team.overview().employees.length,10);
  assert.equal(state.storage.db.prepare('SELECT employee_id FROM responsibilities WHERE project_id=?').get('product').employee_id,
    person(team,'secretary').id);
  const repeated = (await state.reopen()).initializeDefaults();
  assert.deepEqual(repeated.employees,first.employees);
  assert.deepEqual(repeated.teams,first.teams);
  const other = new EmployeeTeam(state.storage.db,'another',() => state.at);
  assert.equal(other.initializeDefaults().employees.length,10);
  assert.equal(other.employee(first.employees[0].id),undefined);
});

test('initialization preserves historical identity, explicit role claims, names, instructions and disabled choices across restart',async t => {
  const state = await fixture(t);
  state.storage.db.prepare(`INSERT INTO employees(owner_id,id,created_at,is_default,name,department,instructions,preferred_runtime)
    VALUES ('owner','legacy',1,1,'旧负责人','engineering','不要覆盖旧指令','claude')`).run();
  state.project('existing');
  let team = state.team();
  const editor = team.save({ name:'阿禾',department:'operations',role:'editor',instructions:'保留原有风格',runtime:'claude' });
  const secretary = team.save({ name:'阿宁',department:'secretary',role:'secretary',instructions:'保留原有称呼',runtime:null });
  const initialized = team.initializeDefaults();
  assert.equal(initialized.employees.length,11,'the unnamed-role historical owner is kept in addition to ten explicit roles');
  assert.equal(team.employee('legacy').role,null);
  assert.deepEqual(team.employee('legacy').roles,[]);
  assert.equal(person(team,'editor').id,editor,'reuse only an explicitly assigned role');
  assert.equal(person(team,'secretary').id,secretary);
  assert.equal(person(team,'secretary').name,'阿宁');
  assert.equal(state.storage.db.prepare('SELECT employee_id FROM responsibilities WHERE project_id=?').get('existing').employee_id,'legacy');
  const engineer = person(team,'engineer');
  assert.ok(team.save({ ...saved(engineer),name:'小林',instructions:'先看失败样例',runtime:'codex' }));
  const qa = person(team,'qa');
  assert.equal(team.setStatus({ employeeId:qa.id,status:'suspended',expectedVersion:qa.version }).status,'updated');
  assert.ok(team.setRoleDefault({ role:'reviewer',employeeId:null,enabled:false }));
  const intake = person(team,'editor');
  assert.ok(team.setTeamDefault({ teamId:'operations',employeeId:intake.id }));
  const before = team.overview();
  team = await state.reopen();
  assert.deepEqual(team.initializeDefaults(),before);
  assert.equal(team.resolveRecipient({ role:'qa' }).reason,'employee_suspended');
  assert.equal(team.resolveRecipient({ role:'reviewer' }).reason,'role_disabled');
  assert.equal(team.resolveRecipient({ teamId:'operations' }).employeeId,editor);
  assert.ok(team.save({ id:'legacy',name:'旧负责人',department:'engineering',instructions:'明确更新但未认领岗位',runtime:'claude' }));
  assert.equal(team.employee('legacy').role,null,'editing metadata is not an inferred role claim');
});

test('recipient routing respects owner, team, role, chosen defaults and independent verifier identities without creating authority',async t => {
  const state = await fixture(t);
  const team = state.team();
  team.initializeDefaults();
  const engineer = person(team,'engineer');
  const qa = person(team,'qa');
  assert.equal(team.resolveRecipient({ teamId:'engineering' }).employeeId,engineer.id);
  assert.equal(team.resolveRecipient({ teamId:'engineering',role:'qa' }).employeeId,qa.id);
  assert.equal(team.resolveRecipient({ employeeId:engineer.id,role:'qa' }).reason,'employee_role_mismatch');
  assert.equal(team.resolveRecipient({ teamId:'lab',role:'qa' }).reason,'role_department_mismatch');
  assert.equal(team.resolveRecipient({ employeeId:qa.id,role:'qa',excludeEmployeeIds:[qa.id] }).reason,'independent_employee_required');
  assert.ok(team.save({ ...saved(engineer),roles:['engineer','qa'] }));
  assert.ok(team.setRoleDefault({ role:'qa',employeeId:engineer.id }));
  assert.equal(team.resolveRecipient({ role:'qa',excludeEmployeeIds:[engineer.id] }).employeeId,qa.id);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM projects').get().n,0);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM mandates').get().n,0,'a role selection grants no mandate');
  assert.equal(new EmployeeTeam(state.storage.db,'other').resolveRecipient({ employeeId:engineer.id }).reason,'employee_not_found');
  const updated = team.employee(engineer.id);
  assert.equal(team.save({ ...saved(updated),expectedVersion:updated.version - 1,name:'stale' }),null);
  assert.equal(team.employee(engineer.id).name,engineer.name);
});

test('ambiguous explicit role assignments are preserved for Owner resolution rather than inventing another default',async t => {
  const state = await fixture(t);
  const team = state.team();
  const first = team.save({ name:'甲',department:'engineering',role:'engineer',runtime:null,instructions:'' });
  const second = team.save({ name:'乙',department:'engineering',role:'engineer',runtime:null,instructions:'' });
  const data = team.initializeDefaults();
  assert.equal(data.employees.filter(value => value.role === 'engineer').length,2);
  assert.equal(team.resolveRecipient({ role:'engineer' }).status,'denied');
  assert.ok(team.setRoleDefault({ role:'engineer',employeeId:second }));
  assert.ok(team.setTeamDefault({ teamId:'engineering',employeeId:first }));
  team.initializeDefaults();
  assert.equal(team.resolveRecipient({ role:'engineer' }).employeeId,second);
  assert.equal(team.resolveRecipient({ teamId:'engineering' }).employeeId,first);
  assert.equal(team.resolveRecipient({ teamId:'engineering',role:'engineer' }).employeeId,first,'team intake takes precedence for its explicit role');
});

test('retirement first stops new work and retains live responsibilities until their safe handoff',async t => {
  const state = await fixture(t);
  const team = state.team();
  team.initializeDefaults();
  state.project('ongoing');
  const secretary = person(team,'secretary');
  const frozen = team.snapshot(secretary.id,'codex','ongoing');
  const result = team.setStatus({ employeeId:secretary.id,status:'retired',expectedVersion:secretary.version });
  assert.equal(result.status,'pending');
  assert.equal(result.employee.status,'suspended');
  assert.ok(result.pending.some(value => value.kind === 'responsibility' && value.id === 'ongoing'));
  assert.equal(team.resolveRecipient({ employeeId:secretary.id }).reason,'employee_suspended');
  assert.equal(frozen.status,'active','frozen historical execution identity is not rewritten');
  assert.equal(state.storage.db.prepare('SELECT employee_id FROM responsibilities WHERE project_id=?').get('ongoing').employee_id,secretary.id);
  assert.equal(team.setStatus({ employeeId:secretary.id,status:'active',expectedVersion:secretary.version }).reason,'employee_version_conflict');
  const researcher = person(team,'researcher');
  const retired = team.setStatus({ employeeId:researcher.id,status:'retired',expectedVersion:researcher.version });
  assert.equal(retired.status,'updated');
  assert.equal(team.resolveRecipient({ teamId:'lab' }).reason,'employee_retired');
  team.initializeDefaults();
  assert.equal(team.overview().employees.length,10,'a retired default is not resurrected or silently replaced');
  assert.equal(team.setStatus({ employeeId:researcher.id,status:'active',expectedVersion:retired.employee.version }).reason,'employee_retired');
});

test('employee memory survives restart and backend changes while scopes, supersession, expiry and withdrawal constrain context',async t => {
  const state = await fixture(t);
  let team = state.team();
  team.initializeDefaults();
  state.project('product'); state.project('private'); state.project('foreign','another');
  const qa = person(team,'qa');
  const editor = person(team,'editor');
  const base = { employeeId:qa.id,sourceRef:'test:export-failure',sourceDigest:'a'.repeat(64),validUntil:state.at + 5000 };
  assert.equal(team.memories.record({ ...base,memoryId:'method',text:'先查嵌套表格',projectId:'product' }).status,'recorded');
  assert.equal(team.memories.record({ ...base,memoryId:'private',text:'另一个项目的私有样例',projectId:'private' }).status,'recorded');
  assert.equal(team.memories.record({ ...base,memoryId:'habit',text:'逐项说明未覆盖场景' }).status,'recorded');
  assert.equal(team.memories.record({ ...base,memoryId:'foreign',text:'跨Owner数据',projectId:'foreign' }).reason,'project_not_found');
  assert.equal(team.memories.record({ ...base,memoryId:'method',text:'先查嵌套表格',projectId:'product' }).status,'duplicate');
  assert.equal(team.memories.record({ ...base,memoryId:'method',text:'换成新内容',projectId:'product' }).reason,'memory_id_conflict');
  assert.deepEqual(team.memories.recall(qa.id,'product').map(value => value.memoryId),['habit','method']);
  assert.deepEqual(team.memories.recall(qa.id).map(value => value.memoryId),['habit']);
  assert.deepEqual(team.memories.recall(editor.id,'product'),[]);
  assert.equal(team.memories.record({ ...base,memoryId:'bad-scope',text:'把私有样例晋升通用',supersedesId:'private' }).reason,'memory_predecessor_unavailable');
  assert.equal(team.memories.record({ ...base,memoryId:'corrected',text:'嵌套表格先查列数',projectId:'product',supersedesId:'method' }).status,'recorded');
  assert.deepEqual(team.memories.recall(qa.id,'product').map(value => value.memoryId),['corrected','habit']);
  assert.ok(team.save({ ...saved(qa),runtime:'claude' }));
  team = await state.reopen();
  const restored = team.snapshot(qa.id,'codex','product');
  assert.equal(restored.runtime,'claude');
  assert.deepEqual(restored.memories.map(value => value.memoryId),['corrected','habit']);
  assert.ok(team.memories.withdraw({ employeeId:qa.id,memoryId:'corrected',expectedVersion:1 }));
  assert.equal(team.memories.withdraw({ employeeId:qa.id,memoryId:'habit',expectedVersion:99 }),false);
  assert.deepEqual(team.snapshot(qa.id,'codex','product').memories.map(value => value.memoryId),['habit']);
  const withdrawn = team.memories.history(qa.id).find(value => value.memoryId === 'corrected');
  assert.equal(withdrawn.text,null);
  assert.equal(withdrawn.state,'withdrawn');
  assert.equal(team.memories.history(qa.id).find(value => value.memoryId === 'method').state,'superseded','withdrawal does not revive replaced knowledge');
  state.at += 5001;
  assert.deepEqual(team.memories.recall(qa.id,'product'),[]);
  assert.equal(new EmployeeTeam(state.storage.db,'another',() => state.at).memories.history(qa.id).length,0);
});
