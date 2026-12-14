import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

// What the business lead puts in front of the owner: where the last week's effort went, next to what it earned.
// Effort is read from the system (git commits in each workspace, tickets, model calls). Nothing records earnings yet,
// so the return column says so instead of guessing; 运营部 fills it in once it runs a product's numbers.
const windowDays = 7;
type Repo = { top: string | null; count: number | null };
const repos = new Map<string, { at: number; value?: Repo; running?: boolean }>();
const queue: (() => Promise<void>)[] = [];
let busy = 0;
let idle: (() => void)[] = [];

const git = (args: string[]) => new Promise<string | null>(resolve =>
  execFile('git', args, { timeout: 3000 }, (error, stdout) => resolve(error ? null : String(stdout))));

// Counts run in the background, a few at a time, so the inbox never waits on git.
function pump() {
  while (busy < 4 && queue.length) {
    const job = queue.shift()!;
    busy++;
    void job().finally(() => { busy--; pump(); });
  }
  if (!busy && !queue.length) { const done = idle; idle = []; for (const resolve of done) resolve(); }
}
/** Resolves once no count is pending. For tests and callers that want settled numbers. */
export function ledgerSettled(): Promise<void> {
  return !busy && !queue.length ? Promise.resolve() : new Promise(resolve => idle.push(resolve));
}

async function count(workspace: string, since: number): Promise<Repo> {
  const top = (await git(['-C', workspace, 'rev-parse', '--show-toplevel']))?.trim() || null;
  if (!top) return { top: null, count: null };
  // Branches, remotes and tags, plus the HEAD of every worktree this service may open: agents often work on a
  // detached HEAD. --all would also read worktrees in folders a background service may not enter, and fail outright.
  const heads = (await git(['-C', top, 'worktree', 'list', '--porcelain']) ?? '').split('\n\n').flatMap(block => {
    const path = /^worktree (.+)$/m.exec(block)?.[1], head = /^HEAD ([0-9a-f]{40})$/m.exec(block)?.[1];
    if (!path || !head) return [];
    try { accessSync(path, constants.R_OK); return [head]; } catch { return []; }
  });
  const out = await git(['-C', top, 'rev-list', '--count', '--no-merges', '--branches', '--remotes', '--tags', ...new Set(heads),
    '--since=' + new Date(since).toISOString()]);
  const value = out === null ? null : Number(out.trim());
  return { top, count: Number.isFinite(value) ? value : null };
}

/** The last known count for a workspace; undefined while the first count is still running. */
function repo(workspace: string, since: number, now: number): Repo | undefined {
  const entry = repos.get(workspace);
  if (entry && (entry.running || now - entry.at < 10 * 60_000)) return entry.value;
  const next = { at: now, value: entry?.value, running: true };
  repos.set(workspace, next);
  queue.push(async () => {
    try { next.value = await count(workspace, since); }
    catch { next.value = { top: null, count: null }; }
    finally { next.running = false; }
  });
  pump();
  return entry?.value;
}

export type LedgerRow = { project: string; title: string; department: string; state: string; commits: number | null;
  counting: boolean; shared: number; tickets: number; calls: number; isNew: boolean; earnings: null; flag?: string };

export function businessLedger(db: DatabaseSync, owner: string, now: number) {
  const since = now - windowDays * 86_400_000;
  const projects = db.prepare(`SELECT p.id,p.title,p.state,p.workspace,p.created_at,coalesce(d.department,'engineering') AS department,
    (SELECT count(*) FROM tickets t WHERE t.owner_id=p.owner_id AND t.project_id=p.id AND t.created_at>=?) AS tickets,
    (SELECT count(*) FROM department_calls c WHERE c.owner_id=p.owner_id AND c.project_id=p.id AND c.started_at>=?) AS calls
    FROM projects p LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
    WHERE p.owner_id=? AND d.stopped_at IS NULL`).all(since, since, owner) as
    { id: string; title: string; state: string; workspace: string; created_at: number; department: string; tickets: number; calls: number }[];
  const found = projects.map(p => ({ p, r: p.workspace ? repo(p.workspace, since, now) : { top: null, count: null } }));
  const byTop = new Map<string, number>();
  for (const { r } of found) if (r?.top) byTop.set(r.top, (byTop.get(r.top) ?? 0) + 1);
  const rows: LedgerRow[] = found.map(({ p, r }) => {
    const row: LedgerRow = { project: p.id, title: p.title, department: p.department, state: p.state,
      commits: r?.count ?? null, counting: r === undefined, shared: r?.top ? (byTop.get(r.top) ?? 1) - 1 : 0,
      tickets: Number(p.tickets), calls: Number(p.calls), isNew: p.created_at >= since, earnings: null };
    // Heavy effort with nothing on the return side is exactly what the business lead is there to point at.
    if ((row.commits ?? 0) >= 20 || row.calls >= 20) row.flag = '本周投入很多，没有任何回报记录';
    return row;
  });
  const active = rows.filter(r => (r.commits ?? 0) > 0 || r.tickets > 0 || r.calls > 0 || r.isNew)
    .sort((a, b) => ((b.commits ?? 0) + b.tickets * 5 + b.calls) - ((a.commits ?? 0) + a.tickets * 5 + a.calls));
  // A repository shared by several projects counts once in the total.
  const counted = new Set<string>();
  let commits = 0;
  for (const { p, r } of found) {
    if (r?.count == null || !active.some(row => row.project === p.id)) continue;
    const key = r.top ?? p.id;
    if (counted.has(key)) continue;
    counted.add(key);
    commits += r.count;
  }
  return {
    days: windowDays,
    rows: active,
    counting: rows.some(r => r.counting),
    newProjects: rows.filter(r => r.isNew).map(r => ({ project: r.project, title: r.title })),
    quiet: rows.filter(r => r.department === 'business' && !active.includes(r)).map(r => ({ project: r.project, title: r.title })),
    totals: { commits, projects: active.length, earnings: null },
  };
}
