import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type Presentation = {
  kind: 'engineering' | 'publication' | 'report' | 'idea';
  subjectId: string; projectId: string; digest: string; label: string;
  payload: Record<string, unknown>;
};
export type ShownPresentation = Presentation & { id: string; messageId: string; shownAt: number };
export const presentationDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Capture a particular review attempt before the secretary describes it. Reading a newer attempt cannot approve it. */
export function engineeringPresentation(db: DatabaseSync, owner: string, reportId: string): Presentation | undefined {
  const row = db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='review'`)
    .get(owner, reportId);
  if (!row) return;
  const goal = JSON.parse(String(row.goal)) as { goal: string };
  const attempt = Number(row.attempt);
  return { kind: 'engineering', subjectId: reportId, projectId: String(row.project_id),
    digest: presentationDigest([reportId, attempt, row.goal, row.check_digest, row.evidence, row.artifact_summary,row.artifact_digest]),
    label: `工程验收：「${goal.goal}」，第 ${attempt} 次交付`,
    payload: { reportId, attempt, goal: goal.goal, artifactDigest: row.artifact_digest ?? null } };
}

export class SecretaryPresentations {
  constructor(private db: DatabaseSync, private owner: string, private now: () => number = Date.now) {}

  record(messageId: string, items: Presentation[]): ShownPresentation[] {
    return items.map(item => {
      const id = 'shown-' + randomUUID();
      this.db.prepare(`INSERT INTO secretary_presentations(owner_id,id,message_id,kind,subject_id,project_id,digest,body,shown_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,message_id,kind,subject_id,digest) DO NOTHING`)
        .run(this.owner,id,messageId,item.kind,item.subjectId,item.projectId,item.digest,JSON.stringify(item),this.now());
      const row = this.db.prepare(`SELECT id,message_id,shown_at FROM secretary_presentations
        WHERE owner_id=? AND message_id=? AND kind=? AND subject_id=? AND digest=?`)
        .get(this.owner,messageId,item.kind,item.subjectId,item.digest)!;
      return { ...item, id: String(row.id), messageId: String(row.message_id), shownAt: Number(row.shown_at) };
    });
  }

  pending(): ShownPresentation[] {
    return (this.db.prepare(`SELECT id,message_id,shown_at,body FROM secretary_presentations
      WHERE owner_id=? AND consumed_at IS NULL ORDER BY shown_at DESC,rowid DESC LIMIT 100`).all(this.owner))
      .map(row => ({ ...JSON.parse(String(row.body)) as Presentation, id: String(row.id),
        messageId: String(row.message_id), shownAt: Number(row.shown_at) }));
  }

  resolve(kind: Presentation['kind'], subjectId: string, shownId?: string): ShownPresentation | undefined {
    const matching = this.pending().filter(item => item.kind === kind && item.subjectId === subjectId
      && (shownId === undefined || item.id === shownId));
    // More than one version was shown: the answer must identify the actual question, never silently select newest.
    return new Set(matching.map(item => item.digest)).size === 1 ? matching[0] : undefined;
  }

  consume(item: ShownPresentation) {
    this.db.prepare(`UPDATE secretary_presentations SET consumed_at=?
      WHERE owner_id=? AND kind=? AND subject_id=? AND digest=? AND consumed_at IS NULL`)
      .run(this.now(),this.owner,item.kind,item.subjectId,item.digest);
  }
}
