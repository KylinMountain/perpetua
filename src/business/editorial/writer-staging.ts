import { draftRoot } from './draft-files.js';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

// The DSH Desktop sandbox lets its file tools write the article folder, but its shell, browser and
// Node children cannot reach a TCC-protected folder such as ~/Documents. Screenshots and downloaded
// pictures therefore land in a temporary folder the sandbox may write; the daemon moves them into the
// article folder before anyone reads the delivery.
const folders = ['shots', 'sources'] as const;
const maxFiles = 200, maxBytes = 25 * 1024 * 1024;
const safeName = /^[\p{L}\p{N}_-][\p{L}\p{N} _.()-]{0,159}$/u;

function stagingRoot() {
  if (process.env.PERPETUA_WRITER_STAGING) return process.env.PERPETUA_WRITER_STAGING;
  // DSH's sandbox allows the system temp area, not the per-user TMPDIR of whichever process started the daemon.
  return process.platform === 'darwin' ? '/private/tmp/perpetua-writer' : join(tmpdir(), 'perpetua-writer');
}

// macOS folders whose privacy protection keeps sandboxed DSH children out even when they are the session's cwd.
const protectedFolders = ['Documents', 'Desktop', 'Downloads', join('Library', 'Mobile Documents')];

/** Staging is only for an article folder the Owner keeps under a protected macOS folder; any other folder he
 * sets for the project is written directly. */
export function needsWriterStaging(articleDirectory: string, home = homedir(), platform = process.platform) {
  if (platform !== 'darwin') return false;
  // macOS volumes are case-insensitive by default, and a project path may reach a protected folder through a link.
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  const article = real(articleDirectory).toLowerCase(), root = real(home).toLowerCase();
  return protectedFolders.some(folder => {
    const path = relative(join(root, folder.toLowerCase()), article);
    return path === '' || (!!path && !path.startsWith('..') && !path.startsWith(sep));
  });
}

/** One staging folder per article folder, so a fresh retry directory never inherits stale files. */
export function writerStagingDirectory(articleDirectory: string) {
  return join(stagingRoot(), createHash('sha256').update(articleDirectory).digest('hex').slice(0, 24));
}

export function prepareWriterStaging(articleDirectory: string) {
  const root = writerStagingDirectory(articleDirectory);
  for (const path of [stagingRoot(), root, ...folders.map(name => join(root, name))]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error('暂存目录不能使用符号链接。');
  }
  return root;
}

export function writerStagingNote(articleDirectory: string) {
  const root = writerStagingDirectory(articleDirectory);
  return '本机沙箱里，命令行、浏览器和脚本进程读写不了本篇交付目录（文件工具可以）。截图、下载的图片和抓取的来源文件先存到暂存目录：'
    + root + '/shots/ 和 ' + root + '/sources/，文件名就是最终文件名；正文里仍按 shots/NN-描述.png 引用。试拍和原始大图放在暂存目录别处，shots/ 只放正文要用的图。'
    + 'final.md、notes.md 等文字文件直接用文件工具写进交付目录。交稿时系统会把暂存目录里的文件搬进交付目录。'
    + '这一轮无人值守，不要申请提升沙箱权限，也不要等待批准。';
}

/** Move staged shots/sources into the article folder. Regular files only; the newest staged copy wins. */
export function importWriterStaging(articleDirectory: string) {
  const root = writerStagingDirectory(articleDirectory);
  if (!lstatSync(stagingRoot(),{throwIfNoEntry:false})?.isDirectory()
    || !lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) return 0;
  const article = draftRoot(articleDirectory);
  let moved = 0;
  for (const folder of folders) {
    if (!lstatSync(join(root,folder),{throwIfNoEntry:false})?.isDirectory()) continue;
    const destination = join(article,folder);
    const targetDirectory = lstatSync(destination,{throwIfNoEntry:false});
    if (targetDirectory && !targetDirectory.isDirectory()) continue;
    let names: string[];
    try { names = readdirSync(join(root, folder)); } catch { continue; }
    for (const name of names.sort()) {
      if (moved >= maxFiles) return moved;
      if (!safeName.test(name)) continue;
      const source = join(root, folder, name);
      const info = lstatSync(source, { throwIfNoEntry: false });
      if (!info?.isFile() || info.nlink !== 1 || info.size === 0 || info.size > maxBytes) continue;
      const target = join(destination, name);
      mkdirSync(destination, { recursive: true });
      if (!lstatSync(destination).isDirectory()) continue;
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (existing && (!existing.isFile() || existing.nlink !== 1)) continue;
      if (!existing || existing.size !== info.size || !readFileSync(target).equals(readFileSync(source))) copyFileSync(source, target);
      unlinkSync(source);
      moved++;
    }
  }
  return moved;
}
