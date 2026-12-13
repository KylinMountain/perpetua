import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

// PRs that deliver tickets (docs/29-tickets.md §7, docs/adr/003-tickets.md §6). The local `gh` lists each project's
// recent PRs; a PR whose branch name or title starts with a ticket key of that project is linked to the ticket. The
// recording and the auto-Done check happen in the engineering department, which owns the ticket's state.

export type PullRequest = { repo: string; number: number; title: string; headBranch: string; state: 'open' | 'merged' | 'closed';
  mergedAt: number | null; closedAt?: number | null; url: string };
export type GhRunner = (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>;

const listed = z.array(z.object({
  number: z.number().int().positive(), title: z.string().max(1000), headRefName: z.string().max(400),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']), mergedAt: z.string().nullable().optional(), closedAt: z.string().nullable().optional(),
  url: z.string().url(),
})).max(200);
const fields = 'number,title,headRefName,state,mergedAt,closedAt,url';

/** owner/name from a github.com PR URL. */
export function repoOf(url: string) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+/.exec(url);
  return match ? match[1]! : undefined;
}

/** The ticket key a PR names at the start of its branch or title; a key in the body is only a mention. */
export function linkedKey(pull: Pick<PullRequest, 'headBranch' | 'title'>): { key: string; source: 'branch' | 'title' } | undefined {
  const key = /^\[?([A-Z]{2,5}-\d{5,})(?!\d)/;
  const branch = key.exec(pull.headBranch);
  if (branch) return { key: branch[1]!, source: 'branch' };
  const title = key.exec(pull.title.trim());
  return title ? { key: title[1]!, source: 'title' } : undefined;
}

export function parsePullRequests(output: string): PullRequest[] {
  return listed.parse(JSON.parse(output)).flatMap(item => {
    const repo = repoOf(item.url);
    if (!repo) return [];
    const time = (value: string | null | undefined) => { const at = value ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : null; };
    return [{ repo, number: item.number, title: item.title, headBranch: item.headRefName, url: item.url,
      state: item.state === 'MERGED' ? 'merged' as const : item.state === 'CLOSED' ? 'closed' as const : 'open' as const,
      mergedAt: time(item.mergedAt), closedAt: time(item.closedAt) }];
  });
}

export const ghRunner: GhRunner = (cwd, args, signal) => new Promise((resolve, reject) => {
  execFile('gh', args, { cwd, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal, env: { ...process.env, GH_PROMPT_DISABLED: '1' } },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});

export const ticketSettlementAttempt = `LEFT JOIN engineering_delivery_attempts a
  ON a.owner_id=j.owner_id AND a.report_id=j.report_id AND a.attempt=j.attempt_count`;
export const ticketReadyForSettlement = `(j.state='in_review' OR
  (j.state='blocked' AND j.exit_confirmed=1 AND a.state='unknown' AND a.finished_at IS NOT NULL))`;

type Observer = { observePullRequests(projectId: string, pulls: PullRequest[], attemptsAtStart: ReadonlyMap<string, number>): { linked: number; changed: number } };

/** Daemon observer: every few minutes, and soon after a ticket's work hands back for a look, projects with an open
 * ticket or an open PR are checked once each. The newest PRs are listed to find new ones; linked PRs still open that
 * fell out of that list are asked about one by one, so a long-open PR's merge is still seen. */
export class TicketPullRequestWatcher {
  private lastRun = -Infinity;
  private lastAttempts = new Map<string, number>();

  constructor(private db: DatabaseSync, private owner: string, private delivery: Observer, private gh: GhRunner = ghRunner,
    private now: () => number = Date.now, private intervalMs = 5 * 60_000) {}

  async next(signal?: AbortSignal): Promise<boolean> {
    // Capture completed attempts before the first asynchronous GitHub read. Comparing attempt identities
    // also detects a hand-back that shares the same clock tick as the previous poll.
    const attemptsAtStart = new Map(this.db.prepare(`SELECT j.ticket_key,j.attempt FROM engineering_delivery j
      ${ticketSettlementAttempt}
      WHERE j.owner_id=? AND j.ticket_key IS NOT NULL AND ${ticketReadyForSettlement}`).all(this.owner)
      .map(row => [String(row.ticket_key), Number(row.attempt)]));
    const now = this.now();
    if (now - this.lastRun < this.intervalMs
      && ![...attemptsAtStart].some(([key, attempt]) => this.lastAttempts.get(key) !== attempt)) return false;
    this.lastRun = now;
    this.lastAttempts = attemptsAtStart;
    const projects = this.db.prepare(`SELECT DISTINCT t.project_id,p.workspace FROM tickets t
      JOIN projects p ON p.owner_id=t.owner_id AND p.id=t.project_id AND p.state='active'
      LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      LEFT JOIN engineering_delivery j ON j.owner_id=t.owner_id AND j.ticket_key=t.key
      WHERE t.owner_id=? AND t.record_kind='engineering' AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')
        AND (j.state NOT IN ('done','cancelled')
        OR EXISTS (SELECT 1 FROM ticket_pull_requests r WHERE r.owner_id=t.owner_id AND r.ticket_key=t.key AND r.observed_state='open'))`)
      .all(this.owner) as Array<{ project_id: string; workspace: string }>;
    const tracked = this.db.prepare(`SELECT r.repo,r.number FROM ticket_pull_requests r JOIN tickets t ON t.owner_id=r.owner_id AND t.key=r.ticket_key
      WHERE r.owner_id=? AND t.project_id=? AND r.observed_state='open' AND r.excluded_at IS NULL`);
    let changed = false;
    for (const project of projects) {
      if (signal?.aborted) break;
      let pulls: PullRequest[];
      // Without the discovery list we cannot tell whether a new PR appeared. Keep the previous project view.
      try {
        pulls = parsePullRequests(await this.gh(project.workspace, ['pr', 'list', '--state', 'all', '--limit', '100', '--json', fields], signal));
      } catch { continue; }
      const listed = new Set(pulls.map(pull => pull.repo + '#' + pull.number));
      for (const row of tracked.all(this.owner, project.project_id) as Array<{ repo: string; number: number }>) {
        if (signal?.aborted) break;
        if (listed.has(row.repo + '#' + row.number)) continue;
        try {
          pulls.push(...parsePullRequests('[' + await this.gh(project.workspace,
            ['pr', 'view', String(row.number), '--repo', row.repo, '--json', fields], signal) + ']'));
        } catch {
          // Keep this PR's last-known open state. It still prevents its ticket from auto-closing and is checked next poll.
        }
      }
      if (signal?.aborted) break;
      // One project's trouble (handed to another department meanwhile, a refused report) does not stop the others.
      try {
        const result = this.delivery.observePullRequests(project.project_id, pulls, attemptsAtStart);
        changed ||= result.linked + result.changed > 0;
      } catch { /* observed again at the next run */ }
    }
    return changed;
  }
}
