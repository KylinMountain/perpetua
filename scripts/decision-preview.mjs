import { randomUUID } from 'node:crypto';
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
  const owner = 'preview-owner', project = '公众号选题', room = 'history';
  const store = new DesignDeliberation(storage.db, {owner, project});
  const proposal = {artifact:'a'.repeat(64), terms:{
    kind:'tradeoff', question:'选题列表默认展示最近几天？', scope:'只调整首屏列表',
    acceptance:'保留历史搜索，不改变自动推荐', evidence:'演示数据 · 检索测试覆盖了 90 天前的素材。',
    options:['最近 7 天','最近 30 天'],
  }};
  const {revision, issue} = store.apply(room,'小林','freeze',{kind:'freeze',lead:'小林',reviewers:['小周','阿禾'],proposal});
  store.apply(room,'小周','first',{kind:'review',revision,choice:0,evidence:'每天约 10 条，首屏更容易找到本周热点。'});
  store.apply(room,'阿禾','second',{kind:'review',revision,choice:1,evidence:'月度专题不用手动回查，但要浏览约 300 条。'});
  store.apply(room,'阿禾','reply',{kind:'rebut',revision,evidence:'搜索能找回旧素材，但需要先记得关键词。'});
  store.apply(room,'小林','ask',{kind:'closeDiscussion',revision,evidence:'旧选题都能搜索到。需要你决定日常浏览时，优先看热点还是兼顾月度专题。',
    escalation:{recommended:0,reason:'多数选题在当周完成。',consequence:'沿用当前的 30 天列表，其他工作照常进行。'}});
  const decisionPreview = new OwnerDecisionPreview(storage.db, owner, [{project, room}]);
  const delivery = new EngineeringDelivery(storage.db, governance, owner, () => undefined);
  const token = randomUUID();
  const server = controlServer(governance, {ownerId:owner, token, delivery, decisionPreview});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const close = async () => {
    await new Promise(resolve => server.close(resolve));
    storage.close();
  };
  return {url, token, close, store, room, owner, issue, revision, proposal};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const preview = await previewServer();
  console.log('本地演示 · ' + preview.url + '/#/secretary\n临时令牌 ' + preview.token);
  process.once('SIGINT', preview.close);
}
