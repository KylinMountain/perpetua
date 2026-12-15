import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contentReviewPrompt, freezeContent, verifyFrozenContent } from '../dist/business/editorial/content-review.js';

async function review(t, sources, markdown='这是给读者看的 Markdown 正文。') {
  const root=await mkdtemp(join(tmpdir(),'perpetua-review-source-projection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'sources'));
  await writeFile(join(root,'final.md'),markdown);
  await writeFile(join(root,'final.wx.html'),'<article>NOT_THE_REVIEW_RENDER</article>');
  for (const [name,content] of Object.entries(sources)) await writeFile(join(root,'sources',name),content);
  const topic={title:'验证证据范围',angle:'只审正文',urls:['https://example.invalid/known-source']};
  const frozen=await freezeContent(root,topic.title,topic);
  return {frozen, refreeze:()=>freezeContent(root,topic.title,topic), prompt:()=>contentReviewPrompt(frozen,'independent-source-test')};
}

const materials=prompt=>JSON.parse(prompt.split('\n冻结材料：\n').at(-1).split('\n\n材料到此为止')[0]);

test('review ignores copied layout disguised as a text or Markdown source, not legitimate plain evidence',async t=>{
  const fx=await review(t,{'layout.txt':'<!doctype html><article data-layout="TXT_LAYOUT">RENDERED_COPY</article>',
    'renamed.md':'\n# 排版副本\n<main data-marker="RENAMED_LAYOUT">RENAMED_RENDER</main>',
    'primary.txt':'来源：https://example.invalid/known-source\n原始记录：三月只试用过一次。'});
  const prompt=await fx.prompt();
  assert.doesNotMatch(prompt,/TXT_LAYOUT|RENDERED_COPY|RENAMED_LAYOUT|RENAMED_RENDER|NOT_THE_REVIEW_RENDER/);
  assert.match(prompt,/原始记录：三月只试用过一次/);
  assert.match(prompt,/这是给读者看的 Markdown 正文/);
});

test('DSH reviewer is asked for concrete tone edits and can verify public sources without receiving layout',async t=>{
  const fx=await review(t,{'primary.txt':'已冻结的第一手来源。'},'先记住一句话。');
  const prompt=await contentReviewPrompt(fx.frozen,'dsh-review-tone',undefined,true,'wechat-editorial-review');
  assert.match(prompt,/先加载 wechat-editorial-review skill/);
  assert.match(prompt,/连续原句、模式名称/);
  assert.match(prompt,/报告单列「AI 味」一节/);
  assert.match(prompt,/需要时可以看原帖、原文和评论区/);
  assert.match(prompt,/不审排版/);
  assert.doesNotMatch(prompt,/没有读文件、图片、联网/);
  assert.doesNotMatch(prompt,/NOT_THE_REVIEW_RENDER/);
  assert.equal(materials(prompt).markdown.text,'先记住一句话。');
});

test('renamed layout or image-only JSON cannot satisfy the required source evidence check',async t=>{
  const renamed=await review(t,{'layout.txt':'<article>仅有排版而非来源</article>'});
  await assert.rejects(renamed.prompt(),{code:'source_text_required'});
  const media=await review(t,{'media.json':JSON.stringify({imageData:'QkFTRTY0X01BUktFUg==',media:{caption:'这不是来源文字'}})});
  await assert.rejects(media.prompt(),{code:'source_text_required'});
});

test('decoded HTML text preserves legitimate evidence but drops escaped markup, hidden nodes and media',async t=>{
  const raw='<h1>保留 &amp; 核对</h1><script>HIDDEN_SCRIPT</script>'
    +'<pre>&lt;article data-layout=&quot;ESCAPED_MARKUP&quot;&gt;RAW_RENDER_IN_ENTITY&lt;/article&gt;</pre>'
    +'<p>结论只适用于本地样本。</p><img src="data:image/png;base64,DIRECT_DATA_MARKER">';
  const fx=await review(t,{'frozen-page.html':raw},'正文引用 <img alt="图示" src="data:image/png;base64,MARKDOWN_DATA"> 后继续。');
  const prompt=await fx.prompt();
  assert.doesNotMatch(prompt,/ESCAPED_MARKUP|RAW_RENDER_IN_ENTITY|HIDDEN_SCRIPT|DIRECT_DATA_MARKER|MARKDOWN_DATA|<article/);
  assert.match(prompt,/保留 & 核对/);
  assert.match(prompt,/结论只适用于本地样本/);
  const after=await fx.refreeze(), before=fx.frozen;
  assert.equal(before.version,2);
  assert.equal(after.packageDigest,before.packageDigest);
  assert.equal(materials(prompt).packageDigest,before.packageDigest);
  assert.equal(before.sources[0].digest,createHash('sha256').update(raw).digest('hex'));
  assert.deepEqual(await verifyFrozenContent(before),[]);
});

test('structured review sources keep Lab and engineering text but not arbitrary nested JSON or opaque image data',async t=>{
  const fx=await review(t,{
    'lab-LL-00001.json':JSON.stringify({ticketKey:'LL-00001',revision:3,digest:'a'.repeat(64),
      body:{summary:'实验室验证结论',facts:[{claim:'只有一个本地测试样本',source:'本地记录'}],unknowns:['没有线上结论'],
        recommendation:{action:'validate',reason:'未经外部复核'},media:{description:'NOT_A_TEXT_SOURCE'}}}),
    'engineering.json':JSON.stringify({reportId:'work-fixture',goal:'性能校验',report:'主路径通过，拒绝场景待核对。',
      artifact:{summary:'只交付本地测试',imageData:'QkFTRTY0X01BUktFUg=='}}),
    'provider.json':JSON.stringify({code:200,tweet:{text:'主帖原文',author:{name:'作者'},media:{url:'https://example.invalid/MEDIA_REF'},html:'<article>JSON_LAYOUT</article>'},
      raw:{text:'UNKNOWN_CONTAINER_TEXT'},title:'公开材料',description:'Q0FOQVJZX0VOQ09ERURfQkxPQg=='}),
  });
  const prompt=await fx.prompt();
  assert.doesNotMatch(prompt,/NOT_A_TEXT_SOURCE|QkFTRTY0X01BUktFUg|Q0FOQVJZX0VOQ09ERURfQkxPQg|JSON_LAYOUT|UNKNOWN_CONTAINER_TEXT|MEDIA_REF/);
  for (const text of ['实验室验证结论','只有一个本地测试样本','没有线上结论','未经外部复核','性能校验','主路径通过','只交付本地测试','主帖原文','公开材料','作者'])
    assert.ok(prompt.includes(text),text);
});

test('a structured source keeps the same evidence policy when its extension is changed',async t=>{
  const fx=await review(t,{'provider.txt':JSON.stringify({title:'朗读记录',text:'被明确标记的正文仍保留。',picture:'QkFTRTY0X01BUktFUg==',
    payload:{text:'NOT_EVIDENCE'},html:'<article>NOT_REAL_SOURCE</article>'})});
  const prompt=await fx.prompt();
  assert.match(prompt,/被明确标记的正文仍保留/);
  assert.doesNotMatch(prompt,/NOT_EVIDENCE|NOT_REAL_SOURCE|QkFTRTY0X01BUktFUg/);
});

test('wrapped opaque media lines are omitted while real digests and prose remain evidence',async t=>{
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptV'+('BAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA'.repeat(4));
  const file='证据：未发现生产环境问题。\nSHA256: '+'8fa9'.repeat(16)+'\n'
    +data.match(/.{1,64}/g).join('\n')+'\n仍需检查桌面端。';
  const fx=await review(t,{'plain.txt':file});
  const prompt=await fx.prompt();
  assert.doesNotMatch(prompt,/iVBORw0KGgo|QVFhcYGRobHB0eHy/);
  assert.ok(prompt.includes('8fa9'.repeat(16)));
  assert.match(prompt,/仍需检查桌面端/);
});

test('JSON attribution without evidence prose cannot by itself authorize a source-backed review',async t=>{
  const fx=await review(t,{'attribution.json':JSON.stringify({title:'示例标题',author:{name:'示例作者'},
    url:'https://example.invalid/source',media:{caption:'仍不是正文'}})});
  await assert.rejects(fx.prompt(),{code:'source_text_required'});
});

test('review opens with actionable findings, keeping the frozen receipt schema', async t => {
  const fx=await review(t, {'primary.txt':'可核实的一手材料。'});
  const prompt=await fx.prompt();
  assert.match(prompt, /^独立审阅这篇公众号稿/);
  assert.match(prompt, /「必须改」和「建议改」/);
  assert.match(prompt, /原句或小节、问题、依据和改法/);
  assert.match(prompt, /不审排版/);
  assert.match(prompt, /"status":"incomplete"/);
  assert.equal(materials(prompt).packageDigest,fx.frozen.packageDigest);
});

test('an unformatted report is adopted only when it reads this article; other answers stay rejected', async () => {
  const { parseReviewReceipt } = await import('../dist/business/editorial/content-review.js');
  const article = '# 下载要实名？\n\n十二月九日两位众议员提出了一项法案要求开源平台登记每一个上传或下载外国模型的人。\n\n新闻稿里一个罚款数字都没有而报道里的用户违规也没有定义。\n\n法案要登记的是第一跳也就是平台上的账户权重落到本地以后就不再经过那个账户。';
  const frozen = { packageDigest: 'f'.repeat(64) };
  const ownShape = JSON.stringify({ decision: 'revise', reasons: [
    '开头“十二月九日两位众议员提出了一项法案要求开源平台登记”可以更直接。',
    '“新闻稿里一个罚款数字都没有而报道里的用户违规也没有定义”这句要拆开说清来源。',
    '“法案要登记的是第一跳也就是平台上的账户”应该提前到第二节。' ], notes: '整体主线成立，篇幅偏长。'.repeat(20) });
  const adopted = parseReviewReceipt(ownShape, frozen, 'review-x', article);
  assert.equal(adopted.status, 'completed');
  assert.match(adopted.result.report, /没有按约定格式交回/);
  assert.match(adopted.result.report, /\*\*decision\*\*：revise/);
  const otherArticle = '# 审稿报告：另一篇关于价格战的文章\n\n' + '这篇文章说行业在撒谎，标题夸大，价格口径不统一，建议重写开头和结尾。'.repeat(12);
  assert.equal(parseReviewReceipt(otherArticle, frozen, 'review-x', article), undefined);
  assert.equal(parseReviewReceipt('How can I help you today?', frozen, 'review-x', article), undefined);
  assert.equal(parseReviewReceipt(ownShape, frozen, 'review-x'), undefined, 'without the article the strict receipt rule applies');
});

test('a reviewer whose provider drops long messages gets the article inline and sources as read-only files',async t=>{
  const fx=await review(t,{'primary.txt':'已冻结的第一手来源。'},'先记住一句话。');
  const prompt=await contentReviewPrompt(fx.frozen,'files-review',undefined,true,'wechat-editorial-review',{inlineSources:false});
  const sent=materials(prompt);
  assert.equal(sent.markdown.text,'先记住一句话。');
  assert.ok(sent.sources.length>=1);
  assert.ok(sent.sources.every(source=>source.text===undefined && source.file.startsWith(fx.frozen.access.root)));
  assert.match(prompt,/素材快照没有随本消息附上/);
  assert.doesNotMatch(prompt,/已冻结的第一手来源/);
});

test('a plain Markdown report is taken as written; a reply cut off in tool-call markup is not', async () => {
  const { parseReviewReceipt } = await import('../dist/business/editorial/content-review.js');
  const article = '# 下载要实名？\n\n十二月九日两位众议员提出了一项法案要求开源平台登记每一个上传或下载外国模型的人。\n\n新闻稿里一个罚款数字都没有而报道里的用户违规也没有定义。\n\n法案要登记的是第一跳也就是平台上的账户权重落到本地以后就不再经过那个账户。';
  const frozen = { packageDigest: 'f'.repeat(64) };
  const report = '# 审稿报告\n\n## 必须改\n\n1. “十二月九日两位众议员提出了一项法案要求开源平台登记”这句要补出处。\n2. “新闻稿里一个罚款数字都没有而报道里的用户违规也没有定义”拆成两句。\n3. “法案要登记的是第一跳也就是平台上的账户”提前。\n\n' + '整体主线成立，篇幅偏长，建议压缩中段。'.repeat(12);
  const adopted = parseReviewReceipt(report, frozen, 'review-x', article);
  assert.equal(adopted.status, 'completed');
  assert.equal(adopted.result.report, report, 'the requested format carries no label');
  const cutOff = report + '\n"].join("\\n");\nvoid report;\n<​/｜DSML｜ parameter>\n<​/｜DSML｜ invoke>';
  assert.equal(parseReviewReceipt(cutOff, frozen, 'review-x', article), undefined);
  assert.equal(parseReviewReceipt('无法完成：来源文件打不开。' + report, frozen, 'review-x', article), undefined);
});

test('a hard-linked omitted source is not advertised as a readable file; project aliases above drafts are allowed',async t=>{
  const base=await mkdtemp(join(tmpdir(),'review-file-links-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'project','drafts','a');
  await mkdir(join(root,'sources'),{recursive:true});
  await symlink(join(base,'project'),join(base,'alias'));
  await writeFile(join(root,'final.md'),'# Article');
  for(let i=0;i<33;i++) await writeFile(join(root,'sources',i+'.md'),'source-'+i);
  const freeze=()=>freezeContent(join(base,'alias','drafts','a'),'Article',{title:'Article',angle:'Topic',urls:[]});
  const frozen=await freeze();
  assert.equal(frozen.omittedSources.length,1);
  const omitted=frozen.omittedSources[0].path;
  await link(join(root,omitted),join(base,'other.md'));
  assert.ok((await verifyFrozenContent(frozen)).some(p=>p.path===omitted));
  await assert.rejects(contentReviewPrompt(frozen,'review-a'),{code:'not_a_file'});
  await assert.rejects(freeze(),{code:'not_a_file'});
});
