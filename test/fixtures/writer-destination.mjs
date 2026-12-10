import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// The fixture workload only trusts directories registered by a running write
// in its isolated database. The actual invocation must independently carry
// the destination in its cwd or in the explicit path field, not in prose.
export async function verifiedWriterDirectory(prompt, cwd, root, expected) {
  const fail = () => { throw new Error('Writer fixture: missing or wrong registered draft destination'); };
  const fields = [...prompt.matchAll(/^本篇交付目录：([^\r\n]+)\r?$/gm)];
  if (fields.length > 1) fail();
  const target = fields[0]?.[1] ?? cwd;
  const inside = relative(root, target);
  if (!isAbsolute(target) || !inside || inside === '..' || inside.startsWith('..' + sep)
    || isAbsolute(inside) || !expected.includes(target)) fail();
  if (await realpath(target).catch(() => null) !== target) fail();
  return target;
}

export async function fixtureWriterDirectory(prompt) {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const db = new DatabaseSync(join(root, 'data', 'employee.sqlite'), { readOnly: true });
  let expected;
  try {
    expected = db.prepare("SELECT d.directory FROM operations_drafts d JOIN operations_draft_jobs j ON j.owner_id=d.owner_id AND j.draft_id=d.directive_id WHERE j.stage='write' AND j.state='running'")
      .all().map(row => row.directory);
  } finally { db.close(); }
  return verifiedWriterDirectory(prompt, process.cwd(), root, expected);
}
