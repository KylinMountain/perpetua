import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

// What the business lead puts in front of the owner: where the last week's effort went, next to what it earned.
// Effort is read from the system (git commits in each workspace, tickets, model calls). Nothing records earnings yet,
// so the return column says so instead of guessing; 运营部 fills it in once it runs a product's numbers.
const windowDays = 7;
const commitCache = new Map<string, { at: number; count: number | null }>();

function commits(workspace: string, since: number, now: number): Promise<number | null> {
  const cached = commitCache.get(workspace);
  if (cached && now - cached.at < 10 * 60_000) return Promise.resolve(cached.count);
  return new Promise(resolve => {
    // Branches, remotes and tags only: --all also reads other worktrees' HEADs, which may sit in folders
    // a background service is not allowed to open, and then the whole count fails.
    execFile('git', ['-C', workspace, 'rev-list', '--count', '--no-merges', '--branches', '--remotes', '--tags',
      '--since=' + new Date(since).toISOString()],
      { timeout: 3000 }, (error, stdout) => {
        const count = error ? null : Number(String(stdout).trim());
        const value = Number.isFinite(count) ? count : null;
        commitCache.set(workspace, { at: now, count: value });
        resolve(value);
      });
  });
}

export type LedgerRow = { project: string; title: string; department: string; state: string; commits: number | null;
  tickets: number; calls: number; isNew: boolean; earnings: null; flag?: string };

export async function businessLedger(db: DatabaseSync, owner: string, now: number) {
  const since = now - windowDays * 86_400_000;
  const projects = db.prepare(`SELECT p.id,p.title,p.state,p.workspace,p.created_at,coalesce(d.department,'engineering') AS department,
    (SELECT count(*) FROM tickets t WHERE t.owner_id=p.owner_id AND t.project_id=p.id AND t.created_at>=?) AS tickets,
    (SELECT count(*) FROM department_calls c WHERE c.owner_id=p.owner_id AND c.project_id=p.id AND c.started_at>=?) AS calls
    FROM projects p LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
    WHERE p.owner_id=? AND d.stopped_at IS NULL`).all(since, since, owner) as
    { id: string; title: string; state: string; workspace: string; created_at: number; department: string; tickets: number; calls: number }[];
  const rows: LedgerRow[] = await Promise.all(projects.map(async p => {
    const count = p.workspace ? await commits(p.workspace, since, now) : null;
    const row: LedgerRow = { project: p.id, title: p.title, department: p.department, state: p.state, commits: count,
      tickets: Number(p.tickets), calls: Number(p.calls), isNew: p.created_at >= since, earnings: null };
    // Heavy effort with nothing on the return side is exactly what the business lead is there to point at.
    if ((count ?? 0) >= 20 || row.calls >= 20) row.flag = '本周投入很多，没有任何回报记录';
    return row;
  }));
  const active = rows.filter(r => (r.commits ?? 0) > 0 || r.tickets > 0 || r.calls > 0 || r.isNew)
    .sort((a, b) => ((b.commits ?? 0) + b.tickets * 5 + b.calls) - ((a.commits ?? 0) + a.tickets * 5 + a.calls));
  return {
    days: windowDays,
    rows: active,
    newProjects: rows.filter(r => r.isNew).map(r => ({ project: r.project, title: r.title })),
    quiet: rows.filter(r => r.department === 'business' && !active.includes(r)).map(r => ({ project: r.project, title: r.title })),
    totals: { commits: active.reduce((n, r) => n + (r.commits ?? 0), 0), projects: active.length, earnings: null },
  };
}
