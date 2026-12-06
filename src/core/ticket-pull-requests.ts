import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

// PRs that deliver tickets (docs/29-tickets.md §7, docs/adr/003-tickets.md §6). The local `gh` lists each project's
// recent PRs; a PR whose branch name or title starts with a ticket key of that project is linked to the ticket. The
// recording and the auto-Done check happen in the engineering department, which owns the ticket's state.

export type PullRequest = { repo: string; number: number; title: string; headBranch: string; state: 'open' | 'merged' | 'closed';
  mergedAt: number | null; url: string };
export type GhRunner = (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>;

const listed = z.array(z.object({
  number: z.number().int().positive(), title: z.string().max(1000), headRefName: z.string().max(400),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']), mergedAt: z.string().nullable().optional(), url: z.string().url(),
})).max(200);
const fields = 'number,title,headRefName,state,mergedAt,url';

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
    const mergedAt = item.mergedAt ? Date.parse(item.mergedAt) : NaN;
    return [{ repo, number: item.number, title: item.title, headBranch: item.headRefName, url: item.url,
      state: item.state === 'MERGED' ? 'merged' as const : item.state === 'CLOSED' ? 'closed' as const : 'open' as const,
      mergedAt: Number.isFinite(mergedAt) ? mergedAt : null }];
  });
}

export const ghRunner: GhRunner = (cwd, args, signal) => new Promise((resolve, reject) => {
  execFile('gh', args, { cwd, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal, env: { ...process.env, GH_PROMPT_DISABLED: '1' } },
    (error, stdout) => error ? reject(error) : resolve(stdout));
});

type Observer = { observePullRequests(projectId: string, pulls: PullRequest[]): { linked: number; changed: number } };

/** Daemon observer: every few minutes, projects with an open ticket or an open PR are checked once each. */
export class TicketPullRequestWatcher {
  private lastRun = -Infinity;

  constructor(private db: DatabaseSync, private owner: string, private delivery: Observer, private gh: GhRunner = ghRunner,
    private now: () => number = Date.now, private intervalMs = 5 * 60_000) {}

  async next(signal?: AbortSignal): Promise<boolean> {
    if (this.now() - this.lastRun < this.intervalMs) return false;
    this.lastRun = this.now();
    const projects = this.db.prepare(`SELECT DISTINCT t.project_id,p.workspace FROM tickets t
      JOIN projects p ON p.owner_id=t.owner_id AND p.id=t.project_id AND p.state='active'
      LEFT JOIN engineering_delivery j ON j.owner_id=t.owner_id AND j.ticket_key=t.key
      WHERE t.owner_id=? AND t.record_kind='engineering' AND (j.state NOT IN ('done','cancelled')
        OR EXISTS (SELECT 1 FROM ticket_pull_requests r WHERE r.owner_id=t.owner_id AND r.ticket_key=t.key AND r.observed_state='open'))`)
      .all(this.owner) as Array<{ project_id: string; workspace: string }>;
    let changed = false;
    for (const project of projects) {
      if (signal?.aborted) break;
      let pulls: PullRequest[];
      // A failed query keeps what was observed before; nothing is marked closed for lack of an answer.
      try { pulls = parsePullRequests(await this.gh(project.workspace, ['pr', 'list', '--state', 'all', '--limit', '100', '--json', fields], signal)); }
      catch { continue; }
      const result = this.delivery.observePullRequests(project.project_id, pulls);
      changed ||= result.linked + result.changed > 0;
    }
    return changed;
  }
}
