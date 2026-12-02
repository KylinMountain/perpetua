import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Lists the Owner's skills in ~/.agents/skills for the settings page. Perpetua only reads this directory.

export const defaultSkillDirectory = () => join(homedir(), '.agents', 'skills');

export type Skill = { name: string; description: string; problem?: string };
export type SkillCatalog = { directory: string; skills: Skill[] };

const skillName = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

/** Reads `name` and `description` from SKILL.md frontmatter, including YAML block scalars (`|` and `>`). */
export function skillFrontmatter(text: string) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  const block = lines.slice(1, end < 0 ? undefined : end);
  const fields: Record<string, string> = {};
  for (let index = 0; index < block.length; index++) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(block[index]!);
    if (!match) continue;
    let value = match[2]!.trim();
    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith('>');
      const body: string[] = [];
      while (index + 1 < block.length && (/^\s/.test(block[index + 1]!) || block[index + 1] === '')) body.push(block[++index]!.trim());
      value = body.join(folded ? ' ' : '\n').trim();
    } else if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    fields[match[1]!] = value;
  }
  return { name: fields.name, description: fields.description };
}

export async function scanSkills(directory: string = defaultSkillDirectory()): Promise<SkillCatalog> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const skills: Skill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || !skillName.test(entry.name)) continue;
    const path = join(directory, entry.name);
    if (!(await stat(path).catch(() => undefined))?.isDirectory()) continue;
    const text = await readFile(join(path, 'SKILL.md'), 'utf8').catch(() => undefined);
    const front = text === undefined ? {} : skillFrontmatter(text);
    const problem = text === undefined ? '缺少 SKILL.md，Agent 不会加载它'
      : !front.description ? 'SKILL.md 没有 description，Agent 不知道何时用它'
      : front.name && front.name !== entry.name ? `SKILL.md 里的 name 是 ${front.name}，与目录名不一致` : undefined;
    skills.push({ name: entry.name, description: (front.description ?? '').slice(0, 600), ...(problem ? { problem } : {}) });
  }
  return { directory, skills };
}
