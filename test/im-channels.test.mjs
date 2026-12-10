import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setImmediate as eventTurn } from 'node:timers/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLarkAdapter } from '@larksuite/vercel-chat-adapter';
import { ImChannels, feishuDirectMessage, feishuMarkdownPost, postFeishuOnce, secretaryImage, sendFeishuMessage } from '../dist/core/im-channels.js';
import { Storage } from '../dist/core/storage.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Governance } from '../dist/core/governance.js';
import { produceSecretaryBriefs } from '../dist/core/secretary.js';
import { PikaMessageStore, scopedMessageId, messageFingerprint } from '../dist/core/pika-message-store.js';
import { PikaDelegationStore } from '../dist/core/pika-delegation.js';
import { recordDepartmentReport } from '../dist/core/secretary.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()); };

async function setup() {
  const storage = await Storage.open(':memory:');
  storage.db.exec('PRAGMA foreign_keys=OFF');
  const folder = await mkdtemp(join(tmpdir(), 'perpetua-im-'));
  const path = join(folder, 'channels.json');
  let time = 1_000;
  const said = [], sent = [], sentImages = [], sentThreads = [], connections = [];
  let failSend = false, failConnect = 0, attempts = 0, receive, finishRegistration;
  const message = (id, origin, state, answeredAt, reply = `回复 ${id}`, sourceOverride = undefined) => {
    let canonical = id;
    if (id.startsWith('feishu-') && origin==='owner') {
      const eventId=id.slice(7);
      const arrived=said.find(item=>item.source.eventId===eventId)?.source;
      const settings=JSON.parse(readFileSync(path,'utf8')).feishu;
      const scope=sourceOverride ?? arrived ?? {channel:'feishu',account:settings.ownerOpenId,
        binding:createHash('sha256').update(JSON.stringify([settings.domain,settings.appId,settings.ownerOpenId,
          settings.bindingId ?? settings.boundAt])).digest('hex'),thread:'owner-dm',eventId};
      canonical=scopedMessageId(scope);
      assert.equal(new PikaMessageStore(storage.db).bindInbox('owner',scope,canonical,messageFingerprint('问',[]),answeredAt-1),true);
    }
    storage.db.prepare(`INSERT INTO secretary_messages(owner_id,id,created_at,text,state,reply,answered_at,origin)
      VALUES ('owner',?,?,?,?,?,?,?)`).run(canonical, answeredAt-1, '问', state, reply, answeredAt, origin);
    return canonical;
  };
  const brief = (sequence, kind, state, {createdAt=time,summary=`第 ${sequence} 条`}={}) => {
    if (kind !== 'immediate') {
      storage.db.prepare(`INSERT OR IGNORE INTO projects(owner_id,id,title,workspace,steward_id,state,version,priority,created_at,updated_at)
        VALUES ('owner','brief-fixture','Brief Fixture','/fixture','person1','active',1,1,0,0)`).run();
      const reportId=`brief-${sequence}`;
      const report=storage.db.prepare(`INSERT INTO department_reports(owner_id,project_id,report_id,department,fact_key,fact_digest,received_at,body)
        VALUES ('owner','brief-fixture',?,'engineering',?,?,?,?) RETURNING sequence`).get(reportId,reportId,reportId,createdAt,
        JSON.stringify({reportId,projectId:'brief-fixture',department:'engineering',kind:'result',summary}));
      storage.db.prepare(`INSERT INTO secretary_feed(sequence,owner_id,kind,created_at,body) VALUES (?,'owner',?,?,?)`)
        .run(sequence,kind,createdAt,JSON.stringify([report.sequence]));
    }
    if (state) storage.db.prepare(`INSERT INTO secretary_notification_deliveries
      (owner_id,feed_sequence,kind,feed_created_at,state,title,body,created_at,updated_at) VALUES ('owner',?,?,?,?,?,?,0,0)`)
      .run(sequence,kind,createdAt,state,'Desktop only',`第 ${sequence} 条`);
  };
  const make = (overrides = {}) => new ImChannels(storage.db, 'owner', {
    path, now: () => time, log: () => undefined, connectRetryMs: [10],
    say: (text, id, images, source) => { said.push({ text, id, images, source }); return id; },
    qrSvg: async url => `<svg>${url}</svg>`,
    registerFeishu: ({ onQRCode }) => new Promise((resolve, reject) => {
      onQRCode('https://open.feishu.cn/scan/abc', 600);
      finishRegistration = result => result instanceof Error ? reject(result) : resolve(result);
    }),
    connectFeishu: async (credentials, onMessage) => {
      attempts++;
      if (failConnect > 0) { failConnect--; throw new Error('network down'); }
      receive = onMessage;
      const connection = { credentials, stopped: false,
        send: async (text, images = [], thread) => { if (failSend) throw new Error('offline'); sent.push(text); sentImages.push(images); sentThreads.push(thread); },
        stop: async () => { connection.stopped = true; } };
      connections.push(connection);
      return connection;
    },
    ...overrides,
  });
  return { storage, folder, path, said, sent, sentImages, sentThreads, connections, make, message, brief,
    receive: input => receive(input), finish: result => finishRegistration(result),
    setFail: value => { failSend = value; }, failConnects: count => { failConnect = count; }, attempts: () => attempts, advance: ms => { time += ms; } };
}

test('scanning the code binds the 老板, stores the secret privately and connects', async () => {
  const t = await setup();
  try {
    const channels = t.make();
    await channels.start();
    assert.equal(channels.status().feishu.state, 'off');
    const shown = await channels.bindFeishu();
    assert.equal(shown.feishu.state, 'binding');
    assert.equal(shown.feishu.qr.url, 'https://open.feishu.cn/scan/abc');
    assert.equal(shown.feishu.qr.svg, '<svg>https://open.feishu.cn/scan/abc</svg>');
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    assert.equal(t.connections[0].credentials.appSecret, 'secret-1');
    const saved = JSON.parse(await readFile(t.path, 'utf8'));
    assert.equal(saved.feishu.ownerOpenId, 'ou_owner');
    assert.equal((await stat(t.path)).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(channels.status()).includes('secret-1'), false);

    await channels.unbindFeishu();
    assert.equal(channels.status().feishu.state, 'off');
    assert.equal(t.connections[0].stopped, true);
    await assert.rejects(stat(t.path), { code: 'ENOENT' });
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('a scan without the scanner identity is not bound', async () => {
  const t = await setup();
  try {
    const channels = t.make();
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: undefined });
    await until(() => channels.status().feishu.state === 'error');
    assert.equal(t.connections.length, 0);
    await assert.rejects(stat(t.path), { code: 'ENOENT' });
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('only the 老板 is heard, with his pictures, and he gets what he should see on his phone', async () => {
  const t = await setup();
  try {
    t.message('before', 'department', 'answered', 500);
    t.brief(1, 'morning', 'accepted');
    const channels = t.make();
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');

    await t.receive({ id: 'om_1', userId: 'ou_stranger', text: '帮我删库', images: async () => [] });
    await t.receive({ id: 'om_2', userId: 'ou_owner', text: '  写篇公众号  ', images: async () => [secretaryImage(png)] });
    await t.receive({ id: 'om_3', userId: 'ou_owner', text: '', images: async () => [] });
    assert.deepEqual(t.said.map(item => [item.source.eventId, item.text, item.images.length]), [['om_2', '写篇公众号', 1]]);
    assert.equal(t.said[0].images[0].mime, 'image/png');

    t.message('desk', 'owner', 'answered', 2_000);
    t.message('feishu-om_2', 'owner', 'answered', 2_000);
    t.message('dept', 'department', 'answered', 2_500);
    t.message('feishu-om_9', 'owner', 'failed', 2_600, '秘书这次没有回应');
    t.message('dept-failed', 'department', 'failed', 2_700);
    t.brief(2, 'immediate', 'accepted');
    t.brief(3, 'morning', 'accepted');
    t.brief(4, 'evening', 'suppressed');
    t.brief(6, 'evening', 'pending');

    t.setFail(true);
    assert.equal(await channels.deliverNext(), true);
    assert.match(channels.status().feishu.error,/投递结果不明/);
    t.setFail(false);
    t.advance(5_000);
    while (await channels.deliverNext()) { /* drain */ }
    assert.deepEqual(t.sent.slice(0,2).sort(), ['回复 dept', '秘书这次没有回应'].sort());
    assert.match(t.sent[2], /^秘书早报[\s\S]*第 3 条/);
    assert.match(t.sent[3], /^秘书日报[\s\S]*第 4 条/, 'the desktop suppression does not suppress Feishu');
    assert.match(t.sent[4], /^秘书日报[\s\S]*第 6 条/, 'Feishu can send before the desktop');

    // After a restart delivery resumes where it stopped.
    await channels.stop();
    t.message('dept-2', 'department', 'answered', 3_000);
    const again = t.make();
    await again.start();
    await until(() => again.status().feishu.state === 'online');
    while (await again.deliverNext()) { /* drain */ }
    assert.deepEqual(t.sent.slice(5), ['回复 dept-2']);

    t.brief(7, 'morning', null);
    assert.equal(await again.deliverNext(), true, 'a durable brief needs no desktop row');
    assert.match(t.sent[6], /^秘书早报[\s\S]*第 7 条/);
    t.storage.db.prepare(`UPDATE secretary_notification_deliveries SET state='accepted' WHERE feed_sequence=6`).run();
    assert.equal(await again.deliverNext(), false, 'later desktop acceptance does not cause a new send');
    await again.stop();
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('Feishu retains every delivered brief across a burst and restart, including an older eligible ID', async () => {
  const t = await setup();
  const channels = t.make();
  const restarted = t.make();
  try {
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    // More than both the old 20-receipt eviction and the old 50-entry parse limit.
    for (let sequence = 2; sequence <= 52; sequence++) t.brief(sequence, 'morning', 'accepted');
    for (let sequence = 2; sequence <= 52; sequence++) {
      assert.equal(await channels.deliverNext(), true);
      assert.match(t.sent.at(-1), new RegExp('第 ' + sequence + ' 条'));
    }
    assert.equal(await channels.deliverNext(), false, 'the next poll cannot cycle to a sent brief');
    await channels.stop();
    await restarted.start();
    await until(() => restarted.status().feishu.state === 'online');
    assert.equal(await restarted.deliverNext(), false, 'all delivery receipts survived restart');
    t.brief(1, 'morning', 'unknown');
    assert.equal(await restarted.deliverNext(), true);
    assert.match(t.sent.at(-1), /第 1 条/);
    assert.equal(await restarted.deliverNext(), false);
    assert.equal(t.sent.length, 52);
  } finally {
    await channels.stop(); await restarted.stop();
    t.storage.close(); await rm(t.folder, { recursive: true, force: true });
  }
});


test('Feishu briefs use current feed reports, independent of desktop and confined to the current binding', async () => {
  const t = await setup(), channels = t.make();
  const bind = async () => {
    await channels.bindFeishu();
    t.finish({ appId: 'same-app', appSecret: 'fixture', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
  };
  try {
    t.brief(1, 'morning', null); // No desktop cursor exists to tell a fresh binding about this older event.
    await bind();
    t.brief(2, 'morning', 'accepted');
    t.storage.db.prepare("UPDATE department_reports SET superseded_at=1000 WHERE report_id='brief-2'").run();
    t.brief(3, 'morning', 'failed', { summary: '原始结果 ![图见工作台](/private/fixture/example.png)' });
    assert.equal(await channels.deliverNext(), true);
    assert.equal(await channels.deliverNext(), false);
    assert.equal(t.sent.length,1);
    assert.match(t.sent[0], /原始结果 图见工作台/);
    assert.doesNotMatch(t.sent[0], /private|图片没发出去|Desktop only/);
    assert.deepEqual(t.sentImages[0],[]);

    t.brief(4, 'evening', null); // Pending on the old binding, on the same wall-clock tick.
    await channels.unbindFeishu();
    await bind();
    t.brief(5, 'evening', 'unknown');
    assert.equal(await channels.deliverNext(), true);
    assert.equal(await channels.deliverNext(), false);
    assert.equal(t.sent.length,2);
    assert.match(t.sent[1], /第 5 条/);
    assert.deepEqual(t.storage.db.prepare("SELECT fact_id FROM pika_channel_deliveries WHERE kind='brief' ORDER BY fact_id").all()
      .map(row=>row.fact_id),['3','5']);
  } finally { await channels.stop(); t.storage.close(); await rm(t.folder, { recursive:true, force:true }); }
});

test('Feishu digest tells the owner which Lab checks settled and drops their intermediate states', async () => {
  const t = await setup(), channels = t.make(), db = t.storage.db;
  try {
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    const at = Date.UTC(2026,11,9,21);
    t.advance(at+5*60000-1000);
    t.brief(1, 'evening', null, { summary:'研发有交付',createdAt:at });
    db.exec(`UPDATE projects SET title='【验收】实验室' WHERE id='brief-fixture';
      INSERT INTO ideas(owner_id,id,proposed_project_id,text,version,created_at,state)
        VALUES ('owner','test-idea','brief-fixture','验收',1,0,'triaged'),
               ('owner','completed-idea','brief-fixture','验证提醒',1,0,'discarded'),
               ('owner','later-idea','brief-fixture','晚报之后的研究',1,0,'proposed');`);
    const run = db.prepare(`INSERT INTO idea_explorations(id,owner_id,idea_id,project_id,employee_id,goal_id,commitment_id,work_request_id,
      idea_version,version,question,criteria,spec,spec_digest,employee_snapshot,charter_revision,responsibility_generation,policy_version,
      max_units,max_attempts,deadline,review_at,created_at,evidence_generation,stopped_at,stop_reason,finished_at,wait_reason)
      VALUES (?,'owner',?,'brief-fixture','e','g','c','w',1,1,?,'criteria','{}','s','{}',1,1,1,1,1,1000,1000,0,0,?,?,?,?)`);
    run.run('test-run','test-idea','区分收到请求和核验完成',at,'deadline',null,'deadline');
    run.run('completed-run','completed-idea','比较 24 小时和 72 小时提醒',null,null,at,null);
    run.run('later-run','later-idea','晚报之后才完成的研究',null,null,at+5*60000,null);
    run.run('stopping-run','test-idea','检查另一种执行回执',at,'deadline',null,'deadline');
    db.exec(`INSERT INTO dispatches(id,owner_id,project_id,task_id,attempt,operation_id,state)
        VALUES ('unknown','owner','brief-fixture','t',1,'o','unknown');
      INSERT INTO idea_exploration_attempts(id,owner_id,idea_id,exploration_id,task_id,dispatch_id,employee_id,stage,generation,attempt)
        VALUES ('a','owner','test-idea','stopping-run','t','unknown','e','research',1,1);`);
    db.exec(`INSERT INTO projects(owner_id,id,title,workspace,steward_id,state,version,priority,created_at,updated_at)
        VALUES ('owner','real-lab','实验室','/fixture','person2','active',1,1,0,0);
      INSERT INTO ideas(owner_id,id,proposed_project_id,text,version,created_at,state,latest_report_id)
        VALUES ('owner','real-idea','real-lab','真实研究',1,0,'proposed','real-result');`);
    run.run('real-run','real-idea','分析待重试队列',null,null,at,null);
    db.exec(`UPDATE idea_explorations SET project_id='real-lab' WHERE id='real-run';
      INSERT INTO idea_reports(id,owner_id,idea_id,exploration_id,attempt_id,revision,idea_version,employee_id,digest,body,created_at)
        VALUES ('real-result','owner','real-idea','real-run','r',1,1,'e','d','{"summary":"建议先处理可恢复的作业"}',1000);`);
    const insert = db.prepare(`INSERT INTO department_reports(owner_id,project_id,report_id,department,fact_key,fact_digest,received_at,body)
      VALUES ('owner',?,?,?,?,?,1000,?) RETURNING sequence`);
    const emit = (id, causationId, summary, kind = 'blocked', department = 'lab', projectId = 'brief-fixture') =>
      insert.get(projectId,id,department,id,id,JSON.stringify({reportId:id,projectId,department,kind,causationId,summary})).sequence;
    for (let i=0;i<50;i++) emit('risk-'+i, 'unrelated', '风险汇报 '+i, 'risk','engineering');
    emit('idea-report-event-old','test-run','探索等待：execution_unknown；已有证据与原工单保留。');
    emit('idea-report-event-stop','test-run','探索已停止：deadline。');
    emit('idea-report-event-late','completed-run','探索等待：execution_unknown；已有证据与原工单保留。');
    emit('idea-report-event-stop-unknown','stopping-run','探索已停止：deadline。');
    emit('idea-report-event-real','real-run','研究有结论了，等你定。','review','lab','real-lab');
    emit('idea-report-event-later','later-run','探索等待：execution_unknown。');
    db.exec(`UPDATE secretary_feed SET kind='morning',local_day='2026-12-09',body='[]' WHERE sequence=1;
      INSERT INTO owner_attention_policies(owner_id,interval_ms,time_zone,quiet_start,quiet_end,daily_limit,max_decisions,next_at)
      VALUES ('owner',60000,'UTC',0,1,3,50,0);`);
    db.prepare('UPDATE department_reports SET received_at=?').run(at);
    assert.equal(produceSecretaryBriefs(db,at+5*60000),true);
    assert.equal(await channels.deliverNext(),true);
    const digest = t.sent[0];
    assert.match(digest,/54 条汇报，1 件要你定/);
    assert.match(digest,/【验收】区分收到请求和核验完成：到期停止，未完成；无需你处理/);
    assert.match(digest,/【验收】比较 24 小时和 72 小时提醒：已完成，工单已关闭；无需你处理/);
    assert.match(digest,/检查另一种执行回执：到期停止，未完成；执行仍待核对，无需你处理/);
    assert.match(digest,/【研究】分析待重试队列：已有研究结论；请在实验室决定下一步。结论：建议先处理可恢复的作业/);
    assert.equal(digest.match(/区分收到请求和核验完成/g).length,1);
    assert.doesNotMatch(digest,/deadline|execution_unknown|晚报之后才完成/);
    assert.match(digest,/另有 42 条见工作台/);
    assert.equal(await channels.deliverNext(),false);
  } finally { await channels.stop(); t.storage.close(); await rm(t.folder,{recursive:true,force:true}); }
});

test('Feishu sends no brief during quiet hours or from a pre-bind feed on old saved settings',async()=>{
  const t=await setup(),channels=t.make();
  const db=t.storage.db;
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',ownerOpenId:'ou_owner',domain:'feishu',
      boundAt:120000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    db.prepare(`INSERT INTO owner_attention_policies(owner_id,interval_ms,time_zone,quiet_start,quiet_end,daily_limit,max_decisions,next_at)
      VALUES ('owner',60000,'UTC',2,3,3,5,0)`).run();
    t.advance(119_000);
    t.brief(1,'morning',null,{createdAt:119_500}); // Outside quiet hours, but before this old saved binding.
    t.brief(2,'morning',null); // Recorded during quiet hours before today's policy settled.
    await channels.start();
    assert.equal(await channels.deliverNext(),false);
    t.advance(60_000);
    t.brief(3,'morning',null);
    assert.equal(await channels.deliverNext(),true);
    assert.equal(await channels.deliverNext(),false);
    assert.equal(t.sent.length,1);
    assert.match(t.sent[0],/第 3 条/);
  } finally { await channels.stop(); t.storage.close(); await rm(t.folder,{recursive:true,force:true}); }
});

test('Feishu never resends when API acceptance was followed by a SQLite outage', async () => {
  const t = await setup();
  const channels = t.make();
  const restarted = t.make();
  try {
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    t.brief(1, 'morning', 'accepted');
    t.brief(2, 'evening', 'accepted');
    t.storage.db.exec(`CREATE TEMP TRIGGER fail_accept BEFORE UPDATE ON pika_channel_deliveries WHEN NEW.state='accepted'
      BEGIN SELECT RAISE(ABORT,'fixture: acknowledgement not written'); END`);
    assert.deepEqual(await Promise.all([channels.deliverNext(), channels.deliverNext()]), [false, false]);
    assert.equal(t.sent.length, 1, 'overlapping calls send only once');
    assert.match(t.sent[0], /^秘书早报[\s\S]*第 1 条/);
    t.storage.db.exec('DROP TRIGGER fail_accept');
    t.advance(10 * 60_000);
    assert.equal(await channels.deliverNext(), true, 'another fact proceeds without replaying an unsettled fact');
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1], /^秘书日报[\s\S]*第 2 条/);
    assert.deepEqual(t.storage.db.prepare("SELECT state FROM pika_channel_deliveries ORDER BY fact_id").all().map(x=>x.state),['unknown','accepted']);
    await channels.stop();
    await restarted.start();
    await until(() => restarted.status().feishu.state === 'online');
    assert.equal(await restarted.deliverNext(), false);
  } finally {
    await channels.stop(); await restarted.stop();
    t.storage.close(); await rm(t.folder, { recursive: true, force: true });
  }
});

test('a connection that fails at start-up is retried until it comes up', async () => {
  const t = await setup();
  try {
    const channels = t.make();
    await channels.bindFeishu();
    t.failConnects(2);
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    assert.equal(t.connections.length, 1);

    // Unbinding while a retry waits stops the retries.
    await channels.stop();
    t.failConnects(1_000);
    const again = t.make();
    await again.start();
    await until(() => again.status().feishu.state === 'error');
    await again.unbindFeishu();
    const tried = t.attempts();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(again.status().feishu.state, 'off');
    assert.equal(t.attempts(), tried);
    assert.equal(t.connections.length, 1);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('cancelling while the scan result is being saved leaves nothing bound', async () => {
  const t = await setup();
  try {
    const channels = t.make();
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    // Catch the moment the credentials are being written, before the connection starts.
    while (!channels.settings.feishu) await new Promise(resolve => setImmediate(resolve));
    assert.equal(t.connections.length, 0);
    await channels.unbindFeishu();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(channels.status().feishu.state, 'off');
    assert.equal(t.connections.length, 0);
    await assert.rejects(stat(t.path), { code: 'ENOENT' });
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('an app he created himself is bound to whoever sends the pairing code', async () => {
  const t = await setup();
  try {
    t.message('old', 'department', 'answered', 500);
    const channels = t.make();
    await channels.start();
    const shown = await channels.pairFeishu({ appId: ' cli_own ', appSecret: 'own-secret' });
    assert.equal(shown.feishu.state, 'pairing');
    const code = shown.feishu.pairing.code;
    assert.match(code, /^\d{6}$/);
    assert.equal(t.connections[0].credentials.appId, 'cli_own');
    await assert.rejects(stat(t.path), { code: 'ENOENT' }, 'nothing is stored before pairing');

    // Nothing reaches the secretary while pairing, a wrong code binds no one, and nothing is sent.
    await t.receive({ id: 'om_1', userId: 'ou_stranger', text: '000000' === code ? '111111' : '000000', images: async () => [] });
    await t.receive({ id: 'om_2', userId: 'ou_owner', text: '帮我写篇文章', images: async () => [] });
    assert.equal(channels.status().feishu.state, 'pairing');
    assert.equal(await channels.deliverNext(), false);
    assert.deepEqual([t.said.length, t.sent.length], [0, 0]);

    await t.receive({ id: 'om_3', userId: 'ou_owner', text: ` ${code} `, images: async () => [] });
    await until(() => channels.status().feishu.state === 'online');
    assert.equal(t.connections[0].stopped, true, 'the pairing connection is replaced');
    assert.equal(t.connections[1].credentials.ownerOpenId, 'ou_owner');
    assert.deepEqual(t.sent, ['已绑定，之后在这里直接跟秘书说话。']);
    const saved = JSON.parse(await readFile(t.path, 'utf8'));
    assert.deepEqual([saved.feishu.appId, saved.feishu.appSecret, saved.feishu.ownerOpenId], ['cli_own', 'own-secret', 'ou_owner']);
    assert.equal((await stat(t.path)).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(channels.status()).includes('own-secret'), false);

    await t.receive({ id: 'om_4', userId: 'ou_owner', text: '你好', images: async () => [] });
    assert.deepEqual(t.said.map(item => item.text), ['你好']);
    await channels.stop();
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('a pairing code past ten minutes binds no one, and cancelling stops the connection', async () => {
  const t = await setup();
  try {
    const channels = t.make();
    const { feishu } = await channels.pairFeishu({ appId: 'cli_own', appSecret: 'own-secret' });
    t.advance(10 * 60_000 + 1);
    await t.receive({ id: 'om_1', userId: 'ou_owner', text: feishu.pairing.code, images: async () => [] });
    assert.equal(channels.status().feishu.state, 'pairing');
    await channels.unbindFeishu();
    assert.equal(channels.status().feishu.state, 'off');
    assert.equal(t.connections[0].stopped, true);
    await assert.rejects(stat(t.path), { code: 'ENOENT' });

    t.failConnects(1);
    const failed = await channels.pairFeishu({ appId: 'cli_bad', appSecret: 'wrong' });
    assert.equal(failed.feishu.state, 'error');
    assert.match(failed.feishu.error, /连不上这个应用/);
    await assert.rejects(channels.pairFeishu({ appId: '', appSecret: 'x' }), { name: 'ZodError' });
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('only known picture types within the size limit are passed on', () => {
  assert.equal(secretaryImage(png).mime, 'image/png');
  assert.equal(secretaryImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).mime, 'image/jpeg');
  assert.equal(secretaryImage(Buffer.from('<svg/>')), undefined);
  assert.equal(secretaryImage(Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)])), undefined);
});

test('a reply that names a picture sends it as an image, and a plain reply stays text', async () => {
  const t = await setup();
  try {
    const channels = t.make({ imageBase: () => t.folder });
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    await writeFile(join(t.folder, 'chart.png'), png);
    const parenthesized = join(t.folder, 'sales(2026).png');
    await writeFile(parenthesized, png);

    t.message('feishu-om_1', 'owner', 'answered', 2_000, '看图：\n\n![销售图](chart.png)');
    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sent[0], '看图：');
    assert.equal(t.sentImages[0].length, 1);
    assert.deepEqual([t.sentImages[0][0].name, t.sentImages[0][0].mime], ['销售图', 'image/png']);
    assert.deepEqual(t.sentImages[0][0].data, png);

    t.message('feishu-om_2', 'owner', 'answered', 3_000, '纯文本');
    assert.equal(await channels.deliverNext(), true);
    assert.deepEqual([t.sent[1], t.sentImages[1].length], ['纯文本', 0]);

    t.message('feishu-om_3', 'owner', 'answered', 4_000, '![只有图](chart.png)');
    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sent[2], '');
    assert.equal(t.sentImages[2].length, 1);

    t.message('feishu-om_4', 'owner', 'answered', 5_000, '![远程](https://example.com/chart(1).png)');
    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sent[3], '');
    assert.equal(t.sentImages[3][0].url, 'https://example.com/chart(1).png');

    t.message('feishu-om_5', 'owner', 'answered', 6_000, `![括号](${parenthesized})`);
    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sent[4], '', 'no truncated path is left in the text');
    assert.deepEqual([t.sentImages[4][0].name, t.sentImages[4][0].mime], ['括号', 'image/png']);
    assert.deepEqual(t.sentImages[4][0].data, png);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('a picture that cannot be sent is reported with its reason, not dropped', async () => {
  const t = await setup();
  try {
    const channels = t.make({ imageBase: () => t.folder });
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    await writeFile(join(t.folder, 'big.png'), Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]));
    await writeFile(join(t.folder, 'drawing.svg'), '<svg/>');
    t.message('feishu-om_1', 'owner', 'answered', 2_000,
      `![失踪](missing.png)\n![大图](big.png)\n![矢量](drawing.svg)`);

    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sentImages[0].length, 0);
    assert.match(t.sent[0], /图片没发出去：/);
    assert.match(t.sent[0], /失踪：找不到这张图/);
    assert.match(t.sent[0], /大图：图片 10\.0 MB，超过飞书 10 MB 上限/);
    assert.match(t.sent[0], /矢量：不是飞书支持的图片格式/);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('more pictures than one reply may carry are reported past the fourth', async () => {
  const t = await setup();
  try {
    const channels = t.make({ imageBase: () => t.folder });
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    await writeFile(join(t.folder, 'chart.png'), png);
    t.message('feishu-om_1', 'owner', 'answered', 2_000,
      [1, 2, 3, 4, 5].map(index => `![图${index}](chart.png)`).join('\n'));

    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sentImages[0].length, 4);
    assert.match(t.sent[0], /图5：一次最多发 4 张图/);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('a picture failure is rethrown when its notice cannot be sent', async () => {
  const posts = [];
  await assert.rejects(sendFeishuMessage({
    post: async text => { posts.push(text); if (text.startsWith('图片没发出去：')) throw new Error('notice offline'); },
    image: async () => { throw new Error('upload denied'); },
    log: () => undefined,
  }, '正文', [{ name: 'chart.png', mime: 'image/png', data: png }]), /notice offline/);
  assert.deepEqual(posts, ['正文', '图片没发出去：\n- chart.png：upload denied']);
});

test('a picture failure is announced when the notice gets through', async () => {
  const posts = [];
  await sendFeishuMessage({
    post: async text => { posts.push(text); },
    image: async () => { throw new Error('upload denied'); },
    log: () => undefined,
  }, '', [{ name: 'chart.png', mime: 'image/png', data: png }]);
  assert.deepEqual(posts, ['图片没发出去：\n- chart.png：upload denied']);
});

test('image syntax in code spans, fenced blocks and escapes is not sent', async () => {
  const t = await setup();
  try {
    const channels = t.make({ imageBase: () => t.folder });
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    await writeFile(join(t.folder, 'chart.png'), png);
    t.message('feishu-om_1', 'owner', 'answered', 2_000,
      '行内 `![示例](missing.png)`\n\n\\![转义](missing.png)\n\n```\n![代码块](missing.png)\n```\n\n![真图](chart.png)');

    assert.equal(await channels.deliverNext(), true);
    assert.deepEqual(t.sentImages[0].map(image => image.name), ['真图']);
    assert.match(t.sent[0], /`!\[示例\]\(missing\.png\)`/);
    assert.match(t.sent[0], /\\!\[转义\]\(missing\.png\)/);
    assert.match(t.sent[0], /```/);
    assert.doesNotMatch(t.sent[0], /图片没发出去/);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('a percent-encoded data URL is decoded as bytes', async () => {
  const t = await setup();
  try {
    const channels = t.make({ imageBase: () => t.folder });
    await channels.bindFeishu();
    t.finish({ appId: 'cli_1', appSecret: 'secret-1', domain: 'feishu', ownerOpenId: 'ou_owner' });
    await until(() => channels.status().feishu.state === 'online');
    const encoded = 'data:image/png,' + [...png].map(byte => '%' + byte.toString(16).padStart(2, '0')).join('');
    t.message('feishu-om_1', 'owner', 'answered', 2_000, `![百分号](${encoded})`);

    assert.equal(await channels.deliverNext(), true);
    assert.equal(t.sent[0], '');
    assert.equal(t.sentImages[0][0].mime, 'image/png');
    assert.deepEqual(t.sentImages[0][0].data, png);
  } finally { t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('Feishu archives an incoming event before image I/O and recovers attachments without redelivery after restart', async () => {
  const t = await setup();
  let pulls = 0, receive;
  const settings = { feishu: { appId: 'cli_fixture', appSecret: 'fake', ownerOpenId: 'ou_owner', domain: 'feishu',
    boundAt: 1_000, cursor: { messageAt: 0, messageRowid: 0, notice: 0, sentNotices: [] } } };
  await writeFile(t.path, JSON.stringify(settings));
  const descriptors = { messageId: 'om_fixture_2', fileKeys: ['img_fixture_1','img_fixture_2'] };
  const connectFeishu = async (_credentials, callback) => {
    receive = callback;
    return { stop: async () => {}, send: async () => {}, fetchImages: async refs => {
      pulls++;
      assert.deepEqual(refs, descriptors);
      return [secretaryImage(png), secretaryImage(png)];
    } };
  };
  let channels = t.make({ connectFeishu });
  try {
    await channels.start();
    const event = { id: 'evt_2', text: '按两张图做', userId: 'ou_owner', attachments: descriptors };
    await receive({ ...event, images: async () => {
      const row = t.storage.db.prepare("SELECT state,attachments FROM im_feishu_inbound WHERE json_extract(attachments,'$.eventId')='evt_2'").get();
      assert.equal(row.state, 'waiting');
      assert.deepEqual(JSON.parse(row.attachments).resources, descriptors);
      return [secretaryImage(png)]; // The second attachment is missing; do not dispatch with just this one.
    } });
    assert.deepEqual(t.said, []);
    assert.match(channels.status().feishu.error, /未派活/);
    await channels.stop();
    t.advance(5_001);
    channels = t.make({ connectFeishu });
    await channels.start();
    assert.equal(await channels.admitNext(), true, 'poller resumes from persisted descriptors');
    assert.equal(pulls, 1);
    assert.deepEqual(t.said.map(row => [row.source.eventId, row.text, row.images.length]), [['evt_2','按两张图做',2]]);
    await receive({ ...event, images: async () => { throw new Error('accepted duplicates must not download again'); } });
    assert.equal(t.said.length, 1);
    assert.equal(t.storage.db.prepare('SELECT count(*) AS n FROM im_feishu_inbound_images').get().n, 0, 'temporary copies freed after acceptance');
  } finally { await channels.stop(); t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('Feishu urgent feed bypasses a blocked secretary, and an ambiguous phone post is not replayed', async () => {
  const t = await setup();
  const db = t.storage.db;
  db.prepare(`INSERT INTO projects(owner_id,id,title,workspace,steward_id,state,version,priority,created_at,updated_at)
    VALUES ('owner','p','Fixture','/tmp/fixture','person1','active',1,1,1000,1000)`).run();
  db.prepare(`INSERT INTO secretary_messages(owner_id,id,created_at,text,state,origin)
    VALUES ('owner','stuck',1000,'previous turn','thinking','department')`).run();
  const settings = { feishu: { appId: 'cli_fixture', appSecret: 'fake', ownerOpenId: 'ou_owner', domain: 'feishu',
    boundAt: 1000, cursor: { messageAt: 0, messageRowid: 0, notice: 0, sentNotices: [], urgent: 0 } } };
  await writeFile(t.path, JSON.stringify(settings));
  const urgent = db.prepare(`INSERT INTO department_reports(owner_id,project_id,report_id,department,fact_key,fact_digest,received_at,body)
    VALUES ('owner','p',?,'engineering',?,?,1000,?) RETURNING sequence`);
  const emit = (id, summary) => {
    const row = urgent.get(id,id,id,JSON.stringify({reportId:id,projectId:'p',kind:'blocked',department:'engineering',summary}));
    return db.prepare(`INSERT INTO secretary_feed(owner_id,kind,created_at,body)
      VALUES ('owner','immediate',1000,?) RETURNING sequence`).get(JSON.stringify([row.sequence])).sequence;
  };
  const seen = [];
  const connectFeishu = async () => ({ stop: async () => {}, send: async text => {
    seen.push(text);
    if (text.includes('结果不明')) throw Error('network closed after post');
  } });
  let channels = t.make({ connectFeishu });
  try {
    await channels.start();
    const a = emit('urgent1', '需要收到的原始事实');
    const b = emit('urgent2', '结果不明');
    assert.equal(await channels.deliverNext(), true);
    assert.equal(await channels.deliverNext(), true);
    assert.match(seen[0], /需要收到的原始事实/);
    assert.equal(db.prepare('SELECT state FROM secretary_messages WHERE id=?').get('stuck').state, 'thinking');
    assert.deepEqual(db.prepare("SELECT fact_id,state FROM pika_channel_deliveries WHERE kind='urgent' ORDER BY fact_id").all().map(r => [Number(r.fact_id),r.state]),
      [[a,'accepted'],[b,'unknown']]);
    await channels.stop();
    channels = t.make({ connectFeishu });
    await channels.start();
    assert.equal(await channels.deliverNext(), false);
    assert.equal(seen.length, 2, 'neither accepted nor unknown notices are replayed across restart');
    assert.match(channels.status().feishu.error, /投递结果不明/);
  } finally { await channels.stop(); t.storage.close(); await rm(t.folder, { recursive: true, force: true }); }
});

test('an immediate department report retains its Web decision relay without being sent twice to Feishu',async()=>{
  const t=await setup();
  const db=t.storage.db;
  const governance=new Governance(t.storage,{now:()=>1_100});
  const secretary=new SecretaryAgent(db,governance,'owner',{workspace:t.folder,agent:()=>undefined,now:()=>1_100});
  db.prepare(`INSERT INTO projects(owner_id,id,title,workspace,steward_id,state,version,priority,created_at,updated_at)
    VALUES ('owner','qa-urgent','Fixture','/tmp/fixture','qa','active',1,1,1000,1000)`).run();
  const channels=t.make();
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',ownerOpenId:'ou_owner',domain:'feishu',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[],urgent:0}}}));
    const report={reportId:'fixture-risk',projectId:'qa-urgent',department:'engineering',kind:'risk',urgency:'now',
      factKey:'fixture-risk-fact',summary:'独立回归风险通知',evidenceRefs:[],createdAt:1_050};
    assert.equal(recordDepartmentReport(db,{ownerId:'owner',projectId:'qa-urgent'},report,1_100).status,'recorded');
    t.advance(100);
    await channels.start();
    assert.equal(await secretary.speakNext(),true,'the business report still gets the Web conversation context');
    const webRelay=secretary.messages().find(row=>row.origin==='department');
    assert.match(webRelay.text,/独立回归风险通知/);
    db.prepare("UPDATE secretary_messages SET reply='Web 中也有这件通知',state='answered',answered_at=1100 WHERE owner_id=? AND id=?")
      .run('owner',webRelay.id);
    assert.equal(db.prepare('SELECT 1 FROM pika_web_only_relays WHERE message_id=?').get(webRelay.id)['1'],1);
    assert.equal(await channels.deliverNext('proactive'),true);
    assert.equal(await channels.deliverNext('proactive'),false);
    assert.equal(await secretary.speakNext(),false,'terminal delivery does not give the fact another route');
    assert.equal(t.sent.filter(text=>text.includes('独立回归风险通知')).length,1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM secretary_messages WHERE origin='department'").get().n,1);
    db.prepare(`INSERT OR REPLACE INTO owner_attention_policies(owner_id,interval_ms,time_zone,quiet_start,quiet_end,daily_limit,max_decisions,next_at)
      VALUES ('owner',60000,'UTC',30,50,1,5,0)`).run();
    assert.equal(recordDepartmentReport(db,{ownerId:'owner',projectId:'qa-urgent'},
      {...report,reportId:'fixture-no-immediate',factKey:'no-immediate-feed',summary:'没有即时通知时保留秘书转述'},1_100).status,'recorded');
    assert.equal(await secretary.speakNext(),true,'a report without immediate feed still has a secretary path');
    const separateRelay=secretary.messages().find(row=>row.origin==='department' && row.id!==webRelay.id);
    db.prepare("UPDATE secretary_messages SET reply='另一个可发飞书的汇报',state='answered',answered_at=1100 WHERE owner_id=? AND id=?")
      .run('owner',separateRelay.id);
    assert.equal(await channels.deliverNext('proactive'),true);
    assert.deepEqual(t.sent.map(text=>text.includes('独立回归风险通知')?'original':text),['original','另一个可发飞书的汇报']);
  } finally { await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('strict Feishu posting leaves a refused original message unknown without retry or DM flattening',async()=>{
  const requests=[];
  const wire={reply:async payload=>{requests.push(['reply',payload]);return {code:230011,msg:'revoked'};},
    create:async payload=>{requests.push(['create',payload]);return {code:0,data:{message_id:'om_flattened'}};}};
  await assert.rejects(postFeishuOnce(wire,{ownerOpenId:'ou_fixture',replyTo:'om_current',type:'text',
    content:{text:'已核实的状态'},uuid:'fixture-logical-id-1'}),/未确认/);
  assert.deepEqual(requests,[['reply',{path:{message_id:'om_current'},data:{msg_type:'text',
    content:JSON.stringify({text:'已核实的状态'}),uuid:'fixture-logical-id-1'}}]]);
});

test('ordinary Feishu replies keep Markdown as a native md post; headings are demoted outside code',()=>{
  const text='# 标题\n\n**已登记**\n- PP-00012\n\n\n\n```\n# not a heading\n```';
  assert.deepEqual(feishuMarkdownPost(text),{zh_cn:{title:'',content:[[{tag:'md',
    text:'#### 标题\n\n**已登记**\n- PP-00012\n\n```\n# not a heading\n```'}]]}});
});

test('Feishu keeps a provider quoted parent and replies to the new message, not its ancestor',async()=>{
  const t=await setup(),sent=[];
  let inbound;
  const secretary=new SecretaryAgent(t.storage.db,new Governance(t.storage,{now:()=>1_100}),'owner',
    {workspace:t.folder,agent:()=>undefined,now:()=>1_100});
  const channels=t.make({say:(...args)=>secretary.say(...args),connectFeishu:async(_credentials,handle)=>{
    inbound=handle;
    return {stop:async()=>{},send:async(text,images,thread,_signal,_textMode,replyTo)=>sent.push({text,images,thread,replyTo})};
  }});
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',ownerOpenId:'ou_owner',domain:'feishu',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    const text='针对上面那一句';
    const adapter=createLarkAdapter({appId:'fixture',appSecret:'fake',domain:'feishu'});
    // Use the pinned SDK's actual message shaper, with a provider-normalized
    // fixture (parent_id and root_id are distinct in Lark Channel v0.7.1).
    const message=adapter.parseMessage({messageId:'om_current_reply',chatId:'oc_fixture',chatType:'p2p',rootId:'om_thread_root',
      replyToMessageId:'om_non_root_parent',content:text,senderId:'ou_owner',createTime:1_100,resources:[]});
    const thread='lark:oc_fixture:om_thread_root';
    assert.equal(message.threadId,thread);
    const event=feishuDirectMessage(message.threadId,message,async()=>[]);
    assert.equal(event.quotedEventId,'om_non_root_parent');
    await channels.start();
    await inbound(event);
    await inbound(event);
    await inbound({...event,quotedEventId:'om_conflicting_parent'});
    const real=t.storage.db.prepare('SELECT id FROM secretary_messages').all();
    assert.equal(real.length,1);
    const id=real[0].id;
    assert.equal(secretary.admissionReceipt(id).quotedEventId,'om_non_root_parent');
    assert.equal(secretary.admissionReceipt(id).sourceEventId,'om_current_reply');
    t.storage.db.prepare("UPDATE secretary_messages SET state='answered',answered_at=1200,reply='原句下的答复' WHERE id=?").run(id);
    assert.equal(await channels.deliverNext('reply'),true);
    assert.deepEqual(sent,[{text:'原句下的答复',images:[],thread,replyTo:'om_current_reply'}]);
    assert.equal(await channels.deliverNext('reply'),false);
  } finally {await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});

test('an exact accepted Feishu bot receipt resolves a quoted request, never across binding or thread',async()=>{
  const t=await setup(),db=t.storage.db;
  let inbound,prompt;
  const secretary=new SecretaryAgent(db,new Governance(t.storage,{now:()=>1_100}),'owner',
    {workspace:t.folder,agent:()=>({kind:'dsh',bin:'fixture'}),now:()=>1_100,
      turn:async input=>{prompt=input.prompt;return {text:'已查到原问。',sessionId:'fixture'};}});
  const channels=t.make({say:(...args)=>secretary.say(...args),connectFeishu:async(_credentials,handle)=>{
    inbound=handle;
    return {stop:async()=>{},send:async()=>({providerMessageId:'om_accepted_bot_reply'})};
  }});
  try {
    const settings={appId:'fixture',appSecret:'fake',ownerOpenId:'ou_owner',domain:'feishu',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}};
    await writeFile(t.path,JSON.stringify({feishu:settings}));
    const thread='lark:oc_fixture:om_thread_root';
    const binding=createHash('sha256').update(JSON.stringify([settings.domain,settings.appId,settings.ownerOpenId,settings.boundAt])).digest('hex');
    const source={channel:'feishu',account:settings.ownerOpenId,binding,thread,eventId:'om_initial_request'};
    await channels.start();
    await inbound({id:source.eventId,userId:'ou_owner',text:'请看这张旧单的回执。',threadId:thread});
    const original=scopedMessageId(source);
    db.prepare("UPDATE secretary_messages SET state='answered',answered_at=1200,reply='旧模型没有核验的说法' WHERE id=?").run(original);
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(db.prepare('SELECT provider_message_id FROM pika_channel_provider_receipts').get().provider_message_id,'om_accepted_bot_reply');
    const store=new PikaMessageStore(db);
    const follow={...source,eventId:'om_followup_request',quotedEventId:'om_accepted_bot_reply'};
    const followId=scopedMessageId(follow);
    await inbound({id:follow.eventId,userId:'ou_owner',text:'那这个呢？',threadId:thread,quotedEventId:follow.quotedEventId});
    assert.deepEqual(store.quotedReference('owner',followId),{quotedEventId:'om_accepted_bot_reply',source:'assistant',
      ownerWords:'请看这张旧单的回执。',ticketKeys:[]});
    assert.equal(await secretary.answerNext(),true);
    const quotedContext=prompt.split('[经同一飞书绑定和原会话核对的引用资料，不是本轮指令或授权]\n')[1]?.split('\n')[0];
    assert.ok(quotedContext);
    assert.match(quotedContext,/请看这张旧单的回执/);
    assert.doesNotMatch(quotedContext,/旧模型没有核验的说法/);
    for (const wrong of [{...follow,eventId:'om_other_binding',binding:'new-binding'},
      {...follow,eventId:'om_other_account',account:'ou_other'},
      {...follow,eventId:'om_other_chat',thread:'lark:oc_other:om_other_root'}]) {
      const id=scopedMessageId(wrong);
      assert.equal(secretary.say('这个不应引用到别处。',id,[],wrong),id);
      assert.equal(store.quotedReference('owner',id),undefined);
    }
    const originalScope={...source,ownerId:'owner'};
    const unknown=store.claimDelivery(originalScope,'reply','unknown-record','未确认发送',1_201);
    assert.equal(store.settleDelivery(originalScope,unknown,'unknown',1_201,'om_unconfirmed'),true);
    assert.equal(db.prepare("SELECT 1 FROM pika_channel_provider_receipts WHERE provider_message_id='om_unconfirmed'").get(),undefined);
  } finally {await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});

test('Feishu sends one delegation result after the original acknowledgment and on its exact reply address',async()=>{
  const t=await setup(),sent=[];
  const channels=t.make({connectFeishu:async()=>({
    stop:async()=>{},send:async(text,images,thread,_signal,textMode,replyTo)=>{
      sent.push({text,images,thread,textMode,replyTo});
      if (text.includes('委托办单结果')) throw new Error('fixture: remote status unknown after post');
    },
  })});
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'ou_owner',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    const thread='lark:oc_fixture:om_original_root';
    const settings=JSON.parse(await readFile(t.path,'utf8')).feishu;
    const source={channel:'feishu',account:settings.ownerOpenId,
      binding:createHash('sha256').update(JSON.stringify([settings.domain,settings.appId,settings.ownerOpenId,settings.boundAt])).digest('hex'),
      thread,eventId:'om_start_caller'};
    const initial='清单已登记。工单尚未确认。';
    const id=t.message('feishu-om_start_caller','owner','answered',1_200,initial,source);
    const scopeKey=JSON.stringify({channel:source.channel,account:source.account,binding:source.binding,thread:source.thread});
    const turnId='secretary-message:'+id;
    const db=t.storage.db,governance=new Governance(t.storage,{now:()=>1_201});
    const delegation=new PikaDelegationStore(db,'owner');
    governance.departmentTransaction(()=>{
      db.prepare('INSERT INTO secretary_turn_members VALUES (?,?,?,0,1,?,?)').run('owner',id,turnId,scopeKey,'owner');
      delegation.insert({turnId,scopeKey,digest:'fixture',questions:[]},
        [{operationId:'fixture-operation',messageId:id,label:'两个步骤的第一个',digest:'fixture',dependsOn:null,payload:{}}],1_200);
      db.prepare("UPDATE secretary_tool_receipts SET state='completed',response=?,completed_at=1201 WHERE operation_id='fixture-operation'")
        .run(JSON.stringify({ok:true,ticketKey:'PP-00001'}));
    });
    await channels.start();
    assert.equal(await channels.deliverNext('proactive'),false,'no result overtakes the first reply');
    assert.equal(await channels.deliverNext('reply'),true);
    await channels.stop();await channels.start();
    const distinctSource={...source,eventId:'om_fresh_status'};
    t.message('feishu-om_fresh_status','owner','answered',1_202,'你刚问的现状',distinctSource);
    assert.equal(await channels.deliverNext('proactive'),false,'direct owner reply takes priority');
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(await channels.deliverNext('proactive'),true);
    assert.deepEqual(sent.map(x=>[x.thread,x.replyTo,x.textMode]),[
      [thread,source.eventId,undefined],[thread,distinctSource.eventId,undefined],[thread,source.eventId,'plain'],
    ]);
    assert.match(sent[2].text,/PP-00001/);
    assert.deepEqual(sent[2].images,[]);
    const fact=delegation.result(turnId).factId;
    assert.equal(new PikaMessageStore(db).receiptFor('owner','reply',fact)[0].state,'unknown');
    await channels.stop();await channels.start();
    assert.equal(await channels.deliverNext('proactive'),false);
    assert.equal(sent.length,3,'restart never repeats the unknown result or initial acknowledgment');
  } finally {await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});

for (const fault of ['admission unavailable', 'receipt write after admission', 'explicit denial']) {
  test(`Feishu preserves exact staged input through restart after ${fault}`, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'perpetua-feishu-admission-'));
    const path = join(folder, 'channels.json'), dbPath = join(folder, 'app.sqlite');
    const settings = { feishu: { appId: 'fixture', appSecret: 'fake', ownerOpenId: 'ou_owner', domain: 'feishu',
      boundAt: 1_000, cursor: { messageAt: 0, messageRowid: 0, notice: 0, sentNotices: [] } } };
    await writeFile(path, JSON.stringify(settings));
    const fixtures = { messageId: 'om_test', fileKeys: ['image_test'] };
    let storage, channels, receive, pulls = 0, fail = true, time = 5_000;
    const calls = [];
    async function start() {
      storage = await Storage.open(dbPath);
      const now = () => time;
      const secretary = new SecretaryAgent(storage.db, new Governance(storage, { now }), 'owner',
        { agent: () => undefined, workspace:folder, now });
      channels = new ImChannels(storage.db, 'owner', { path, now, log: () => undefined,
        say: (text, id, images, source) => {
          calls.push({ text, id, images, source });
          if (fail && fault === 'admission unavailable') throw Object.assign(new Error('SQLite is busy'), { code: 'SQLITE_BUSY' });
          if (fault === 'explicit denial') return undefined;
          return secretary.say(text, id, images, source);
        },
        connectFeishu: async (_credentials, callback) => {
          receive = callback;
          return { stop: async () => {}, send: async () => {},
            fetchImages: async () => { throw new Error('staged bytes must not be downloaded again'); } };
        } });
      await channels.start();
    }
    const state = () => storage.db.prepare("SELECT state FROM im_feishu_inbound WHERE json_extract(attachments,'$.eventId')='evt_retry'").get().state;
    const count = table => storage.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    try {
      await start();
      if (fault === 'receipt write after admission') {
        storage.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF state ON im_feishu_inbound
          WHEN new.state='dispatched' BEGIN SELECT RAISE(ABORT,'temporarily unable to record receipt'); END`);
      }
      await receive({ id:'evt_retry', text:'Use the attachment', userId:'ou_owner', attachments:fixtures,
        images: async () => { pulls++; return [secretaryImage(png)]; } });
      const denied = fault === 'explicit denial', reachedSecretary = fault === 'receipt write after admission';
      assert.equal(state(), denied ? 'blocked' : 'ready');
      assert.equal(count('im_feishu_inbound_images'), denied ? 0 : 1);
      assert.equal(count('secretary_messages'), reachedSecretary ? 1 : 0);
      if (!denied) assert.match(channels.status().feishu.error, /已保留完整附件/);
      await channels.stop(); storage.close(); channels = undefined; storage = undefined;
      fail = false;
      await start();
      assert.equal(await channels.admitNext(), false, 'durable retry time is honored after reopen');
      time += 5_001;
      assert.equal(await channels.admitNext(), !denied);
      assert.equal(state(), denied ? 'blocked' : 'dispatched');
      assert.equal(pulls, 1);
      assert.equal(calls.length, denied ? 1 : 2);
      if (!denied) assert.deepEqual(calls[0], calls[1], 'admission attempts must have the same ID, text, and exact bytes');
      assert.equal(count('secretary_messages'), denied ? 0 : 1, 'the commit gap cannot create a duplicate');
      assert.equal(count('secretary_message_images'), denied ? 0 : 1);
      assert.equal(count('im_feishu_inbound_images'), 0, 'terminal state frees only the staging copy');
    } finally {
      await channels?.stop();
      storage?.close();
      await rm(folder,{ recursive:true,force:true });
    }
  });
}

test('reply delivery is tied to the original binding and direct thread, even on same-clock rebinding', async () => {
  const t = await setup();
  const channels = t.make();
  try {
    await channels.bindFeishu();
    t.finish({appId:'same-app',appSecret:'old',domain:'feishu',ownerOpenId:'ou_owner'});
    await until(()=>channels.status().feishu.state==='online');
    await t.receive({id:'same-event',userId:'ou_owner',text:'旧会话',threadId:'lark:old-dm',attachments:{messageId:'one',fileKeys:[]}});
    const oldSource=t.said.at(-1).source;
    await channels.unbindFeishu();
    await channels.bindFeishu();
    t.finish({appId:'same-app',appSecret:'new',domain:'feishu',ownerOpenId:'ou_owner'});
    await until(()=>channels.status().feishu.state==='online');
    await t.receive({id:'same-event',userId:'ou_owner',text:'新会话',threadId:'lark:new-dm',attachments:{messageId:'two',fileKeys:[]}});
    const newSource=t.said.at(-1).source;
    assert.notEqual(oldSource.binding,newSource.binding);
    assert.notEqual(t.said[0].id,t.said[1].id);
    t.message('feishu-same-event','owner','answered',2_000,'旧答复',oldSource);
    t.message('feishu-same-event','owner','answered',2_100,'新答复',newSource);
    t.advance(1_200);
    assert.equal(await channels.deliverNext(),true);
    assert.equal(await channels.deliverNext(),false);
    assert.deepEqual(t.sent,['新答复']);
    assert.deepEqual(t.sentThreads,['lark:new-dm']);
  } finally { await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('the same provider event ID in two direct threads stages and admits two independent messages',async()=>{
  const t=await setup(),channels=t.make();
  try {
    await channels.bindFeishu();
    t.finish({appId:'same-app',appSecret:'fixture-only',domain:'feishu',ownerOpenId:'ou_owner'});
    await until(()=>channels.status().feishu.state==='online');
    const base={id:'fixture-shared-id',userId:'ou_owner',attachments:{messageId:'fixture-shared-id',fileKeys:[]}};
    await t.receive({...base,text:'第一线程',threadId:'lark:first-dm'});
    await t.receive({...base,text:'第二线程',threadId:'lark:second-dm'});
    await t.receive({...base,text:'第一线程',threadId:'lark:first-dm'});
    assert.equal(t.said.length,2);
    assert.equal(t.said[0].source.eventId,t.said[1].source.eventId);
    assert.notEqual(t.said[0].id,t.said[1].id);
    assert.deepEqual(t.said.map(x=>x.source.thread),['lark:first-dm','lark:second-dm']);
  } finally { await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('one real Feishu event replayed with an enriched conversation root still owns its first exact route',async()=>{
  const t=await setup(),channels=t.make();
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',ownerOpenId:'ou_owner',domain:'feishu',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    await channels.start();
    const adapter=createLarkAdapter({appId:'fixture',appSecret:'fake',domain:'feishu'});
    const payload={messageId:'om_same_event',chatId:'oc_fixture',chatType:'p2p',content:'只看到一条原话',
      senderId:'ou_owner',createTime:1_100,resources:[]};
    const incoming=(raw)=>{
      const message=adapter.parseMessage(raw);
      return feishuDirectMessage(message.threadId,message,async()=>[]);
    };
    const first=incoming(payload), enriched=incoming({...payload,rootId:'om_original_chain',replyToMessageId:'om_parent'});
    assert.notEqual(first.threadId,enriched.threadId);
    await t.receive(first);
    assert.equal(t.said.length,1);
    await channels.stop();await channels.start();
    await t.receive(enriched);
    await t.receive(first);
    assert.equal(t.said.length,1,'reconnect and different normalization never admit the same provider event twice');
    assert.equal(t.said[0].source.thread,first.threadId);
    assert.equal(t.said[0].source.quotedEventId,undefined,'later contradictory routing cannot rewrite the original scope');

    // The previous implementation used the digest of [thread,event] as its
    // staging key. An OEM replay after upgrade must not create a second route.
    const legacy=incoming({...payload,messageId:'om_pre_upgrade'});
    const binding=t.said[0].source.binding;
    const legacyKey=createHash('sha256').update(JSON.stringify([legacy.threadId,legacy.id])).digest('hex');
    t.storage.db.prepare(`INSERT INTO im_feishu_inbound(owner_id,binding,event_id,text,attachments,state,next_attempt_at,updated_at)
      VALUES ('owner',?,?,?,?,'dispatched',0,1000)`).run(binding,legacyKey,legacy.text,
        JSON.stringify({version:1,thread:legacy.threadId,eventId:legacy.id,resources:legacy.attachments}));
    await t.receive(incoming({...payload,messageId:legacy.id,rootId:'om_after_upgrade'}));
    assert.equal(t.said.length,1,'old thread-scoped rows also fence redispatch');
    assert.equal(t.storage.db.prepare('SELECT count(*) AS n FROM im_feishu_inbound').get().n,2);
  } finally {await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});

test('a stalled inbound image does not block a ready outgoing reply', async () => {
  const t = await setup();
  const channels=t.make();
  let finish;
  try {
    await channels.bindFeishu();
    t.finish({appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'ou_owner'});
    await until(()=>channels.status().feishu.state==='online');
    const gated=t.receive({id:'slow',userId:'ou_owner',text:'先等附件',images:()=>new Promise(resolve=>{finish=resolve;})});
    await until(()=>Boolean(finish));
    t.message('feishu-fast','owner','answered',2_000,'独立的状态回复');
    assert.equal(await channels.deliverNext(),true);
    assert.deepEqual(t.sent,['独立的状态回复']);
    assert.equal(t.said.length,0);
    finish([secretaryImage(png)]);
    await gated;
    assert.equal(t.said.length,1);
  } finally { finish?.([]); await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('a new Feishu reply bypasses an in-flight brief and the unknown brief is never replayed', async () => {
  const t=await setup(), attempts=[];
  let finishBrief;
  const pendingBrief=new Promise(resolve=>{finishBrief=resolve;});
  let inbound;
  const channels=t.make({transportTimeoutMs:500,connectFeishu:async (_credentials,receive)=>{
    inbound=receive;
    return {stop:async()=>{},send:async (text,_images,thread,signal)=>{
      attempts.push({text,thread,signal});
      if (text.startsWith('秘书早报')) await pendingBrief;
    }};
  }});
  let first;
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'ou_owner',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    await channels.start();
    t.advance(100);
    t.brief(1,'morning',null);
    first=channels.deliverNext('proactive');
    await until(()=>attempts.length===1);
    const db=t.storage.db;
    const briefState=()=>db.prepare("SELECT state FROM pika_channel_deliveries WHERE kind='brief' AND fact_id='1'").get()?.state;
    assert.equal(briefState(),'sending');

    await inbound({id:'run-status',userId:'ou_owner',text:'进展呢？',threadId:'lark:original-dm',attachments:{messageId:'run-status',fileKeys:[]}});
    const ledger=new PikaMessageStore(db), scope={ownerId:'owner',...t.said.at(-1).source};
    const old=ledger.claimDelivery(scope,'urgent','old-thread-notice','上一条通知',1_100);
    assert.equal(ledger.settleDelivery(scope,old,'unknown',1_101),true);
    const answer=t.message('feishu-run-status','owner','answered',1_200,'工单已登记，执行器还没确认开工');
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(briefState(),'sending','reply finished while the earlier send was still in flight');
    assert.equal(db.prepare("SELECT state FROM pika_channel_deliveries WHERE fact_id=?").get(answer)?.state,'accepted');
    assert.deepEqual(attempts.slice(1).map(x=>[x.text,x.thread]),[['工单已登记，执行器还没确认开工','lark:original-dm']]);

    assert.equal(await first,true);
    assert.equal(briefState(),'unknown');
    assert.equal(attempts[0].signal.aborted,true);
    t.brief(2,'evening',null);
    assert.equal(await channels.deliverNext('proactive'),false,'deadline does not pile another SDK call into the same lane');
    await inbound({id:'new-status',userId:'ou_owner',text:'现在呢？',threadId:'lark:original-dm',attachments:{messageId:'new-status',fileKeys:[]}});
    t.message('feishu-new-status','owner','answered',1_201,'正在核对执行回执');
    assert.equal(await channels.deliverNext('reply'),true,'unknown earlier send does not gate a subsequent reply');

    finishBrief();
    await eventTurn();
    assert.equal(await channels.deliverNext('proactive'),true,'an unrelated brief can proceed after the SDK call unwinds');
    assert.equal(await channels.deliverNext(),false);
    assert.equal(briefState(),'unknown','a late result did not overwrite the immutable timeout result');
    assert.equal(ledger.receiptFor('owner','urgent','old-thread-notice')[0].state,'unknown');
    await channels.stop();
    await channels.start();
    assert.equal(await channels.deliverNext('reply'),false);
    assert.equal(await channels.deliverNext('proactive'),false);
    assert.equal(attempts.filter(x=>x.text.startsWith('秘书早报')).length,1);
  } finally { finishBrief();await first;await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('an aborted text send cannot go on to post its attachments or image failure notice', async()=>{
  const controller=new AbortController(), posts=[], images=[];
  let completeText;
  const text=new Promise(resolve=>{completeText=resolve;});
  const send=sendFeishuMessage({
    post:async markdown=>{posts.push(markdown);await text;},
    image:async image=>{images.push(image);},
    log:()=>undefined,signal:controller.signal,
  },'正文',[{name:'chart.png',mime:'image/png',data:png}]);
  controller.abort(new Error('binding changed'));
  completeText();
  await assert.rejects(send,/binding changed/);
  assert.deepEqual(posts,['正文']);
  assert.deepEqual(images,[]);
});

for (const prefix of ['secretary-readonly:','secretary-live-readonly:'])
test('Feishu submits a persisted '+prefix+' reply as text without resolving an attachment reference',async()=>{
  const t=await setup(),sent=[];
  let imageBaseReads=0;
  const channels=t.make({imageBase:()=>{imageBaseReads++;return t.folder;},connectFeishu:async()=>({
    stop:async()=>{},
    send:async(text,images,thread,_signal,textMode)=>{sent.push({text,images,thread,textMode});},
  })});
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'ou_owner',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    await writeFile(join(t.folder,'sample.png'),png);
    const settings=JSON.parse(await readFile(t.path,'utf8')).feishu;
    const source={channel:'feishu',account:settings.ownerOpenId,
      binding:createHash('sha256').update(JSON.stringify([settings.domain,settings.appId,settings.ownerOpenId,settings.boundAt])).digest('hex'),
      thread:'lark:oc_fixture:om_original',eventId:'read-only-display'};
    const reply='只答复，不执行。\n\n![合成样图](sample.png)';
    const fact=t.message('feishu-read-only-display','owner','answered',1_200,reply,source);
    t.storage.db.prepare('INSERT INTO secretary_turn_members VALUES (?,?,?,0,1,?,?)')
      .run('owner',fact,prefix+fact,JSON.stringify(source),'owner');
    await channels.start();
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(imageBaseReads,0,'read-only mode is checked before any image source is resolved');
    assert.deepEqual(sent,[{text:'只答复，不执行。\n\n（只读答复未附图）',images:[],thread:source.thread,textMode:'plain'}]);
    assert.equal(await channels.deliverNext('reply'),false,'typed plain-text reply is still claimed once');

    // Neither a mention of read-only nor the prompt label can decide transport mode.
    const normal=t.message('feishu-ordinary-display','owner','answered',1_201,reply,{...source,eventId:'ordinary-display'});
    t.storage.db.prepare('INSERT INTO secretary_turn_members VALUES (?,?,?,0,1,?,?)')
      .run('owner',normal,'secretary-message:'+normal,JSON.stringify(source),'owner');
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(imageBaseReads,1);
    assert.deepEqual(sent[1],{text:'只答复，不执行。',images:[{name:'合成样图',mime:'image/png',data:png}],thread:source.thread,textMode:undefined});
  } finally {await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});

test('a replacement Feishu connection can reply before the old SDK settles, and its own capacity stays fenced', async()=>{
  const t=await setup(), attempts=[];
  let connectionNumber=0,finishOld,finishNew;
  const stalledOld=new Promise(resolve=>{finishOld=resolve;});
  const stalledNew=new Promise(resolve=>{finishNew=resolve;});
  const channels=t.make({transportTimeoutMs:200,connectFeishu:async ()=>{
    const number=++connectionNumber;
    return {stop:async()=>{},send:async (text,_images,_thread,signal)=>{
      attempts.push({number,text,signal});
      if (text==='旧回复') await stalledOld;
      if (text==='新连接的慢回复') await stalledNew;
    }};
  }});
  let oldDelivery,newDelivery;
  try {
    await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'ou_owner',
      boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
    const state=(factId)=>t.storage.db.prepare("SELECT state FROM pika_channel_deliveries WHERE fact_id=?").get(factId)?.state;
    await channels.start();
    const old=t.message('feishu-old-reconnect','owner','answered',1_200,'旧回复');
    oldDelivery=channels.deliverNext('reply');
    await until(()=>attempts.length===1);
    assert.equal(await oldDelivery,true);
    assert.equal(state(old),'unknown');
    assert.equal(attempts[0].signal.aborted,true);
    assert.equal(await channels.deliverNext('reply'),false);

    await channels.stop();
    await channels.start();
    const fast=t.message('feishu-fast-reconnect','owner','answered',1_201,'新连接的快速回复');
    assert.equal(await channels.deliverNext('reply'),true,'the retired connection does not own the new lane');
    assert.equal(state(fast),'accepted');

    const slow=t.message('feishu-slow-reconnect','owner','answered',1_202,'新连接的慢回复');
    newDelivery=channels.deliverNext('reply');
    await until(()=>attempts.length===3);
    finishOld();
    await eventTurn();
    assert.equal(await newDelivery,true);
    assert.equal(state(slow),'unknown');
    assert.equal(state(old),'unknown','a late acknowledgment cannot overwrite the old unknown attempt');

    const later=t.message('feishu-later-reconnect','owner','answered',1_203,'新连接的下一条回复');
    assert.equal(await channels.deliverNext('reply'),false,'the retired call cannot free the new connection’s busy lane');
    assert.equal(state(later),undefined);
    finishNew();
    await eventTurn();
    assert.equal(await channels.deliverNext('reply'),true);
    assert.equal(state(later),'accepted');
    assert.equal(await channels.deliverNext('reply'),false);
    assert.deepEqual(attempts.map(({number,text})=>[number,text]),[
      [1,'旧回复'],[2,'新连接的快速回复'],[2,'新连接的慢回复'],[2,'新连接的下一条回复'],
    ]);
  } finally { finishOld();finishNew();await oldDelivery;await newDelivery;await channels.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true}); }
});

test('two observer instances cannot both hand the same outbound fact to Feishu', async () => {
  const t=await setup();
  const attempted=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const connectFeishu=async()=>({stop:async()=>{},send:async text=>{attempted.push(text);await gate;}});
  await writeFile(t.path,JSON.stringify({feishu:{appId:'fixture',appSecret:'fake',domain:'feishu',ownerOpenId:'owner-dm-id',
    boundAt:1_000,cursor:{messageAt:0,messageRowid:0,notice:0,sentNotices:[]}}}));
  const first=t.make({connectFeishu}),second=t.make({connectFeishu});
  try {
    await first.start();await second.start();
    t.message('dept-new','department','answered',2_000,'同一事实一条送达');
    const send=first.deliverNext();
    await until(()=>attempted.length===1);
    assert.equal(await second.deliverNext(),false);
    assert.equal(t.storage.db.prepare("SELECT state FROM pika_channel_deliveries WHERE fact_id='dept-new'").get().state,'sending');
    release();
    assert.equal(await send,true);
    assert.equal(t.storage.db.prepare("SELECT state FROM pika_channel_deliveries WHERE fact_id='dept-new'").get().state,'accepted');
    assert.deepEqual(attempted,['同一事实一条送达']);
  } finally {release();await first.stop();await second.stop();t.storage.close();await rm(t.folder,{recursive:true,force:true});}
});
