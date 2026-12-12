import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { DesignDeliberation, OwnerDecisionPreview } from '../dist/core/design-deliberation.js';

export async function previewServer() {
  const storage = await Storage.open(':memory:');
  const governance = new Governance(storage);
  const owner = 'preview-owner', project = 'topic-list', room = 'history';
  const created = governance.command(owner,{version:1,commandId:'preview-create',projectId:project,
    type:'CreateProject',payload:{title:'公众号选题',workspace:'/fixture/topic-list'}});
  if (created.verdict !== 'allow') throw new Error('Cannot create the isolated sample project');
  const store = new DesignDeliberation(storage.db, {owner, project});
  const materials = new Map();
  function freezeMaterial(days, searchable) {
    const body = JSON.stringify({days, searchable, dailyItems:10, monthlyTopic:true});
    const digest = createHash('sha256').update(body).digest('hex');
    materials.set(digest,body);
    return digest;
  }
  const proposal = {artifact:freezeMaterial(null,true), terms:{
    kind:'tradeoff', question:'选题列表默认展示最近几天？', scope:'只调整首屏列表',
    acceptance:'保留历史搜索，不改变自动推荐', evidence:'演示数据 · 检索测试覆盖了 90 天前的素材。',
    options:['最近 7 天','最近 30 天'],
  }};
  const {revision, issue} = store.apply(room,'小林','freeze',{kind:'freeze',lead:'小林',reviewers:['小周','阿禾'],proposal});
  // Each fixture checks a different property of the same frozen material.
  const seat = (reviewer, version) => store.runSeat(room,reviewer,version,() => true,async input => {
    const body = materials.get(input.proposal.artifact);
    if (createHash('sha256').update(body).digest('hex') !== input.proposal.artifact) throw new Error('Material changed');
    const material = JSON.parse(body);
    const result = {kind:input.kind,revision:input.revision};
    if (input.kind === 'review') {
      if (reviewer === '小周') Object.assign(result,{choice:0,evidence:'每天约 ' + material.dailyItems + ' 条，首屏更容易找到本周热点。'});
      else Object.assign(result,{choice:1,evidence:'月度专题不用手动回查，但要浏览约 ' + 30 * material.dailyItems + ' 条。'});
    } else {
      const checksList = reviewer === '小周';
      const accepted = checksList ? material.days === [7,30][input.expected] : material.searchable;
      const evidence = checksList ? '列表范围为 ' + material.days + ' 天' : accepted ? '旧选题仍可检索' : '搜索也被限制在列表时间内，旧选题无法找回。';
      Object.assign(result,{accepted,evidence});
    }
    return {session:input.session,result};
  });
  await Promise.all(['小周','阿禾'].map(reviewer => seat(reviewer,revision)));
  store.apply(room,'阿禾','reply',{kind:'rebut',revision,evidence:'搜索能找回旧素材，但需要先记得关键词。'});
  store.apply(room,'小林','ask',{kind:'closeDiscussion',revision,evidence:'旧选题都能搜索到。需要你决定日常浏览时，优先看热点还是兼顾月度专题。',
    escalation:{recommended:0,reason:'多数选题在当周完成。',consequence:'沿用当前的 30 天列表，其他工作照常进行。'}});
  const decisionPreview = new OwnerDecisionPreview(storage.db, owner, [{project, room}]);
  async function simulateReview(key, sequence) {
    const [timeline] = decisionPreview.timelines(project);
    if (timeline.key !== key || timeline.sequence !== sequence || timeline.phase !== 'revising') return false;
    const current = store.get(room,owner);
    const choice = current.decision?.choice;
    if (choice == null) return false;
    const artifact = freezeMaterial([7,30][choice],Boolean(current.lastRejection));
    const revised = store.apply(room,'小林','revise-' + sequence,{kind:'revise',revision:current.revision,
      proposal:{...proposal,artifact},appliedChoice:choice});
    for (const reviewer of revised.reviewers) {
      const result = await seat(reviewer,revised.revision);
      if (result.status !== 'accepted') return false;
    }
    return true;
  }
  const delivery = new EngineeringDelivery(storage.db, governance, owner, () => undefined);
  const token = randomUUID();
  const server = controlServer(governance, {ownerId:owner, token, delivery, decisionPreview, simulateReview});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const close = async () => {
    await new Promise(resolve => server.close(resolve));
    storage.close();
  };
  return {url, token, close, store, room, owner, project, issue, revision, proposal};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const preview = await previewServer();
  console.log('本地演示 · ' + preview.url + '/#/secretary\n临时令牌 ' + preview.token);
  process.once('SIGINT', preview.close);
}
