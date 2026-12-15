import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export class DraftFileError extends Error {}

// Check the two article-owned components, not system aliases above the project (/tmp on macOS).
export function draftRoot(directory: string) {
  const parent = dirname(directory);
  if ((basename(parent) === 'drafts' && !lstatSync(parent).isDirectory()) || !lstatSync(directory).isDirectory())
    throw new DraftFileError('稿件目录不能使用符号链接。');
  return realpathSync(directory);
}

// Check *before* handing the folder to a writer: rejecting its output afterwards cannot
// undo an in-place edit of another article through a pre-existing link.
export function checkWriterFiles(directory: string, freshSources?: ReadonlyMap<string,string>) {
  const root = draftRoot(directory);
  let count = 0;
  const walk = (folder: string, depth: number) => {
    if (depth > 8) throw new DraftFileError('稿件目录层级过深。');
    for (const entry of readdirSync(join(root,folder), {withFileTypes:true})) {
      const name = join(folder,entry.name), path = join(root,name);
      const info = lstatSync(path);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)))
        throw new DraftFileError('稿件里有链接或特殊文件，请先换成本篇独立的普通文件：' + name);
      if (entry.name === '.DS_Store' && info.isFile()) continue;
      if (info.isFile() && ++count > 512) throw new DraftFileError('稿件目录包含过多文件。');
      if (freshSources && (info.isDirectory() ? name !== 'sources' : !freshSources.has(name)))
        throw new DraftFileError('重写目录已含其他文件，未启动写手。请核对后重新发起重写。');
      if (info.isDirectory()) {
        // Match the saved-file walk: browser profiles, tool caches etc. are not material.
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') walk(name,depth + 1);
      } else if (freshSources) {
        const expected = freshSources.get(name);
        if (expected === undefined || info.size !== Buffer.byteLength(expected) || readFileSync(path,'utf8') !== expected)
          throw new DraftFileError('重写目录里的材料与冻结来源不符。');
      }
    }
  };
  walk('',0);
}
