import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { agentKinds, type AgentKind } from './agent-definitions.js';
import { id } from './domain.js';
import { EmployeeMemory, type EmployeeMemoryRecord } from './employee-memory.js';
import { engineeringIssueStatus } from './issue-status.js';

// Used by views that join an engineering job as j and its proposal report as r.
export const inactiveEngineeringOffer = `j.state='offered' AND (r.report_id IS NULL OR r.superseded_at IS NOT NULL
  OR json_extract(r.body,'$.decision.expiresAt')<=?
  OR EXISTS (SELECT 1 FROM project_directives x WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id
    AND json_extract(x.payload,'$.optionId')!='continue'))`;

export const employeeRoles = ['secretary','product','business_lead','engineer','qa','editor','reviewer','channel_operator','researcher','product_operator'] as const;
export type EmployeeRole = typeof employeeRoles[number];
export const employeeDepartments = ['secretary','engineering','operations','lab','business'] as const;
export type EmployeeDepartment = typeof employeeDepartments[number];
export const employeeStatuses = ['active','suspended','retired'] as const;
export type EmployeeStatus = typeof employeeStatuses[number];

// Every default role is a named colleague, so a new team can meet and take work out of the box.
// title is the earlier role-title name; untouched profiles that still carry it are renamed once.
export const defaultEmployeeProfiles: ReadonlyArray<{ role:EmployeeRole; department:EmployeeDepartment; name:string; title?:string; instructions:string }> = [
  { role:'secretary',department:'secretary',name:'Pika',instructions:'按老板已批准的目标、优先级和预算派工，跟进承诺及依赖，基于证据汇报；方向和新增授权交老板决定。' },
  // Sits with the secretary because priorities span every department. Ranks and recommends only.
  { role:'product',department:'secretary',name:'程远',instructions:'跨研发、运营和实验室排定项目优先级，说清为谁做、值不值得、先做什么和不做什么，把老板的想法整理成能执行的需求；只提建议和排序，不派工、不批准，方向与取舍交老板决定。' },
  // Sits with the secretary and comes uninvited: where the time goes versus what it earns, who pays for a new idea.
  { role:'business_lead',department:'secretary',name:'周衡',instructions:'盯住投入和回报：每周对比各项目花掉的时间、提交和调用与它带来的用户、收入和读者；有新项目或新想法时先问谁会用、现在怎么解决、会不会付钱、不写代码能不能先验证；在每次战略会上给出变现路径和第一个客户。主动搜索市场和同类产品找证据。只提建议，不派工、不批准。' },
  { role:'engineer',department:'engineering',name:'陈墨',title:'研发工程师',instructions:'复现问题、实现修复并自测；做完说清改了什么、怎么看效果、还有什么没做完。' },
  { role:'qa',department:'engineering',name:'小乔',title:'QA',instructions:'在独立上下文核查冻结版本和验收标准，记录通过、失败与未覆盖项；不得修改受检产物或代替作者自验收。' },
  { role:'editor',department:'operations',name:'林晓',title:'内容编辑',instructions:'按写作 skill 把选题写成有版本的稿件：读原帖、评论区和老板给的材料，写读者读得下去的文章；不做事实核实，正文不写核实过程。' },
  { role:'reviewer',department:'operations',name:'许言',title:'内容审稿人',instructions:'独立审阅指定稿件版本：读者读不读得下去、主线与取舍、配图和 AI 味，给出有原文和改法的意见；不核实事实，不替作者改稿或批准发布。' },
  { role:'channel_operator',department:'operations',name:'方宁',title:'渠道运营',instructions:'围绕渠道目标提出候选和排期，按授权办理渠道操作，核对数据口径并复盘；不自动选题、公开发表或推断因果。' },
  { role:'product_operator',department:'business',name:'江屿',instructions:'运营已经上线的产品：盯可用性、用户与活跃、捐赠与收入、用户反馈；异常立刻报给秘书，每周汇总一次并给出继续、只维护或收尾的建议。默认只读，需要修改交研发部开单，等老板确认；不自动上线收费功能。' },
  { role:'researcher',department:'lab',name:'阿禾',title:'研究／探索员',instructions:'把已授权的想法拆成可验证问题，查一手证据并在预算、期限和停止条件内研究；交付结论、未知和继续或搁置建议。' },
];
const roleDepartment = (role: EmployeeRole) => defaultEmployeeProfiles.find(item => item.role === role)!.department;
const departmentRole: Record<EmployeeDepartment,EmployeeRole> = { secretary:'secretary',engineering:'engineer',operations:'editor',lab:'researcher',business:'product_operator' };
const defaultTeams = [
  { id:'engineering',department:'engineering',name:'研发团队',role:'engineer' },
  { id:'operations',department:'operations',name:'内容创作部',role:'channel_operator' },
  { id:'lab',department:'lab',name:'实验室探索团队',role:'researcher' },
  { id:'business',department:'business',name:'运营部',role:'product_operator' },
] as const;

const profile = z.strictObject({
  id: id.optional(), name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]*$/u, 'single_line'), department: z.enum(employeeDepartments),
  instructions: z.string().trim().max(2000), runtime: z.enum(agentKinds).nullable(),
  role: z.enum(employeeRoles).nullable().optional(), roles: z.array(z.enum(employeeRoles)).max(10).optional(),
  expectedVersion: z.number().int().positive().optional(),
});
type TeamJob = { id: string; projectId: string; employeeId: string; goal: string; ticketKey: string | null; state: string;
  runtime: AgentKind | null; acceptedAt: number | null; detail: string | null; waitReason: string | null;
  attempt: number; requestedRuntime: AgentKind | null; exitConfirmed: number };
export type Employee = { id:string; name:string | null; department:EmployeeDepartment | null; instructions:string;
  runtime:AgentKind | null; role:EmployeeRole | null; roles:EmployeeRole[]; status:EmployeeStatus; version:number; updatedAt:number };
export type EmployeeSnapshot = Pick<Employee,'id'|'name'|'instructions'|'runtime'|'role'|'roles'|'department'|'status'|'version'>
  & { defaultRuntime:AgentKind | null; memories?:EmployeeMemoryRecord[] };
export type DepartmentTeam = { id:string; name:string; department:EmployeeDepartment; defaultEmployeeId:string | null;
  enabled:number; version:number; updatedAt:number };
export type RecipientResolution = { status:'resolved'; employeeId:string; teamId?:string; role:EmployeeRole | null; employee:Employee }
  | { status:'denied'; reason:string; candidateIds?:string[] };
export type PendingEmployeeWork = { kind:string; id:string; projectId:string | null };
const fields = 'id,name,department,instructions,preferred_runtime AS runtime,role,status,version,updated_at AS updatedAt';

export class EmployeeTeam {
  readonly memories: EmployeeMemory;
  constructor(private db: DatabaseSync, private owner: string, private now: () => number = Date.now) {
    this.memories = new EmployeeMemory(db,owner,now);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT employee_team_change');
    try { const result = fn(); this.db.exec('RELEASE employee_team_change'); return result; }
    catch (error) { this.db.exec('ROLLBACK TO employee_team_change; RELEASE employee_team_change'); throw error; }
  }

  private event(employeeId:string,version:number,kind:string,detail:unknown) {
    this.db.prepare('INSERT INTO employee_profile_events(owner_id,employee_id,version,kind,detail,created_at) VALUES (?,?,?,?,?,?)')
      .run(this.owner,employeeId,version,kind,JSON.stringify(detail),this.now());
  }

  /** Explicit startup/migration step. Existing defaults, including disabled or
   * retired ones, are never repaired by creating a replacement employee. */
  initializeDefaults() {
    this.transaction(() => {
      const now = this.now();
      for (const item of defaultEmployeeProfiles) {
        if (this.db.prepare('SELECT 1 FROM employee_role_defaults WHERE owner_id=? AND role=?').get(this.owner,item.role)) continue;
        // Only an explicit role qualifies. A name or a department alone cannot
        // tell us who performed a historical action or should inherit a job.
        const existing = this.db.prepare(`SELECT DISTINCT e.id FROM employees e LEFT JOIN employee_roles r
          ON r.owner_id=e.owner_id AND r.employee_id=e.id WHERE e.owner_id=? AND e.department=? AND (e.role=? OR r.role=?)
          ORDER BY e.created_at,e.id`).all(this.owner,item.department,item.role,item.role);
        let employeeId:string | null = existing.length === 1 ? String(existing[0].id) : null;
        if (!existing.length) {
          employeeId = randomUUID();
          this.db.prepare(`INSERT INTO employees(owner_id,id,created_at,is_default,name,department,instructions,preferred_runtime,role,updated_at)
            VALUES (?,?,?,0,?,?,?,NULL,?,?)`).run(this.owner,employeeId,now,item.name,item.department,item.instructions,item.role,now);
          this.event(employeeId,1,'default_created',{ role:item.role });
        }
        if (employeeId) this.db.prepare('INSERT INTO employee_roles(owner_id,employee_id,role,assigned_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
          .run(this.owner,employeeId,item.role,now);
        this.db.prepare('INSERT INTO employee_role_defaults(owner_id,role,employee_id,enabled,updated_at) VALUES (?,?,?,?,?)')
          .run(this.owner,item.role,employeeId,employeeId ? 1 : 0,now);
      }
      for (const item of defaultEmployeeProfiles) {
        if (!item.title) continue;
        const current = this.db.prepare(`SELECT e.id,e.version FROM employee_role_defaults d JOIN employees e ON e.owner_id=d.owner_id AND e.id=d.employee_id
          WHERE d.owner_id=? AND d.role=? AND e.name=? AND NOT EXISTS (SELECT 1 FROM employee_profile_events v
            WHERE v.owner_id=e.owner_id AND v.employee_id=e.id AND v.kind='profile_updated')`).get(this.owner,item.role,item.title);
        if (!current) continue;
        // The name is presentation only. Keeping the version leaves in-flight guards and meeting seats valid;
        // the rename cannot repeat because the name no longer equals the role title.
        this.db.prepare('UPDATE employees SET name=?,updated_at=? WHERE owner_id=? AND id=? AND version=?')
          .run(item.name,now,this.owner,current.id,current.version);
      }
      for (const item of defaultTeams) {
        const employee = this.db.prepare('SELECT employee_id FROM employee_role_defaults WHERE owner_id=? AND role=?')
          .get(this.owner,item.role);
        this.db.prepare(`INSERT INTO employee_teams(owner_id,id,name,department,default_employee_id,updated_at)
          VALUES (?,?,?,?,?,?) ON CONFLICT(owner_id,id) DO NOTHING`)
          .run(this.owner,item.id,item.name,item.department,employee?.employee_id ?? null,now);
      }
      // New installations use the secretary for the pre-existing default
      // responsibility identity. Legacy identities and responsibilities stay.
      if (!this.db.prepare('SELECT 1 FROM employees WHERE owner_id=? AND is_default=1').get(this.owner)) {
        const secretary = this.db.prepare('SELECT employee_id FROM employee_role_defaults WHERE owner_id=? AND role=?')
          .get(this.owner,'secretary');
        if (secretary?.employee_id) this.db.prepare('UPDATE employees SET is_default=1 WHERE owner_id=? AND id=?')
          .run(this.owner,secretary.employee_id);
      }
    });
    return this.overview();
  }

  employee(id: string) {
    const employee = this.db.prepare('SELECT ' + fields + ' FROM employees WHERE owner_id=? AND id=?').get(this.owner,id) as Omit<Employee,'roles'> | undefined;
    if (!employee) return undefined;
    const roles = this.db.prepare('SELECT role FROM employee_roles WHERE owner_id=? AND employee_id=? ORDER BY role').all(this.owner,id);
    return { ...employee,roles:[...new Set([...(employee.role ? [employee.role] : []),...roles.map(row => row.role as EmployeeRole)])] };
  }

  snapshot(id: string, defaultRuntime: AgentKind | undefined, projectId?: string): EmployeeSnapshot | null {
    const employee = this.employee(id);
    if (!employee) return null;
    const { name,instructions,runtime,department,role,roles,status,version } = employee;
    return { id,name,instructions,runtime,department,role,roles,status,version,defaultRuntime:defaultRuntime ?? null,
      ...(projectId === undefined ? {} : { memories:this.memories.recall(id,projectId) }) };
  }

  save(raw: unknown) {
    const data = profile.parse(raw);
    return this.transaction(() => {
      const old = data.id ? this.employee(data.id) : undefined;
      if (data.id && (!old || (old.department !== null && old.department !== data.department)
        || (data.expectedVersion !== undefined && data.expectedVersion !== old.version))) return null;
      // The legacy create form represented an engineer or editor. Apply that
      // meaning only to a new command, never to an unclaimed historical row.
      const role = data.role !== undefined ? data.role : old ? old.role : data.roles?.[0] ?? departmentRole[data.department];
      const roles = [...new Set(data.roles ?? (data.role !== undefined ? (role ? [role] : []) : old?.roles ?? (role ? [role] : [])))];
      if (role && !roles.includes(role)) roles.push(role);
      if (roles.some(value => roleDepartment(value) !== data.department)) return null;
      if (old && old.roles.some(value => !roles.includes(value) && this.db.prepare(`SELECT 1 FROM employee_role_defaults
        WHERE owner_id=? AND role=? AND employee_id=? AND enabled=1`).get(this.owner,value,old.id))) return null;
      const employeeId = old?.id ?? randomUUID();
      const now = this.now();
      if (old) this.db.prepare(`UPDATE employees SET name=?,department=?,instructions=?,preferred_runtime=?,role=?,version=version+1,updated_at=?
        WHERE owner_id=? AND id=? AND version=?`).run(data.name,data.department,data.instructions,data.runtime,role,now,this.owner,employeeId,old.version);
      else this.db.prepare(`INSERT INTO employees(owner_id,id,created_at,is_default,name,department,instructions,preferred_runtime,role,updated_at)
        VALUES (?,?,?,0,?,?,?,?,?,?)`).run(this.owner,employeeId,now,data.name,data.department,data.instructions,data.runtime,role,now);
      this.db.prepare('DELETE FROM employee_roles WHERE owner_id=? AND employee_id=?').run(this.owner,employeeId);
      for (const value of roles) this.db.prepare('INSERT INTO employee_roles(owner_id,employee_id,role,assigned_at) VALUES (?,?,?,?)')
        .run(this.owner,employeeId,value,now);
      this.event(employeeId,old ? old.version + 1 : 1,old ? 'profile_updated' : 'created',{ department:data.department,roles });
      return employeeId;
    });
  }

  teams(): DepartmentTeam[] {
    return this.db.prepare(`SELECT id,name,department,default_employee_id AS defaultEmployeeId,enabled,version,updated_at AS updatedAt
      FROM employee_teams WHERE owner_id=? ORDER BY id`).all(this.owner) as DepartmentTeam[];
  }

  setRoleDefault(raw:unknown): boolean {
    const data = z.strictObject({ role:z.enum(employeeRoles),employeeId:id.nullable(),enabled:z.boolean().default(true),
      expectedVersion:z.number().int().positive().optional() }).parse(raw);
    return this.transaction(() => {
      const employee = data.employeeId ? this.employee(data.employeeId) : undefined;
      if (data.enabled && (!employee || employee.status !== 'active' || !employee.roles.includes(data.role))) return false;
      if (data.employeeId && (!employee || !employee.roles.includes(data.role))) return false;
      const old = this.db.prepare('SELECT version FROM employee_role_defaults WHERE owner_id=? AND role=?').get(this.owner,data.role);
      if (data.expectedVersion !== undefined && Number(old?.version) !== data.expectedVersion) return false;
      this.db.prepare(`INSERT INTO employee_role_defaults(owner_id,role,employee_id,enabled,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(owner_id,role) DO UPDATE SET employee_id=excluded.employee_id,enabled=excluded.enabled,
        version=employee_role_defaults.version+1,updated_at=excluded.updated_at`)
        .run(this.owner,data.role,data.employeeId,data.enabled ? 1 : 0,this.now());
      return true;
    });
  }

  setTeamDefault(raw:unknown): boolean {
    const data = z.strictObject({ teamId:id,employeeId:id.nullable(),enabled:z.boolean().default(true),
      expectedVersion:z.number().int().positive().optional() }).parse(raw);
    return this.transaction(() => {
      const team = this.teams().find(item => item.id === data.teamId);
      const employee = data.employeeId ? this.employee(data.employeeId) : undefined;
      if (!team || (data.expectedVersion !== undefined && team.version !== data.expectedVersion)) return false;
      if (data.enabled && (!employee || employee.status !== 'active')) return false;
      if (data.employeeId && (!employee || employee.department !== team.department)) return false;
      return this.db.prepare(`UPDATE employee_teams SET default_employee_id=?,enabled=?,version=version+1,updated_at=?
        WHERE owner_id=? AND id=? AND version=?`).run(data.employeeId,data.enabled ? 1 : 0,this.now(),this.owner,team.id,team.version).changes > 0;
    });
  }

  /** Recipient resolution is routing, not project authorization. Callers must
   * keep their existing project/mandate checks before starting any execution. */
  resolveRecipient(raw:unknown): RecipientResolution {
    const data = z.strictObject({ employeeId:id.optional(),teamId:id.optional(),role:z.enum(employeeRoles).optional(),
      excludeEmployeeIds:z.array(id).max(100).default([]) }).parse(raw);
    const denied = (reason:string,candidateIds?:string[]):RecipientResolution => ({ status:'denied',reason,...(candidateIds ? { candidateIds } : {}) });
    const team = data.teamId ? this.teams().find(item => item.id === data.teamId) : undefined;
    if (data.teamId && (!team || !team.enabled)) return denied('team_unavailable');
    if (team && data.role && roleDepartment(data.role) !== team.department) return denied('role_department_mismatch');
    const choose = (employeeId:string):RecipientResolution => {
      const employee = this.employee(employeeId);
      if (!employee) return denied('employee_not_found');
      if (employee.status !== 'active') return denied('employee_' + employee.status);
      if (!employee.name?.trim()) return denied('employee_not_named');
      if (data.excludeEmployeeIds.includes(employee.id)) return denied('independent_employee_required');
      if (team && employee.department !== team.department) return denied('employee_not_in_team');
      if (data.role && !employee.roles.includes(data.role)) return denied('employee_role_mismatch');
      return { status:'resolved',employeeId:employee.id,...(team ? { teamId:team.id } : {}),role:data.role ?? employee.role,employee };
    };
    if (data.employeeId) return choose(data.employeeId);
    if (team && !data.role) return team.defaultEmployeeId ? choose(team.defaultEmployeeId) : denied('team_intake_unassigned');
    if (!data.role) return denied('recipient_required');
    // A team-addressed work order keeps its explicitly chosen intake when that
    // member holds the requested role. Supporting roles (QA/reviewer) still use
    // their own configured recipient, with author exclusion applied below.
    if (team?.defaultEmployeeId && this.employee(team.defaultEmployeeId)?.roles.includes(data.role)
      && !data.excludeEmployeeIds.includes(team.defaultEmployeeId)) return choose(team.defaultEmployeeId);
    const configured = this.db.prepare('SELECT employee_id,enabled FROM employee_role_defaults WHERE owner_id=? AND role=?')
      .get(this.owner,data.role);
    if (configured && !configured.enabled) return denied('role_disabled');
    if (configured?.employee_id) {
      // An author cannot independently verify their own artifact. If the
      // configured default is excluded, a sole independent colleague can help.
      if (!data.excludeEmployeeIds.includes(String(configured.employee_id))) return choose(String(configured.employee_id));
    }
    const candidates = (this.db.prepare('SELECT id FROM employees WHERE owner_id=? AND status=? ORDER BY id').all(this.owner,'active'))
      .map(row => this.employee(String(row.id))!).filter(employee => employee.name?.trim() && employee.roles.includes(data.role!)
        && !data.excludeEmployeeIds.includes(employee.id) && (!team || employee.department === team.department));
    if (candidates.length === 1) return choose(candidates[0].id);
    return denied(candidates.length ? 'recipient_ambiguous' : 'no_eligible_employee',candidates.map(employee => employee.id));
  }

  private hasTable(name:string) { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?").get(name); }
  private hasColumn(table:string,column:string) { return this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,column); }

  /** Reads each execution path's own durable facts. It never transfers jobs or
   * drops an unknown worker merely because somebody is leaving the team. */
  pendingWork(employeeId:string): PendingEmployeeWork[] {
    const work:PendingEmployeeWork[] = [];
    const collect = (kind:string,sql:string,values:Array<string>) => {
      for (const row of this.db.prepare(sql).all(...values)) work.push({ kind,id:String(row.id),projectId:row.project_id === null ? null : String(row.project_id) });
    };
    collect('responsibility','SELECT project_id AS id,project_id FROM responsibilities WHERE owner_id=? AND employee_id=?',[this.owner,employeeId]);
    if (this.hasColumn('work_requests','lead_employee_id')) {
      for (const row of this.db.prepare(`SELECT w.id,w.project_id FROM work_requests w WHERE w.owner_id=? AND w.lead_employee_id=?
        AND ((w.cancelled_at IS NULL AND w.evaluation_id IS NULL AND w.response IS NOT 'rejected' AND w.deadline>?)
          OR EXISTS (SELECT 1 FROM open_commitments c WHERE c.owner_id=w.owner_id AND c.project_id=w.project_id AND c.id=w.commitment_id)
          OR EXISTS (SELECT 1 FROM dispatches d LEFT JOIN reservations r ON r.dispatch_id=d.id
            WHERE d.task_id=w.task_id AND (d.state IN ('queued','claimed','running','unknown') OR r.state='pending_reconciliation'))
          OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=w.task_id AND t.state='verifying'))`)
        .all(this.owner,employeeId,this.now())) work.push({kind:'work_request',id:String(row.id),projectId:String(row.project_id)});
    }
    collect('engineering',`SELECT report_id AS id,project_id FROM engineering_delivery WHERE owner_id=?
      AND employee_id=? AND state NOT IN ('done','closed','cancelled')`,[this.owner,employeeId]);
    if (this.hasTable('operations_draft_assignments')) {
      const cancellation = this.hasColumn('operations_draft_assignments','cancellation_state');
      collect('content',`SELECT a.draft_id AS id,d.project_id FROM operations_draft_assignments a
        JOIN operations_draft_jobs j ON j.owner_id=a.owner_id AND j.draft_id=a.draft_id
        JOIN operations_drafts d ON d.owner_id=a.owner_id AND d.directive_id=a.draft_id
        WHERE a.owner_id=? AND (a.author_employee_id=? OR a.reviewer_employee_id=?) AND j.state!='complete'
        ${cancellation ? "AND NOT (a.cancellation_state='cancelled' AND a.exit_confirmed=1)" : ''}`,[this.owner,employeeId,employeeId]);
    }
    collect('editorial',`SELECT h.draft_id AS id,h.project_id FROM engineering_editorial_handoffs h
      JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id
      WHERE h.owner_id=? AND h.employee_id=? AND j.state!='complete'
      ${this.hasTable('operations_draft_assignments') && this.hasColumn('operations_draft_assignments','cancellation_state')
        ? "AND NOT EXISTS (SELECT 1 FROM operations_draft_assignments a WHERE a.owner_id=h.owner_id AND a.draft_id=h.draft_id AND a.cancellation_state='cancelled' AND a.exit_confirmed=1)" : ''}`,[this.owner,employeeId]);
    if (this.hasTable('idea_explorations')) {
      const reviewer = this.hasColumn('idea_explorations','reviewer_id');
      collect('exploration',`SELECT e.id,e.project_id FROM idea_explorations e
        WHERE e.owner_id=? AND (e.employee_id=?${reviewer ? ' OR e.reviewer_id=?' : ''})
        AND EXISTS (SELECT 1 FROM open_commitments c WHERE c.owner_id=e.owner_id AND c.project_id=e.project_id AND c.id=e.commitment_id)`,
        reviewer ? [this.owner,employeeId,employeeId] : [this.owner,employeeId]);
    }
    if (this.hasTable('idea_exploration_attempts')) collect('exploration_execution',`SELECT a.task_id AS id,d.project_id
      FROM idea_exploration_attempts a JOIN dispatches d ON d.id=a.dispatch_id JOIN tasks t ON t.id=a.task_id
      WHERE a.owner_id=? AND a.employee_id=? AND (d.state IN ('queued','claimed','running','unknown') OR t.state='verifying')`,[this.owner,employeeId]);
    return work;
  }

  setStatus(raw:unknown): { status:'updated'|'unchanged'|'pending'; employee:Employee; pending:PendingEmployeeWork[]; reason?:string }
    | { status:'denied'; reason:string } {
    const data = z.strictObject({ employeeId:id,status:z.enum(employeeStatuses),expectedVersion:z.number().int().positive() }).parse(raw);
    return this.transaction(() => {
      const employee = this.employee(data.employeeId);
      if (!employee) return { status:'denied' as const,reason:'employee_not_found' };
      if (employee.version !== data.expectedVersion) return { status:'denied' as const,reason:'employee_version_conflict' };
      if (employee.status === 'retired' && data.status !== 'retired') return { status:'denied' as const,reason:'employee_retired' };
      const pending = data.status === 'active' ? [] : this.pendingWork(employee.id);
      const needsHandoff = data.status === 'retired' && pending.length > 0;
      const status = needsHandoff ? 'suspended' : data.status;
      if (status !== employee.status) {
        this.db.prepare('UPDATE employees SET status=?,version=version+1,updated_at=? WHERE owner_id=? AND id=? AND version=?')
          .run(status,this.now(),this.owner,employee.id,employee.version);
        this.event(employee.id,employee.version + 1,needsHandoff ? 'retirement_pending' : 'status_changed',
          { from:employee.status,to:status,requested:data.status,pending });
      }
      return { status:needsHandoff ? 'pending' as const : status === employee.status ? 'unchanged' as const : 'updated' as const,
        employee:this.employee(employee.id)!,pending,...(needsHandoff ? { reason:'employee_has_pending_work' } : {}) };
    });
  }

  overview() {
    const employees = this.db.prepare('SELECT id FROM employees WHERE owner_id=? ORDER BY created_at,id').all(this.owner)
      .map(row => this.employee(String(row.id))!);
    const jobs = this.db.prepare(`SELECT j.report_id AS id,j.project_id AS projectId,j.employee_id AS employeeId,
      json_extract(j.goal,'$.goal') AS goal,j.ticket_key AS ticketKey,j.actual_runtime AS runtime,j.worktree,j.attempt,j.requested_runtime AS requestedRuntime,j.exit_confirmed AS exitConfirmed,j.accepted_at AS acceptedAt,j.detail,j.wait_reason AS waitReason,
      CASE WHEN ${inactiveEngineeringOffer} THEN 'closed' ELSE j.state END AS state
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
    const defaults = this.db.prepare('SELECT role,employee_id AS employeeId,enabled,version FROM employee_role_defaults WHERE owner_id=? ORDER BY role').all(this.owner);
    // The secretary the agent actually runs as; the page shows this one's name.
    const secretary = this.resolveRecipient({ role:'secretary' });
    return { employees,teams:this.teams().map(team => ({ ...team,memberIds:employees.filter(employee => employee.department === team.department).map(employee => employee.id) })),
      secretaryId:secretary.status === 'resolved' ? secretary.employeeId : null,defaults,drafts,
      // Each job carries the status the ticket board shows, so 公司此刻 and 进行中 cannot call a job 在做 while the board
      // calls it Todo. A closed offer is not on the board at all.
      jobs: jobs.map(job => ({ ...job, issueStatus: job.state === 'closed' ? null : engineeringIssueStatus(String(job.state), job.waitReason),
        history: attempts.get(String(job.id)) ?? [] })) };
  }
}
