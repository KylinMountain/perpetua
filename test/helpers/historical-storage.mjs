import {ticketTrashMigration} from '../../dist/core/ticket-trash.js';
import {designWorkMigration,discussionMigration,workshopMigration,workshopReviewMigration} from '../../dist/core/design-work-schema.js';
import assert from 'node:assert/strict';
import {readFile,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {employeeTeamMigration} from '../../dist/core/employee-team-schema.js';
import {deliveryReviewMigration} from '../../dist/core/delivery-review-schema.js';
import {ideaExplorationMigration} from '../../dist/business/lab/idea-exploration-schema.js';
import {secretaryTeamMigration} from '../../dist/core/secretary-team-schema.js';
import {workRequestAssignmentMigration} from '../../dist/core/work-request-assignment-schema.js';
import {engineeringEditorialHandoffWaitMigration} from '../../dist/core/engineering-editorial-handoff.js';
import {executionProtocolMigration} from '../../dist/core/execution-protocol.js';
import {dshReceiptChecksMigration} from '../../dist/core/dsh-receipt-checks.js';
import {pikaMessageMigration,pikaMessageQuoteMigration,pikaProviderReceiptMigration,pikaWebOnlyRelayMigration} from '../../dist/core/pika-message-store.js';
import {pikaDelegationMigration} from '../../dist/core/pika-delegation.js';
import {channelDraftsMigration} from '../../dist/business/editorial/channel-drafts-schema.js';
import {operationsResearchHandoffMigration} from '../../dist/business/editorial/operations-source-schema.js';
import {workspaceRegistryMigration} from '../../dist/core/workspace-registry-schema.js';
import {cancelledPublicationDecisionsMigration,operationsPublicationMigration,uploadReconciliationMigration} from '../../dist/business/editorial/operations-publication-schema.js';

const quote=name=>'"'+name.replaceAll('"','""')+'"';
let definitions;
export async function historicalMigrations() {
  definitions ??= readFile(new URL('../../src/core/storage.ts',import.meta.url),'utf8').then(source=>{
    const expression=/const migrations = (\[[\s\S]*?\n\]);/.exec(source)?.[1];
    assert.ok(expression,'the product migration array is available');
    const values=runInNewContext(expression,{employeeTeamMigration,deliveryReviewMigration,ideaExplorationMigration,
      secretaryTeamMigration,workRequestAssignmentMigration,workspaceRegistryMigration,
      cancelledPublicationDecisionsMigration,operationsPublicationMigration,uploadReconciliationMigration,
      executionProtocolMigration,dshReceiptChecksMigration,pikaMessageMigration,pikaMessageQuoteMigration,pikaProviderReceiptMigration,pikaWebOnlyRelayMigration,pikaDelegationMigration,operationsResearchHandoffMigration,engineeringEditorialHandoffWaitMigration,channelDraftsMigration,designWorkMigration,discussionMigration,workshopMigration,workshopReviewMigration,ticketTrashMigration},{timeout:1000});
    assert.ok(Array.isArray(values) && values.every(value=>typeof value==='string'));
    return Object.freeze(Array.from(values));
  });
  return definitions;
}
export async function currentSchemaVersion(){return (await historicalMigrations()).length;}

/** Actual historical SQL, in its original sequence. A preview can explicitly
 * select a different sequence (e.g. main 1..37,40 was preview 1..38). */
export async function historicalDatabase(path,version,options={}) {
  const migrations=await historicalMigrations();
  const selected=options.migrationVersions ?? Array.from({length:version},(_,i)=>i+1);
  assert.equal(selected.length,version);
  assert.ok(selected.every(value=>Number.isSafeInteger(value) && value>0 && value<=migrations.length));
  const db=new DatabaseSync(path);
  try{
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get().n,0,'historicalDatabase requires an empty file');
    db.exec('PRAGMA foreign_keys=OFF');db.exec('BEGIN');
    for(const [index,actualVersion] of selected.entries()){
      db.exec(migrations[actualVersion-1]);
      const appliedAt=options.appliedAt?.(actualVersion,index+1) ?? 1000+index;
      db.prepare('INSERT INTO schema_migrations(version,applied_at) VALUES (?,?)').run(index+1,appliedAt);
    }
    db.exec('COMMIT');db.exec('PRAGMA foreign_keys=ON');
    return db;
  }catch(error){try{db.exec('ROLLBACK');}catch{}db.close();throw error;}
}

/** Capture before closing a current test database. New tables/columns are not
 * copied into an older schema by rebuildHistoricalDatabase. */
export function captureDatabase(db) {
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='schema_migrations' ORDER BY rowid").all();
  return {migrations:db.prepare('SELECT version,applied_at FROM schema_migrations ORDER BY version').all(),
    tables:names.map(({name})=>({name,columns:db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(row=>row.name),
      rows:db.prepare('SELECT * FROM '+quote(name)).all()}))};
}

/** Reconstruct an old disk schema, then preserve only columns that really
 * existed there. The caller must close its Storage/DatabaseSync first. */
export async function rebuildHistoricalDatabase(path,version,data,options={}) {
  assert.notEqual(path,':memory:','rebuild requires the closed test database path');
  await Promise.all([path,path+'-wal',path+'-shm'].map(file=>rm(file,{force:true})));
  const stamps=new Map(data.migrations.map(row=>[row.version,row.applied_at]));
  const db=await historicalDatabase(path,version,{...options,appliedAt:options.appliedAt ?? (actualVersion=>stamps.get(actualVersion))});
  try{
    const tables=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
    db.exec('PRAGMA foreign_keys=OFF');db.exec('BEGIN');
    for(const source of data.tables){
      if(!tables.has(source.name) || !source.rows.length)continue;
      const historicalColumns=new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(source.name).map(row=>row.name));
      const columns=source.columns.filter(name=>historicalColumns.has(name));
      assert.ok(columns.length,'no shared columns in historical table '+source.name);
      const insert=db.prepare('INSERT INTO '+quote(source.name)+' ('+columns.map(quote).join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
      for(const row of source.rows)insert.run(...columns.map(name=>row[name]));
    }
    db.exec('COMMIT');db.exec('PRAGMA foreign_keys=ON');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[],'rebuilt historical data has valid foreign keys');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    return db;
  }catch(error){try{db.exec('ROLLBACK');}catch{}db.close();throw error;}
}
