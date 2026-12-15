import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importWriterStaging, needsWriterStaging, prepareWriterStaging, writerStagingDirectory, writerStagingNote } from '../dist/business/editorial/writer-staging.js';

test('pictures staged outside a protected article folder move into its shots and sources', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'writer-staging-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.PERPETUA_WRITER_STAGING;
  process.env.PERPETUA_WRITER_STAGING = join(root, 'staging');
  t.after(() => { if (previous === undefined) delete process.env.PERPETUA_WRITER_STAGING; else process.env.PERPETUA_WRITER_STAGING = previous; });
  const article = join(root, '公众号', 'drafts', '2026-12-10-x');
  await mkdir(join(article, 'shots'), { recursive: true });
  await writeFile(join(article, 'shots', '01-tweet.png'), 'old shot');
  const staging = prepareWriterStaging(article);
  assert.equal(staging, writerStagingDirectory(article));
  assert.match(writerStagingNote(article), new RegExp(staging.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/shots/'));
  await writeFile(join(staging, 'shots', '01-tweet.png'), 'new shot');
  await writeFile(join(staging, 'shots', '02-截图.png'), 'chart');
  await writeFile(join(staging, 'sources', '00-main.md'), 'tweet text');
  await writeFile(join(root, 'secret'), 'not part of the delivery');
  await symlink(join(root, 'secret'), join(staging, 'shots', '03-link.png'));
  await writeFile(join(staging, 'shots', '.hidden'), 'skip');
  assert.equal(importWriterStaging(article), 3);
  assert.equal(await readFile(join(article, 'shots', '01-tweet.png'), 'utf8'), 'new shot');
  assert.equal(await readFile(join(article, 'shots', '02-截图.png'), 'utf8'), 'chart');
  assert.equal(await readFile(join(article, 'sources', '00-main.md'), 'utf8'), 'tweet text');
  assert.deepEqual((await readdir(join(article, 'shots'))).sort(), ['01-tweet.png', '02-截图.png']);
  assert.equal(importWriterStaging(article), 0, 'moved files are not imported twice');
  assert.notEqual(writerStagingDirectory(article + '-retry'), staging, 'a retry folder gets its own staging');
});

test('only an article folder under a protected macOS folder is staged', () => {
  const home = '/Users/owner';
  assert.equal(needsWriterStaging('/Users/owner/Documents/笔记/公众号/drafts/a', home, 'darwin'), true);
  assert.equal(needsWriterStaging('/Users/owner/Desktop/公众号', home, 'darwin'), true);
  assert.equal(needsWriterStaging('/Users/owner/Library/Mobile Documents/com~apple~CloudDocs/公众号', home, 'darwin'), true);
  assert.equal(needsWriterStaging('/Users/owner/公众号/drafts/a', home, 'darwin'), false, 'a folder he moved out is written directly');
  assert.equal(needsWriterStaging('/Volumes/mdata/公众号/drafts/a', home, 'darwin'), false);
  assert.equal(needsWriterStaging('/Users/owner/Documents-old/a', home, 'darwin'), false);
  assert.equal(needsWriterStaging('/Users/owner/Documents/a', home, 'linux'), false);
});

test('staging cannot move or overwrite another draft through linked directories or files', async t => {
  const root = await mkdtemp(join(tmpdir(),'staging-boundary-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const previous=process.env.PERPETUA_WRITER_STAGING;
  process.env.PERPETUA_WRITER_STAGING=join(root,'staging');
  t.after(()=>{ if(previous===undefined) delete process.env.PERPETUA_WRITER_STAGING; else process.env.PERPETUA_WRITER_STAGING=previous; });
  for (const kind of ['staged folder','target folder','target file','staged file']) await t.test(kind,async()=>{
    const article=join(root,kind,'a'), sibling=join(root,kind,'b');
    await mkdir(article,{recursive:true});
    await mkdir(sibling);
    const staging=prepareWriterStaging(article);
    const secret=join(sibling,'sibling.md'), from=join(staging,'sources','sibling.md'), to=join(article,'sources','sibling.md');
    await writeFile(secret,'other ticket');
    if(kind==='staged folder') {
      await rm(join(staging,'sources'),{recursive:true});
      await symlink(sibling,join(staging,'sources'));
    } else if(kind==='staged file') await link(secret,from);
    else await writeFile(from,'my ticket');
    if(kind==='target folder') await symlink(sibling,join(article,'sources'));
    if(kind==='target file') { await mkdir(join(article,'sources')); await link(secret,to); }
    assert.equal(importWriterStaging(article),0);
    assert.equal(await readFile(secret,'utf8'),'other ticket');
    if(kind.startsWith('staged')) await assert.rejects(readFile(to),{code:'ENOENT'});
    else assert.equal(await readFile(from,'utf8'),'my ticket');
  });
});
