// Shared identities live in a dependency-free module. Routing and budget code
// both need them during module initialization, before either service exists.
export const agentKinds = ['claude', 'codex', 'dsh'] as const;
export type AgentKind = typeof agentKinds[number];
export const callDepartments = ['secretary', 'engineering', 'operations', 'lab', 'business'] as const;
export type CallDepartment = typeof callDepartments[number];
