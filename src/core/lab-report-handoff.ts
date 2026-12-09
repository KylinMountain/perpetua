import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type LabEditorialReport = {
  ticketKey: string; ideaId: string; explorationId: string; reportId: string;
  revision: number; ideaVersion: number; digest: string; body: Record<string, unknown>;
};

/**
 * A ticket name (or even a completed native turn) does not authorize an editorial source.
 * Only the current, accepted Lab report with a finished attempt and its exact original
 * responsibility scope can be attached. Call from the same transaction as editorial intake
 * or an adoption gate; callers must persist the returned version/digest, not only ticketKey.
 */
export function resolveLabEditorialReport(db: DatabaseSync, ownerId: string, ticketKey: string): LabEditorialReport | undefined {
  const row = db.prepare(`
    SELECT t.key AS ticketKey, r.idea_id AS ideaId, r.exploration_id AS explorationId,
      r.id AS reportId, r.revision, r.idea_version AS ideaVersion, r.digest, r.body
    FROM tickets t
    JOIN idea_explorations x ON x.owner_id=t.owner_id AND x.project_id=t.project_id AND x.id=t.record_id
    JOIN ideas i ON i.owner_id=x.owner_id AND i.id=x.idea_id
    JOIN idea_reports r ON r.owner_id=x.owner_id AND r.exploration_id=x.id AND r.idea_id=i.id AND r.id=i.latest_report_id
    JOIN idea_exploration_attempts a ON a.owner_id=x.owner_id AND a.exploration_id=x.id AND a.id=r.attempt_id
    JOIN dispatches d ON d.owner_id=x.owner_id AND d.project_id=x.project_id AND d.id=a.dispatch_id
    JOIN reservations b ON b.owner_id=x.owner_id AND b.project_id=x.project_id AND b.dispatch_id=d.id
    JOIN evaluations e ON e.owner_id=x.owner_id AND e.project_id=x.project_id AND e.dispatch_id=d.id AND e.task_id=a.task_id
    JOIN projects p ON p.owner_id=x.owner_id AND p.id=x.project_id
    JOIN project_department pd ON pd.owner_id=x.owner_id AND pd.project_id=x.project_id
    JOIN responsibilities m ON m.owner_id=x.owner_id AND m.project_id=x.project_id
    WHERE t.owner_id=? AND t.key=? AND t.record_kind='exploration' AND t.department='lab'
      AND x.finished_at IS NOT NULL AND x.stopped_at IS NULL AND r.idea_version=x.idea_version
      AND i.evidence_generation=x.evidence_generation
      AND ((i.state='proposed' AND i.version=r.idea_version)
        OR (i.state='converted' AND i.version=r.idea_version+1 AND (EXISTS(
          SELECT 1 FROM idea_decisions q WHERE q.owner_id=i.owner_id AND q.id=i.decision_id
          AND q.idea_id=i.id AND q.action='convert' AND q.idea_version=r.idea_version)
          OR EXISTS(SELECT 1 FROM decisions q WHERE q.actor_id=i.owner_id AND q.command_id=i.decision_id
            AND q.project_id=i.converted_project_id AND q.type='ConfirmCharter' AND q.verdict='allow'))))
      AND a.stage='research' AND a.finished_at IS NOT NULL AND d.state='succeeded'
      AND d.stop_requested_at IS NULL AND b.state='settled'
      AND e.verifier='laboratory:research-receipt' AND e.verdict='accepted' AND e.evidence_hash=r.digest AND e.artifact_ref=d.operation_id
      AND p.state='active' AND pd.department='lab' AND pd.stopped_at IS NULL
      AND m.charter_revision=x.charter_revision AND m.generation=x.responsibility_generation
      AND NOT EXISTS(SELECT 1 FROM responsibility_transfers u
        WHERE u.owner_id=x.owner_id AND u.project_id=x.project_id AND u.state='pending')`).get(ownerId, ticketKey);
  if (!row || typeof row.body !== 'string' || typeof row.digest !== 'string') return undefined;
  try {
    const body: unknown = JSON.parse(row.body);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    if (createHash('sha256').update(JSON.stringify(body)).digest('hex') !== row.digest) return undefined;
    return { ticketKey: String(row.ticketKey), ideaId: String(row.ideaId), explorationId: String(row.explorationId),
      reportId: String(row.reportId), revision: Number(row.revision), ideaVersion: Number(row.ideaVersion),
      digest: row.digest, body: body as Record<string, unknown> };
  } catch { return undefined; }
}
