import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Governance } from './governance.js';

export const ticketTrashMigration = `
CREATE TABLE ticket_trash (
  owner_id TEXT NOT NULL, ticket_key TEXT NOT NULL, draft_id TEXT NOT NULL,
  source TEXT NOT NULL, destination TEXT NOT NULL, confirmation TEXT NOT NULL,
  device TEXT NOT NULL, inode TEXT NOT NULL, tree_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('moving','archived')),
  created_at INTEGER NOT NULL, PRIMARY KEY(owner_id,ticket_key), UNIQUE(owner_id,draft_id),
  FOREIGN KEY(owner_id,ticket_key) REFERENCES tickets(owner_id,key)
) STRICT;
`;

type Trash = { ticket_key: string; draft_id: string; source: string; destination: string;
  confirmation: string; device: string; inode: string; tree_digest: string; state: 'moving' | 'archived' };
type Candidate = { key: string; record_kind: string; record_id: string; title: string; workspace: string;
  directory: string | null; option_id: string | null; draft_state: string | null; job_state: string | null; job_reason: string | null;
  execution_lane: string | null; revision: number | null; updated_at: number | null };
type Denial = { status: 'denied'; reason: string };
const denied = (reason: string): Denial => ({ status: 'denied', reason });
const inside = (where: string, base: string) => where === base || where.startsWith(base + sep);
const stats = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

// Rename only a bounded tree of ordinary local files. Never follow a child symlink.
function manifest(root: string) {
  const hash = createHash('sha256');
  let files = 0, entries = 0;
  const walk = (path: string, depth: number): void => {
    if (++entries > 2000 || depth > 20) throw new Error('unsafe_draft_directory');
    const stat = stats(path);
    if (!stat || stat.isSymbolicLink() || basename(path) === '.git') throw new Error('unsafe_draft_directory');
    hash.update(JSON.stringify([path.slice(root.length), String(stat.dev), String(stat.ino), String(stat.size),
      String(stat.mtimeNs), String(stat.ctimeNs), String(stat.mode)]));
    if (stat.isFile()) files++;
    else if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path,name), depth+1);
    else throw new Error('unsafe_draft_directory');
  };
  walk(root, 0);
  return { digest: hash.digest('hex'), files };
}

export class TicketTrash {
  constructor(private readonly db: DatabaseSync, private readonly governance: Governance, private readonly owner: string) {}

  private journal(key: string) {
    return this.db.prepare('SELECT * FROM ticket_trash WHERE owner_id=? AND ticket_key=?').get(this.owner,key) as Trash | undefined;
  }

  private candidate(key: string) {
    return this.db.prepare(`SELECT t.key,t.record_kind,t.record_id,t.title,p.workspace,d.directory,d.option_id,
      d.state AS draft_state,j.state AS job_state,j.reason AS job_reason,j.execution_lane,j.revision,j.updated_at
      FROM tickets t JOIN projects p ON p.owner_id=t.owner_id AND p.id=t.project_id
      LEFT JOIN operations_drafts d ON d.owner_id=t.owner_id AND d.directive_id=t.record_id AND d.project_id=t.project_id
      LEFT JOIN operations_draft_jobs j ON j.owner_id=t.owner_id AND j.draft_id=t.record_id
      WHERE t.owner_id=? AND t.key=?`).get(this.owner,key) as Candidate | undefined;
  }

  private plan(key: string) {
    const c = this.candidate(key);
    if (!c) return denied('ticket_not_found');
    if (c.record_kind !== 'draft' || c.option_id !== 'owner' || c.execution_lane !== 'legacy') return denied('unsupported_ticket');
    if (!c.directory || c.draft_state === 'writing' || !['complete','blocked'].includes(c.job_state ?? '')
      || /unknown|not_confirmed|uncertain/.test(c.job_reason ?? ''))
      return denied('draft_not_terminal');
    const args = [this.owner,c.record_id] as const;
    if (this.db.prepare(`SELECT 1 FROM workspace_session_uses u JOIN workspace_sessions s
      ON u.owner_id=s.owner_id AND u.session_ref=s.id WHERE s.owner_id=? AND s.task_ref='draft:'||?
      AND u.state<>'finished'`).get(...args) || this.db.prepare(`SELECT 1 FROM execution_attempts WHERE owner_id=? AND domain='editorial' AND (task_id=?||':write' OR task_id=?||':review')
      AND state IN ('claimed','launch_committed','running','unknown')`).get(...args,c.record_id)
      || this.db.prepare(`SELECT 1 FROM operations_draft_assignments WHERE owner_id=? AND draft_id=?
        AND cancellation_state NOT IN ('none','cancelled')`).get(...args)
      || this.db.prepare(`SELECT 1 FROM content_reviews WHERE owner_id=? AND draft_id=? AND state IN ('running','unknown')`).get(...args))
      return denied('draft_not_terminal');
    if (this.db.prepare(`SELECT 1 FROM operations_publications WHERE owner_id=? AND draft_id=? AND
      (state NOT IN ('waiting','held') OR detail IN ('upload_outcome_unknown','cancelled_upload_outcome_unknown') OR coalesce(attempts,0)>0 OR media_id IS NOT NULL OR uploaded_revision IS NOT NULL)`).get(...args)
      || ['operations_channel_drafts','operations_publication_confirmations','operations_upload_attempts','operations_late_upload_receipts','operations_upload_reconciliations','article_links']
        .some(table => this.db.prepare(`SELECT 1 FROM ${table} WHERE owner_id=? AND draft_id=?`).get(...args)))
      return denied('external_effects_present');
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operations_draft_rewrites'").get()
      && this.db.prepare('SELECT 1 FROM operations_draft_rewrites WHERE owner_id=? AND draft_id=?').get(...args))
      return denied('unsupported_ticket');
    // First slice supports only one demonstrably generated owner-draft directory, not rewrites or worktrees.
    if (!/^draft-[0-9a-f-]{36}$/.test(c.record_id)
      || !new RegExp('^[0-9]{4}-[0-9]{2}-[0-9]{2}-owner-' + c.record_id.slice(-8) + '$').test(basename(c.directory)))
      return denied('unsafe_draft_directory');
    try {
      const drafts = join(realpathSync(c.workspace),'drafts');
      const source = join(drafts,basename(c.directory));
      if (realpathSync(drafts)!==drafts || realpathSync(c.directory)!==source || !stats(source)?.isDirectory()
        || stats(source)?.isSymbolicLink()) return denied('unsafe_draft_directory');
      for (const row of this.db.prepare('SELECT owner_id,directive_id,directory FROM operations_drafts').iterate()) {
        if (row.owner_id === this.owner && row.directive_id === c.record_id) continue;
        const path = String(row.directory);
        let canonical = resolve(path);
        try { canonical = realpathSync(path); } catch { /* check the registered path anyway */ }
        if (inside(canonical,source) || inside(source,canonical)) return denied('shared_draft_directory');
      }
      if (this.db.prepare(`SELECT 1 FROM workspace_sessions WHERE NOT (owner_id=? AND task_ref IS ('draft:'||?))
        AND (cwd=? OR substr(cwd,1,length(?)+1)=?||'/')`).get(...args,source,source,source))
        return denied('shared_draft_directory');
      const tree = manifest(source), stat = stats(source)!;
      const confirmation = createHash('sha256').update(JSON.stringify([this.owner,c.key,c.record_id,
        c.revision,c.updated_at,source,tree.digest])).digest('hex');
      return { status: 'ready' as const, title:c.title, files:tree.files, confirmation, source,
        destination:join(drafts,'.perpetua-ticket-trash',key+'-'+c.record_id.slice(-8)), draftId:c.record_id,
        device:String(stat.dev), inode:String(stat.ino), treeDigest:tree.digest };
    } catch { return denied('unsafe_draft_directory'); }
  }

  removed(key: string) { return Boolean(this.journal(key)); }

  pending() {
    return this.db.prepare(`SELECT z.ticket_key AS key,t.title,z.created_at AS startedAt FROM ticket_trash z
      JOIN tickets t ON t.owner_id=z.owner_id AND t.key=z.ticket_key WHERE z.owner_id=? AND z.state='moving'
      ORDER BY z.created_at DESC,z.ticket_key`).all(this.owner);
  }

  preview(key: string) {
    const prior = this.journal(key);
    if (prior?.state === 'archived') return denied('ticket_already_archived');
    if (prior) return {status:'ready' as const,title:this.candidate(key)?.title ?? key,confirmation:prior.confirmation,resuming:true};
    const plan = this.plan(key);
    if (plan.status === 'denied') return plan;
    return { status:'ready' as const, title:plan.title, files:plan.files, confirmation:plan.confirmation };
  }

  private finish(row: Trash) {
    const base=dirname(row.destination);
    try {
      // Symlinks, collisions, cross-device moves and missing paths fail closed. A crash after rename may
      // leave the journal in moving: device/inode verifies the same directory before settling it.
      if (realpathSync(dirname(row.source))!==dirname(row.source)) return denied('unsafe_draft_directory');
      if (!stats(base)) mkdirSync(base,{mode:0o700});
      const root=stats(base);
      if (!root?.isDirectory() || root.isSymbolicLink() || realpathSync(base)!==base || (root.mode & 0o077n)!==0n)
        return denied('unsafe_quarantine_directory');
      const ignore=join(base,'.gitignore');
      if (!stats(ignore)) writeFileSync(ignore,'*\n',{flag:'wx',mode:0o600});
      const original=stats(row.source), target=stats(row.destination);
      const matches=(stat: ReturnType<typeof stats>) => stat?.isDirectory() && !stat.isSymbolicLink()
        && String(stat.dev)===row.device && String(stat.ino)===row.inode;
      if (original) {
        if (target || !matches(original)) return denied('archive_path_changed');
        if (manifest(row.source).digest!==row.tree_digest) return denied('confirmation_changed');
        renameSync(row.source,row.destination);
      } else if (!matches(target)) return denied('archive_path_changed');
      this.governance.departmentTransaction(() => {
        this.db.prepare("UPDATE operations_draft_jobs SET state='blocked',reason='ticket_archived',retry_at=NULL WHERE owner_id=? AND draft_id=?")
          .run(this.owner,row.draft_id);
        this.db.prepare("UPDATE operations_publications SET state='held',detail='ticket_archived' WHERE owner_id=? AND draft_id=?")
          .run(this.owner,row.draft_id);
        this.db.prepare(`DELETE FROM ticket_focus WHERE owner_id=? AND ticket_key=?`).run(this.owner,row.ticket_key);
        this.db.prepare(`UPDATE department_reports SET superseded_at=? WHERE owner_id=? AND superseded_at IS NULL
          AND (fact_key=? OR EXISTS (SELECT 1 FROM json_each(json_extract(body,'$.evidenceRefs')) WHERE value=?))`)
          .run(Date.now(),this.owner,row.draft_id,row.draft_id);
        this.db.prepare("UPDATE ticket_trash SET state='archived' WHERE owner_id=? AND ticket_key=? AND state='moving'")
          .run(this.owner,row.ticket_key);
      });
      return {status:'archived' as const, key:row.ticket_key, recoverable:true};
    } catch { return denied('archive_move_failed'); }
  }

  archive(key: string, confirmation: string) {
    const prepared = this.governance.departmentTransaction(() => {
      const prior = this.journal(key);
      if (prior) return prior.confirmation===confirmation ? prior : denied('confirmation_changed');
      const plan = this.plan(key);
      if (plan.status==='denied') return plan;
      if (plan.confirmation!==confirmation) return denied('confirmation_changed');
      this.db.prepare(`INSERT INTO ticket_trash VALUES(?,?,?,?,?,?,?,?,?,'moving',?)`).run(this.owner,key,
        plan.draftId,plan.source,plan.destination,plan.confirmation,plan.device,plan.inode,plan.treeDigest,Date.now());
      return this.journal(key)!;
    });
    if ('reason' in prepared) return prepared;
    if (prepared.state==='archived') return {status:'archived' as const,key,recoverable:true};
    const result=this.finish(prepared);
    if (result.status==='denied') {
      // Release the reservation only while the original directory is still in place.
      // After rename, retain the journal so the next call can settle the move.
      try {
        const source=stats(prepared.source);
        if (source?.isDirectory() && String(source.dev)===prepared.device && String(source.ino)===prepared.inode)
          this.db.prepare("DELETE FROM ticket_trash WHERE owner_id=? AND ticket_key=? AND confirmation=? AND state='moving'")
            .run(this.owner,key,prepared.confirmation);
      } catch { /* An unreadable source still needs reconciliation. */ }
    }
    return result;
  }
}
