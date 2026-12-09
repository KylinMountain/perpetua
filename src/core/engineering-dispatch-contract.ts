import { z } from 'zod';
import { id } from './domain.js';
import { agentKinds } from './agent-definitions.js';

export const editorialInput = z.strictObject({ projectId:id, employeeId:id.optional(), teamId:id.optional(), reviewerEmployeeId:id.optional() });
/** `cwd` is where a resumed session was started (the workspace or a directory inside it); tools look sessions up by it. */
export const sessionRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('resume'), tool: z.enum(agentKinds), sessionId: z.string().trim().min(1).max(200) }),
  z.strictObject({ mode: z.literal('new'), tool: z.enum(agentKinds).optional() }),
]);
export const dispatchInput = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(4000), session: sessionRequest,
  workspace: z.enum(['auto','main','worktree']).default('auto'), employeeId:id.optional(), teamId:id.optional(),
  editorial:editorialInput.optional(), operationId:id.optional(), correlationId:id.optional(), parentRequestId:id.optional(), parentExplorationId:id.optional(),
  /** Backlog: record the work without starting an agent; start() moves it to Todo later. */
  backlog:z.boolean().optional(), expectedProjectVersion:z.number().int().positive().optional() });
export type EngineeringDispatchInput = z.input<typeof dispatchInput>;
