import type { DatabaseSync } from 'node:sqlite';

export function budgetExposure(db: DatabaseSync, ownerId: string, projectId?: string) {
  const row = db.prepare(`SELECT
      total(CASE WHEN state='settled' THEN used ELSE 0 END) AS settledUnits,
      total(CASE WHEN state='held' THEN amount ELSE 0 END) AS heldUnits,
      total(CASE WHEN state='pending_reconciliation' THEN amount ELSE 0 END) AS unknownUnits
    FROM reservations WHERE owner_id=?${projectId === undefined ? '' : ' AND project_id=?'}`)
    .get(...(projectId === undefined ? [ownerId] : [ownerId, projectId]));
  const settledUnits = Number(row?.settledUnits);
  const heldUnits = Number(row?.heldUnits);
  const unknownUnits = Number(row?.unknownUnits);
  return { settledUnits, heldUnits, unknownUnits, committedUnits: settledUnits + heldUnits + unknownUnits };
}
