import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { agentKinds, type AgentKind } from './agents.js';
import { id } from './domain.js';

const profile = z.strictObject({
  id: id.optional(), name: z.string().trim().min(1).max(64), department: z.enum(['engineering', 'operations']),
  instructions: z.string().trim().max(2000), runtime: z.enum(agentKinds).nullable(),
});
type TeamJob = { id: string; projectId: string; employeeId: string; goal: string; state: string;
  runtime: AgentKind | null; acceptedAt: number | null; detail: string | null;
  attempt: number; requestedRuntime: AgentKind | null; exitConfirmed: number };
type Employee = { id: string; name: string | null; department: string | null; instructions: string; runtime: AgentKind | null };
export type EmployeeSnapshot = Pick<Employee, 'id' | 'name' | 'instructions' | 'runtime'> & { defaultRuntime: AgentKind | null };
const fields = 'id,name,department,instructions,preferred_runtime AS runtime';

export class EmployeeTeam {
  constructor(private db: DatabaseSync, private owner: string) {}

  employee(id: string) {
    return this.db.prepare('SELECT ' + fields + ' FROM employees WHERE owner_id=? AND id=?').get(this.owner,id) as Employee | undefined;
  }

  snapshot(id: string, defaultRuntime: AgentKind | undefined): EmployeeSnapshot | null {
    const employee = this.employee(id);
    if (!employee) return null;
    const { name, instructions, runtime } = employee;
    return { id, name, instructions, runtime, defaultRuntime: defaultRuntime ?? null };
  }

  save(raw: unknown) {
    const data = profile.parse(raw);
    if (data.id) {
      const updated = this.db.prepare(`UPDATE employees SET name=?,department=?,instructions=?,preferred_runtime=?
        WHERE owner_id=? AND id=? AND (department IS NULL OR department=?)`)
        .run(data.name,data.department,data.instructions,data.runtime,this.owner,data.id,data.department).changes;
      return updated ? data.id : null;
    }
    const employeeId = randomUUID();
    this.db.prepare(`INSERT INTO employees(owner_id,id,created_at,is_default,name,department,instructions,preferred_runtime)
      VALUES (?,?,?,0,?,?,?,?)`).run(this.owner,employeeId,Date.now(),data.name,data.department,data.instructions,data.runtime);
    return employeeId;
  }

  overview() {
    const employees = this.db.prepare('SELECT ' + fields + ' FROM employees WHERE owner_id=? ORDER BY created_at,id').all(this.owner);
    const jobs = this.db.prepare(`SELECT j.report_id AS id,j.project_id AS projectId,j.employee_id AS employeeId,
      json_extract(j.goal,'$.goal') AS goal,j.actual_runtime AS runtime,j.worktree,j.attempt,j.requested_runtime AS requestedRuntime,j.exit_confirmed AS exitConfirmed,j.accepted_at AS acceptedAt,j.detail,
      CASE WHEN j.state='offered' AND (r.superseded_at IS NOT NULL OR json_extract(r.body,'$.decision.expiresAt')<=?
        OR EXISTS (SELECT 1 FROM project_directives x WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id
        AND json_extract(x.payload,'$.optionId')!='continue')) THEN 'closed' ELSE j.state END AS state
      FROM engineering_delivery j JOIN department_reports r ON r.owner_id=j.owner_id AND r.report_id=j.report_id
      WHERE j.owner_id=? AND j.employee_id IS NOT NULL ORDER BY j.rowid DESC`).all(Date.now(),this.owner) as TeamJob[];
    const history = this.db.prepare(`SELECT report_id AS jobId,attempt,runtime,detail,finished_at AS finishedAt
      FROM engineering_attempt_history WHERE owner_id=? ORDER BY report_id,attempt`).all(this.owner);
    const attempts = new Map<string, typeof history>();
    for (const row of history) {
      const key = String(row.jobId);
      if (!attempts.has(key)) attempts.set(key, []);
      attempts.get(key)!.push(row);
    }
    const drafts = this.db.prepare(`SELECT h.report_id AS reportId,h.draft_id AS draftId,h.employee_id AS employeeId,
      h.writer_runtime AS runtime,h.project_id AS projectId,json_extract(h.material,'$.goal') AS goal,j.stage,j.state,j.reason,d.directory
      FROM engineering_editorial_handoffs h JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id
      JOIN operations_drafts d ON d.owner_id=h.owner_id AND d.directive_id=h.draft_id WHERE h.owner_id=? ORDER BY h.rowid DESC`).all(this.owner);
    return { employees, drafts, jobs: jobs.map(job => ({ ...job, history: attempts.get(String(job.id)) ?? [] })) };
  }
}
