import { once } from 'node:events';
import type { EngineeringDelivery } from '../business/engineering/index.js';
import type { IdeaExploration } from '../business/lab/index.js';
import type { RootProjects } from './project-roots.js';
import { WorkspaceRegistryError, type WorkspaceRegistry } from './workspace-registry.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z, ZodError } from 'zod';
import { fixtureSourceEventJsonSchema, id, ownerCommandJsonSchema, ownerMessageJsonSchema, projectDirectiveRequest } from './domain.js';
import { CommandConflict } from './governance.js';
import type { Governance } from './governance.js';
import type { RuntimeHealth } from './runtime.js';
import { serveOwnerDashboard } from './owner-dashboard.js';
import { discoveredProjects, discoveryTools, importCommandId } from './project-discovery.js';
import type { Discovery } from './project-discovery.js';
import type { WechatReader } from '../business/editorial/index.js';
import { wechatAppId, wechatReader } from '../business/editorial/index.js';
import type { AgentRoster } from './agents.js';
import type { HostRegistry } from './hosts.js';
import type { SecretaryAgent } from './secretary-agent.js';
import type { Voice } from './voice.js';
import type { ImChannels } from './im-channels.js';
import { scanSkills } from './skills.js';
import { ownerTitleLimit } from './secretary.js';
import { catchUpTopicRequest, localDay, publishHostRequest, scheduleRequest, topicRequest } from '../business/editorial/index.js';
import type { Operations } from '../business/editorial/index.js';
import { decodeTicketHistoryCursor } from './ticket-board.js';
import { employeeDepartments } from './employee-team.js';
import type { executionCapacity } from './execution-protocol.js';

const maxBodyBytes = 128 * 1024;
// Match the KnowLeaf bridge envelope for a single long article.
const maxReadingSignalBytes = 80 * 1024 * 1024;
// A message to the secretary may carry up to four pictures (screenshots), each at most 5 MiB.
const maxImageBytes = 5 * 1024 * 1024;
const maxSecretaryMessageBytes = 4 * Math.ceil(maxImageBytes * 4 / 3) + maxBodyBytes;
const secretaryImage = z.strictObject({ mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  data: z.string().min(1).max(Math.ceil(maxImageBytes * 4 / 3)).regex(/^[A-Za-z0-9+/]+={0,2}$/) })
  .transform(image => ({ mime: image.mime, data: Buffer.from(image.data, 'base64') }))
  .refine(image => image.data.length > 0 && image.data.length <= maxImageBytes, 'image_too_large');
const hash = (text: string) => createHash('sha256').update(text).digest();

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request: IncomingMessage, limit = maxBodyBytes): Promise<unknown> {
  if (request.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
    throw new RequestError(415, 'expected_json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      request.resume();
      throw new RequestError(413, 'request_too_large');
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid_json');
  }
}

function cursor(url: URL): number {
  const after = url.searchParams.get('after') ?? '0';
  if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) throw new RequestError(400, 'invalid_cursor');
  return Number(after);
}

type BridgeConfig = { token: string; sourceId: string; projectId: string };

function respondToObservation(response: ServerResponse, result: ReturnType<Governance['ingestSourceEvent']>) {
  const status = result.state === 'denied' ? (result.reason === 'invalid_observation_time' ? 400 : 403)
    : result.state === 'gap' || result.state === 'conflict' ? 409 : 200;
  return json(response, status, result);
}

const workspacePath = z.string().min(1).max(4096);
// A projectId pins the ID the owner saw; without one the current suggestion is used.
const importRequest = z.strictObject({ workspaces: z.array(z.union([workspacePath,
  z.strictObject({ workspace: workspacePath, projectId: id })])).min(1).max(500) });
const dayMs = 24 * 60 * 60 * 1000;
const settingsRequest = z.strictObject({
  expectedVersion: z.number().int().min(0),
  roots: z.array(z.string().min(1).max(4096).refine(path => path.startsWith('/'), 'absolute_path')).max(16),
  sessionReuseMaxAgeMs: z.number().int().min(60 * 60 * 1000).max(365 * dayMs),
});
const ownerTitleRequest = z.strictObject({ title: z.string().trim().max(ownerTitleLimit).regex(/^[^\p{Cc}]*$/u, 'single_line').nullable() });
const pinRequest = z.strictObject({
  pin: z.strictObject({ tool: z.enum(discoveryTools), sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/) }).nullable(),
});
const projectWorkspaceRequest = z.strictObject({ kind:z.enum(['code','content','research','lab']),
  path:workspacePath.optional(),nodeId:id.optional(),expectedVersion:z.number().int().nonnegative(),operationId:z.string().min(1).max(512).optional() });
const workspaceMigrationRequest = z.strictObject({ expectedVersion:z.number().int().positive(),operationId:z.string().min(1).max(512),
  destination:workspacePath,mode:z.enum(['copy','relink']),nodeId:id.optional() });
const workspaceFilters = z.strictObject({ employeeId:id.optional(),projectId:id.optional(),ideaId:id.optional(),
  taskRef:z.string().min(1).max(512).optional(),workRequestId:id.optional(),taskId:id.optional(),sessionRef:z.string().min(1).max(512).optional() });
const sessionReconciliationRequest = z.strictObject({ operationId:z.string().min(1).max(512),processStopped:z.literal(true),
  evidence:z.string().trim().min(1).max(8000),outcome:z.enum(['completed','failed','not_started']).optional(),
  outputRef:z.string().min(1).max(4096).optional(),checkpoint:z.unknown().optional() });

export function controlServer(governance: Governance, config: {
  ownerId: string; token: string; dsh?: BridgeConfig; wechat?: WechatReader;
  discover?: (roots: string[], projects: string[]) => Promise<Discovery>;
  operations?: Operations;
  ticketTrash?: import('./ticket-trash.js').TicketTrash;
  delivery?: EngineeringDelivery;
  exploration?: IdeaExploration;
  rootProjects?: RootProjects;
  /** The system folder dialog; absent where the daemon cannot show one. */
  pickFolder?: (prompt: string) => Promise<string | null>;
  workspaces?: WorkspaceRegistry;
  agents?: AgentRoster;
  hosts?: HostRegistry;
  secretary?: SecretaryAgent;
  voice?: Voice;
  channels?: ImChannels;
  skills?: string;
  now?: () => number;
  simulateReview?: (key:string, sequence:number) => Promise<boolean>;
  designWork?: import('./design-work.js').DesignWork;
  decisionPreview?: import('./design-deliberation.js').OwnerDecisionPreview;
  runtimeHealth?: () => RuntimeHealth;
  workStatus?: (key: string) => ReturnType<typeof import('./ticket-board.js').ticketStatus>;
  executionCapacity?: () => ReturnType<typeof executionCapacity>;
}) {
  const ownerPreview = config.decisionPreview;
  const designs = config.designWork;
  if (designs && (designs.owner !== config.ownerId || ownerPreview)) throw new Error('Invalid design work scope');
  if (ownerPreview && ownerPreview.owner !== config.ownerId) throw new Error('Decision preview owner mismatch');
  const agents = () => {
    if (!config.agents) throw new RequestError(404, 'agents_unavailable');
    return config.agents;
  };
  const skills = () => {
    if (!config.skills) throw new RequestError(404, 'skills_unavailable');
    return config.skills;
  };
  const secretary = () => {
    if (!config.secretary) throw new RequestError(404, 'secretary_unavailable');
    return config.secretary;
  };
  const delivery = () => {
    if (!config.delivery) throw new RequestError(404, 'engineering_unavailable');
    return config.delivery;
  };
  const exploration = () => {
    if (!config.exploration) throw new RequestError(404, 'lab_unavailable');
    return config.exploration;
  };
  const voice = () => {
    if (!config.voice) throw new RequestError(404, 'voice_unavailable');
    return config.voice;
  };
  const channels = () => {
    if (!config.channels) throw new RequestError(404, 'channels_unavailable');
    return config.channels;
  };
  const hosts = () => {
    if (!config.hosts) throw new RequestError(404, 'hosts_unavailable');
    return config.hosts;
  };
  const operations = () => {
    if (!config.operations) throw new RequestError(404, 'operations_unavailable');
    return config.operations;
  };
  const workspaces = () => {
    if (!config.workspaces) throw new RequestError(404,'workspaces_unavailable');
    return config.workspaces;
  };
  const discover = async () => {
    if (!config.discover) throw new RequestError(404, 'discovery_unavailable');
    const settings = governance.workspaceSettings(config.ownerId);
    const registered = governance.projectWorkspaces(config.ownerId);
    const { workspaces, ...rest } = await config.discover(settings.roots, registered.map(project => project.workspace));
    const policy = { pins: governance.sessionPins(config.ownerId), maxAgeMs: settings.sessionReuseMaxAgeMs, now: (config.now ?? Date.now)() };
    return { settings, projects: discoveredProjects(workspaces, registered, policy), ...rest };
  };
  if (config.dsh && (config.dsh.token === config.token || !/^[\x21-\x7e]{24,}$/.test(config.dsh.token))) {
    throw new Error('The DSH bridge requires a separate token of at least 24 visible ASCII characters');
  }
  const runtimeReady = (health: RuntimeHealth) => health.state === 'ready' || health.state === 'degraded';
  const writeFenced = () => {
    const health = config.runtimeHealth?.();
    return health !== undefined && !runtimeReady(health);
  };
  const body = async (request: IncomingMessage, limit?: number): Promise<unknown> => {
    const received = await readJsonBody(request, limit);
    // The runtime may have failed while a request body was still arriving.
    if (writeFenced()) throw new RequestError(503, 'runtime_not_ready');
    return received;
  };
  const expected = hash(`Bearer ${config.token}`);
  const expectedBridge = config.dsh && hash(`Bearer ${config.dsh.token}`);
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && serveOwnerDashboard(url.pathname, response)) return;
      const work = /^\/v1\/work-requests\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(accept|reject)$/.exec(url.pathname);
      if (work && request.method === 'POST') {
        if (writeFenced()) { request.resume(); return json(response, 503, { error: 'runtime_not_ready' }); }
        request.resume();
        const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? '')?.[1];
        const responseValue = work[2] === 'accept' ? 'accepted' : 'rejected';
        const recorded = token !== undefined && governance.respondWorkRequest(config.ownerId, work[1], token, responseValue);
        return json(response, recorded ? 200 : 403, recorded ? { response: responseValue } : { error: 'work_request_not_responded' });
      }
      const transfer = /^\/v1\/responsibility-transfers\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/accept$/.exec(url.pathname);
      if (transfer && request.method === 'POST') {
        if (writeFenced()) { request.resume(); return json(response, 503, { error: 'runtime_not_ready' }); }
        request.resume();
        const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? '')?.[1];
        const accepted = token !== undefined && governance.acceptResponsibilityTransfer(config.ownerId, transfer[1], token);
        return json(response, accepted ? 200 : 403, accepted ? { accepted } : { error: 'transfer_not_accepted' });
      }
      const bridgeRoute = url.pathname === '/v1/integrations/dsh/source';
      const requiredCredential = bridgeRoute ? expectedBridge : expected;
      if (!requiredCredential || !timingSafeEqual(requiredCredential, hash(request.headers.authorization ?? ''))) {
        request.resume();
        return json(response, 401, { error: 'unauthorized' });
      }
      if (request.method === 'GET' && url.pathname === '/v1/runtime/health' && config.runtimeHealth) {
        const health = config.runtimeHealth();
        return json(response, runtimeReady(health) ? 200 : 503, health);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD' && writeFenced()) {
        request.resume();
        return json(response, 503, { error: 'runtime_not_ready' });
      }
      if (bridgeRoute && config.dsh) {
        const { sourceId, projectId } = config.dsh;
        if (request.method === 'GET') {
          const state = governance.dshSourceStatus(config.ownerId, sourceId, projectId);
          return state ? json(response, 200, { state: 'ready', ...state }) : json(response, 403, { state: 'denied' });
        }
        if (request.method === 'POST') {
          return respondToObservation(response, governance.ingestSourceEvent(config.ownerId, sourceId, await body(request), projectId));
        }
        return json(response, 405, { error: 'method_not_allowed' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/commands') {
        const decision = governance.command(config.ownerId, await body(request));
        return json(response, 200, decision);
      }
      const productOps = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/product-operations\/snapshots$/.exec(url.pathname);
      if (productOps && request.method === 'POST') {
        const result = governance.recordProductOperations(config.ownerId, productOps[1], await body(request, 4096));
        const status = result.status !== 'denied' ? 200 : result.reason === 'project_not_found' ? 404 : 409;
        return json(response, status, result);
      }
      const directiveRoute = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/directives$/.exec(url.pathname);
      if (directiveRoute && request.method === 'POST') {
        const { directive, ...data } = projectDirectiveRequest.parse(await body(request));
        const decision = governance.command(config.ownerId, {
          ...data, type: 'RecordProjectDirective', projectId: directiveRoute[1], payload: directive,
        });
        const status = decision.verdict === 'allow' ? 200 : decision.reason === 'project_not_found' ? 404 : 409;
        return json(response, status, decision);
      }
      if (directiveRoute && request.method === 'GET') {
        const directives = governance.projectDirectives(config.ownerId, directiveRoute[1]);
        return directives ? json(response, 200, { directives }) : json(response, 404, { error: 'project_not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/owner-messages') {
        const result = governance.recordOwnerMessage(config.ownerId, await body(request));
        return json(response, result.status === 'conflict' ? 409 : result.status === 'recorded' ? 202 : 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/owner-messages/confirm') {
        const result = governance.confirmOwnerMessage(config.ownerId, await body(request));
        return json(response, result.status === 'denied' ? 409 : 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/wechat/read') {
        const result = await governance.readWechatArticles(config.ownerId, await body(request),
          (projectId, accountId) => config.operations?.wechatStatsReader(projectId, accountId)
            ?? (config.wechat?.accountId === accountId ? config.wechat : undefined));
        return json(response, result.status === 'denied' ? 403 : result.status === 'invalid' ? 400 : result.status === 'unavailable' ? 502 : 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/wechat/setup') {
        const data = z.strictObject({ projectId: id, expectedVersion: z.number().int().positive(), accountId: id,
          accessToken: z.string().regex(/^[A-Za-z0-9._-]{1,2048}$/).optional() }).parse(await body(request));
        let reader: WechatReader | undefined;
        if (data.accessToken) {
          if (config.wechat && config.wechat.accountId !== data.accountId) return json(response, 409, { error: 'wechat_account_already_configured' });
          if (config.wechat?.busy) return json(response, 409, { error: 'wechat_reader_busy' });
          reader = wechatReader(data.accountId, data.accessToken);
        } else {
          if (!wechatAppId.safeParse(data.accountId).success) return json(response, 400, { error: 'wechat_app_id_required' });
          if (!config.operations?.wechatStatsReader(data.projectId, data.accountId))
            return json(response, 409, { error: 'wechat_publish_host_required' });
        }
        if (!governance.hasWechatGrant(config.ownerId, data.projectId, data.accountId, data.expectedVersion)) {
          const decision = governance.command(config.ownerId, { type: 'GrantWechatArticleRead', version: 1, commandId: randomUUID(),
            projectId: data.projectId, expectedVersion: data.expectedVersion, payload: { accountId: data.accountId } });
          if (decision.verdict !== 'allow') return json(response, 409, { error: decision.reason });
        }
        if (reader) config.wechat = reader;
        return json(response, 200, { accountId: data.accountId, projectId: data.projectId });
      }
      if (request.method === 'POST' && url.pathname === '/v1/folder-picker') {
        const { prompt } = z.strictObject({ prompt: z.string().min(1).max(200) }).parse(await body(request));
        if (!config.pickFolder) return json(response, 404, { error: 'folder_picker_unavailable' });
        const path = await config.pickFolder(prompt).catch(() => undefined);
        if (path === undefined) return json(response, 503, { error: 'folder_picker_failed' });
        return json(response, 200, path === null ? { cancelled: true } : { path });
      }
      if (request.method === 'POST' && url.pathname === '/v1/lab/folder') {
        // The research folder: the 实验室 project is created only once the folder is known to be usable, so a
        // refused folder leaves nothing behind. Research there still starts only on the Owner's word.
        const { path } = z.strictObject({ path: workspacePath }).parse(await body(request));
        const registry = workspaces(), existing = new Set(governance.status(config.ownerId).map(project => project.id));
        const research = (projectId: string) => ['lab', 'research'].includes(registry.projectFolder(projectId)?.purpose ?? 'lab');
        // A project already called lab that holds code keeps its folder; the research folder gets a project of its own.
        const projectId = !existing.has('lab') || research('lab') ? 'lab' : 'lab-' + randomUUID().slice(0, 8);
        const problem = registry.folderProblem(projectId, path);
        if (problem) return json(response, 409, { status: 'denied', reason: problem, projectId });
        if (!existing.has(projectId)) {
          const decision = governance.command(config.ownerId, { version: 1, type: 'CreateProject', projectId,
            commandId: 'lab-folder-' + createHash('sha256').update(projectId + '\n' + path).digest('hex').slice(0, 32),
            payload: { title: projectId === 'lab' ? '实验室' : '实验室 · 研究', workspace: path } });
          if (decision.verdict !== 'allow') return json(response, 409, { status: 'denied', reason: decision.reason, projectId });
        }
        const result = registry.configureProject({ projectId, kind: 'lab', path, expectedVersion: registry.projectFolder(projectId)?.version ?? 0 });
        if (result.status === 'denied') return json(response, 409, { ...result, projectId });
        // Choosing the research folder is the Owner's word that the lab may work there: the project is
        // activated and handed to the 实验室. Each idea's research still starts only when the Owner asks.
        const current = () => governance.status(config.ownerId).find(project => project.id === projectId);
        // Activation needs an active secretary to hold the project; without one it throws, which is a refusal the
        // Owner can act on, not a server error. The folder stays saved, so choosing it again finishes the job.
        const authorize = (command: Parameters<Governance['command']>[1]) => {
          try { const decision = governance.command(config.ownerId, command); return decision.verdict === 'allow' ? undefined : decision.reason ?? 'denied'; }
          catch (error) { if (error instanceof Error && error.message === 'active_secretary_required_for_charter') return error.message; throw error; }
        };
        let project = current();
        if (project?.state === 'draft') {
          const refused = authorize({ version: 1, type: 'ActivateCharter', projectId,
            commandId: 'lab-activate-' + randomUUID(), expectedVersion: project.version,
            payload: { purpose: '实验室：调查和验证想法', reportIntervalMs: dayMs } });
          if (refused) return json(response, 409, { status: 'denied', reason: refused, projectId });
          project = current();
        }
        if (project && project.departmentStatus?.department !== 'lab') {
          const refused = authorize({ version: 1, type: 'RecordProjectDirective', projectId,
            commandId: 'lab-handover-' + randomUUID(), expectedVersion: project.version,
            payload: { kind: 'handover', payload: { department: 'lab' } } });
          if (refused) return json(response, 409, { status: 'denied', reason: refused, projectId });
        }
        return json(response, 200, { ...result, projectId });
      }
      if (request.method === 'POST' && url.pathname === '/v1/workspace-settings') {
        const { expectedVersion, ...settings } = settingsRequest.parse(await body(request));
        const saved = governance.setWorkspaceSettings(config.ownerId, { ...settings, expectedVersion,
          roots: [...new Set(settings.roots.map(path => path.replace(/(.)\/+$/, '$1')))] });
        if (!saved) return json(response, 409, { error: 'version_conflict' });
        // Directories under the new roots become draft projects right away instead of waiting for the hourly scan.
        // The settings are saved either way; a failed scan is retried by the hourly one.
        const imported = await config.rootProjects?.sync().catch(() => []) ?? [];
        return json(response, 200, { ...saved, imported });
      }
      const projectWorkspace = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/workspace(\/migrate)?$/.exec(url.pathname);
      if (projectWorkspace && request.method === 'POST') {
        const result=projectWorkspace[2]
          ? await workspaces().migrateProject({...workspaceMigrationRequest.parse(await body(request)),projectId:projectWorkspace[1]})
          : await workspaces().configureProject({...projectWorkspaceRequest.parse(await body(request)),projectId:projectWorkspace[1]});
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'GET' && url.pathname === '/v1/workspaces') {
        const filters=workspaceFilters.parse(Object.fromEntries(url.searchParams));
        return json(response,200,workspaces().overview(filters));
      }
      const projectSessions = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/sessions$/.exec(url.pathname);
      if (projectSessions && request.method === 'GET') {
        const result = delivery().projectSessions(projectSessions[1]!);
        return result ? json(response,200,result) : json(response,404,{ error:'project_not_found' });
      }
      const sessionRecord = /^\/v1\/workspaces\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/reconcile)?$/.exec(url.pathname);
      if (sessionRecord?.[2] && request.method === 'POST') {
        const result=workspaces().reconcileSession(sessionRecord[1],sessionReconciliationRequest.parse(await body(request)));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (sessionRecord && !sessionRecord[2] && request.method === 'GET') {
        const result=workspaces().session(sessionRecord[1]);
        return result ? json(response,200,result) : json(response,404,{error:'session_not_found'});
      }
      const workspaceArtifact = /^\/v1\/workspaces\/artifacts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/content)?$/.exec(url.pathname);
      if (workspaceArtifact && request.method === 'GET') {
        if (workspaceArtifact[2]) {
          const result=await workspaces().readArtifact(workspaceArtifact[1]);
          return json(response,result.status === 'denied' ? 409 : 200,result);
        }
        const result=workspaces().artifact(workspaceArtifact[1]);
        return result ? json(response,200,result) : json(response,404,{error:'artifact_not_found'});
      }
      const pin = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/session-pin$/.exec(url.pathname);
      if (pin && request.method === 'POST') {
        const data = pinRequest.parse(await body(request));
        return governance.pinSession(config.ownerId, pin[1], data.pin)
          ? json(response, 200, { projectId: pin[1], pin: data.pin }) : json(response, 404, { error: 'project_not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/project-discovery/import') {
        const { workspaces } = importRequest.parse(await body(request));
        const { projects } = await discover();
        const results = workspaces.map(item => {
          const workspace = typeof item === 'string' ? item : item.workspace;
          const project = projects.find(item => item.workspace === workspace);
          if (!project) return { workspace, verdict: 'deny', reason: 'workspace_not_discovered' };
          if (project.registeredProjectId) {
            return { workspace, projectId: project.registeredProjectId, verdict: 'deny', reason: 'workspace_already_registered' };
          }
          const projectId = typeof item === 'string' ? project.suggestedProjectId : item.projectId;
          try {
            const decision = governance.command(config.ownerId, {
              version: 1, type: 'CreateProject', projectId, commandId: importCommandId(workspace, projectId),
              payload: { title: project.title, workspace },
            });
            return { workspace, projectId, verdict: decision.verdict, reason: decision.reason };
          } catch (error) {
            if (!(error instanceof CommandConflict) && !(error instanceof ZodError)) throw error;
            return { workspace, projectId, verdict: 'deny', reason: error instanceof ZodError ? 'invalid_project' : error.message };
          }
        });
        return json(response, 200, { results });
      }
      if (request.method === 'POST' && url.pathname === '/v1/reading-signals') {
        return json(response, 200, operations().pushSignals(await body(request, maxReadingSignalBytes)));
      }
      if (request.method === 'POST' && url.pathname === '/v1/agents/engineering') {
        agents().setEngineering(await body(request));
        return json(response, 200, agents().overview());
      }
      if (request.method === 'POST' && url.pathname === '/v1/agents/call-limits') {
        agents().setCallLimit(await body(request));
        return json(response, 200, agents().overview());
      }
      if (request.method === 'POST' && url.pathname === '/v1/agents/skills') {
        return await agents().setSkill(await body(request))
          ? json(response, 200, agents().overview()) : json(response, 409, { error: 'skill_not_installed' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/agents/assignments') {
        return agents().assign(await body(request))
          ? json(response, 200, agents().overview()) : json(response, 409, { error: 'agent_not_supported' });
      }
      if (designs && url.pathname === '/v1/designs') {
        if (request.method === 'GET') {
          const room=url.searchParams.get('room'), project=url.searchParams.get('project');
          return json(response,200,{rooms:designs.list(project!==null || !room?id.parse(project):undefined,room?id.parse(room):undefined)});
        }
        if (request.method === 'POST') return json(response,200,designs.create(await body(request)));
      }
      if (designs && request.method==='POST' && url.pathname==='/v1/designs/tickets') {
        const receipt=await designs.convert(await body(request),(input,operationId)=>{
          const {title,brief,criteria,project:projectId}=input;
          if(input.kind==='operations') {
            const result=operations().startDraftFromLinks({projectId,operationId,title,note:brief+'\n\n交稿要求：'+criteria});
            if(result.status!=='accepted') throw new RequestError(409,result.reason);
            return result.ticketKey ?? '';
          }
          if(input.kind!=='lab') throw new RequestError(400,'invalid_command');
          const lab=exploration();
          const idea=lab.capture(config.ownerId,{messageId:operationId,source:'discussion',text:title+'\n'+brief});
          if(idea.status!=='captured') throw new RequestError(409,idea.reason);
          const result=lab.start(config.ownerId,{projectId,ideaId:idea.ideaId,expectedVersion:idea.version,
            requestId:operationId,mode:'research',question:title+'\n'+brief,criteria,maxUnits:input.units,maxAttempts:1});
          if(result.status!=='accepted') throw new RequestError(409,result.reason);
          return result.ticketKey;
        });
        return json(response,200,receipt);
      }
      if (designs && request.method === 'POST' && url.pathname === '/v1/designs/actions')
        return json(response,200,designs.act(await body(request)));
      if (ownerPreview && request.method === 'GET' && url.pathname === '/v1/secretary/decision-preview') {
        const project = url.searchParams.get('project') ?? '';
        const timelines = ownerPreview.timelines(project);
        if (!timelines.length) return json(response,404,{error:'not_found'});
        return json(response,200,{timelines, simulation:Boolean(config.simulateReview)});
      }
      if (ownerPreview && config.simulateReview && request.method === 'POST' && url.pathname === '/v1/secretary/decision-preview/simulate') {
        const {key,sequence} = z.strictObject({key:z.string().regex(/^[a-f0-9]{64}$/),sequence:z.number().int().positive()}).parse(await body(request));
        return await config.simulateReview(key,sequence) ? json(response,200,{recorded:true})
          : json(response,409,{error:'decision_changed'});
      }
      if (ownerPreview && request.method === 'POST' && url.pathname === '/v1/secretary/decision-preview') {
        return ownerPreview.choose(await body(request)) ? json(response, 200, { recorded: true })
          : json(response, 409, { error: 'decision_changed' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/secretary/messages') {
        const data = z.strictObject({ text: z.string().max(4000), messageId: id.optional(),
          images: z.array(secretaryImage).max(4).default([]) }).parse(await body(request, maxSecretaryMessageBytes));
        const messageId = secretary().say(data.text,data.messageId,data.images);
        return messageId ? json(response, 200, { id: messageId, receipt: secretary().admissionReceipt(messageId), ...secretary().chatState() })
          : data.text.trim() || data.images.length ? json(response,409,{ error: 'message_id_conflict' }) : json(response,400,{ error: 'empty_message' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/voice') {
        const status = await voice().configure(await body(request));
        return status ? json(response, 200, status) : json(response, 400, { error: 'voice_key_required' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/voice/clear') return json(response, 200, await voice().clear());
      if (request.method === 'POST' && url.pathname === '/v1/channels/feishu/bind') return json(response, 200, await channels().bindFeishu());
      if (request.method === 'POST' && url.pathname === '/v1/channels/feishu/app') return json(response, 200, await channels().pairFeishu(await body(request)));
      if (request.method === 'POST' && url.pathname === '/v1/channels/feishu/unbind') return json(response, 200, await channels().unbindFeishu());
      if (request.method === 'POST' && url.pathname === '/v1/secretary/actions') {
        const message = secretary().decide(await body(request));
        return message ? json(response, 200, { message, messages: secretary().messages() })
          : json(response, 409, { error: 'secretary_action_unavailable' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/secretary/notifications/retry') {
        const { feedSequence } = z.strictObject({ feedSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
          .parse(await body(request));
        const result = secretary().retryNotification(feedSequence);
        return result ? json(response, 200, { delivery: result })
          : json(response, 409, { error: 'notification_not_retryable' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/hosts') {
        return hosts().add(await body(request))
          ? json(response, 200, await hosts().overview()) : json(response, 400, { error: 'invalid_host' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/hosts/remove') {
        const data = await body(request) as { alias?: unknown } | null;
        return hosts().remove(data?.alias)
          ? json(response, 200, await hosts().overview()) : json(response, 404, { error: 'host_not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/hosts/check') {
        const data = await body(request) as { alias?: unknown } | null;
        return await hosts().check(data?.alias)
          ? json(response, 200, await hosts().overview()) : json(response, 404, { error: 'host_not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/agents/quota-refresh') {
        await agents().refreshQuotas(true);
        return json(response, 200, agents().overview());
      }
      if (request.method === 'GET' && url.pathname === '/v1/tickets/trash' && config.ticketTrash)
        return json(response, 200, {pending:config.ticketTrash.pending()});
      const trash = /^\/v1\/tickets\/([A-Z]{2,5}-\d{5,})\/trash$/.exec(url.pathname);
      if (trash && config.ticketTrash && (request.method === 'GET' || request.method === 'POST')) {
        const result = request.method === 'GET' ? config.ticketTrash.preview(trash[1]!)
          : config.ticketTrash.archive(trash[1]!, z.strictObject({confirmation:z.string().regex(/^[0-9a-f]{64}$/)})
            .parse(await body(request)).confirmation);
        return json(response, result.status !== 'denied' ? 200 : result.reason === 'ticket_not_found' ? 404 : 409, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/publish-host') {
        const data = publishHostRequest.parse(await body(request));
        const result = operations().setPublishHost(data.projectId, data.host, data.accountId);
        return result === 'ok' ? json(response, 200, operations().overview()) : json(response, result==='invalid_publish_account' ? 400 : 404, { error: result });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/article') {
        const ok = operations().followup.link(await body(request));
        return json(response, ok ? 200 : 409, { ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/reconcile-upload') {
        const receipt = operations().reconcileUpload(await body(request));
        return json(response, receipt.status === 'recorded' ? 200 : 409, receipt);
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/confirm-publication') {
        const ok = operations().confirmPublication(await body(request));
        return json(response, ok ? 200 : 409, ok ? { ok } : { error: 'draft_not_confirmable_for_publication' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/window') {
        const ok = operations().followup.record(await body(request));
        return json(response, ok ? 200 : 409, { ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/rewrite-draft') {
        const result = operations().rewriteDraft(await body(request));
        return json(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/retry-draft') {
        const { draftId, checked, expectedStoppedWriteUpdatedAt } = z.strictObject({
          draftId: id, checked: z.literal(true).optional(), expectedStoppedWriteUpdatedAt: z.number().int().nonnegative().optional(),
        }).parse(await body(request));
        if (expectedStoppedWriteUpdatedAt !== undefined) {
          const result = operations().retryShownStoppedWrite(draftId, expectedStoppedWriteUpdatedAt);
          return json(response, result.ok ? 200 : 409, result.ok ? result : { ...result, error: 'draft_write_retry_state_changed' });
        }
        const { ok, why } = await operations().retryDraftAfterCheck(draftId, checked === true);
        return json(response, ok ? 200 : 409, { ok, ...(!ok && why ? { why } : {}) });
      }
      if (url.pathname === '/v1/employees' && (request.method === 'GET' || request.method === 'POST')) {
        if (!config.delivery) throw new RequestError(404, 'not_found');
        if (request.method === 'POST') {
          const savedId = config.delivery.team.save(await body(request));
          return savedId ? json(response, 200, { savedId, ...config.delivery.team.overview() })
            : json(response, 409, { error: 'employee_profile_conflict' });
        }
        return json(response, 200, config.delivery.team.overview());
      }
      if (request.method === 'POST' && url.pathname === '/v1/employees/status') {
        const result = delivery().team.setStatus(await body(request));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/work-requests/transfer') {
        const result = governance.transferWorkRequest(config.ownerId,await body(request));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'POST' && ['/v1/teams/default','/v1/employees/default'].includes(url.pathname)) {
        const ok = url.pathname === '/v1/teams/default' ? delivery().team.setTeamDefault(await body(request))
          : delivery().team.setRoleDefault(await body(request));
        return json(response,ok ? 200 : 409,ok ? delivery().team.overview() : { error: 'team_default_conflict' });
      }
      const employeeMemory = /^\/v1\/employees\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/memory$/.exec(url.pathname);
      if (request.method === 'GET' && employeeMemory) return json(response,200,{ records: delivery().team.memories.history(employeeMemory[1]!) });
      if (request.method === 'POST' && url.pathname === '/v1/employees/memory') {
        const result = delivery().team.memories.record(await body(request));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/employees/memory/withdraw') {
        const ok = delivery().team.memories.withdraw(await body(request));
        return json(response,ok ? 200 : 409,{ ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/dispatch') {
        const result = await delivery().dispatch(await body(request));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/cancel') {
        const ok = delivery().cancel(await body(request));
        return json(response,ok ? 200 : 409,{ ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/close') {
        const ok = delivery().close(await body(request));
        return json(response,ok ? 200 : 409,{ ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/park') {
        const ok = delivery().park(await body(request));
        return json(response,ok ? 200 : 409,{ ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/start') {
        const result = delivery().start(await body(request));
        return json(response,result ? 200 : 409,result || { ok: false });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/revise') {
        const result = delivery().revise(await body(request));
        return json(response,result ? 200 : 409,result || { ok: false });
      }
      const channelReconciliation = /^\/v1\/operations\/drafts\/([^/]+)\/channel-drafts\/reconcile$/.exec(url.pathname);
      if (request.method === 'POST' && channelReconciliation) {
        const draftId = id.parse(decodeURIComponent(channelReconciliation[1]!));
        try { return json(response,200,operations().reconcileChannelDraft(draftId,await body(request))); }
        catch (error) {
          if (error instanceof RequestError || error instanceof ZodError) throw error;
          return json(response,409,{ error:'channel_draft_reconciliation_unavailable',detail:(error as Error).message });
        }
      }
      const draftChannel = /^\/v1\/operations\/drafts\/([^/]+)\/channel-drafts$/.exec(url.pathname);
      if (draftChannel && ['GET','POST'].includes(request.method ?? '')) {
        const draftId = id.parse(decodeURIComponent(draftChannel[1]!));
        try {
          const result = request.method === 'GET'
            ? operations().channelDraftPreview(draftId,url.searchParams.get('platform'))
            : await operations().saveChannelDraft(draftId,await body(request));
          return json(response,200,result);
        } catch (error) {
          // Fencing, missing services and malformed requests keep the codes every other route returns.
          if (error instanceof RequestError || error instanceof ZodError) throw error;
          return json(response,409,{ error:'channel_draft_unavailable',detail:(error as Error).message });
        }
      }
      const draftLayout = /^\/v1\/operations\/drafts\/([^/]+)\/layout$/.exec(url.pathname);
      if (request.method === 'POST' && draftLayout) {
        const draftId = id.parse(decodeURIComponent(draftLayout[1]));
        try { return json(response, 200, await operations().prepareDraftLayout(draftId)); }
        catch (error) { return json(response, 409, { error: 'draft_layout_unavailable', detail: (error as Error).message }); }
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/review') {
        const result = await operations().requestReview(await body(request));
        return json(response,result.status === 'denied' ? 409 : 200,result);
      }
      if (request.method === 'POST' && ['/v1/operations/cancel','/v1/operations/confirm-stopped'].includes(url.pathname)) {
        const ok = url.pathname === '/v1/operations/cancel' ? operations().cancelDraft(await body(request))
          : operations().confirmDraftStopped(await body(request));
        return json(response,ok ? 200 : 409,{ ok });
      }
      if (request.method === 'GET' && url.pathname === '/v1/lab') return json(response,200,{
        ideas: exploration().list(config.ownerId), policies: exploration().policies(config.ownerId) });
      const ideaDetail = /^\/v1\/lab\/ideas\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(url.pathname);
      if (request.method === 'GET' && ideaDetail) {
        const result = exploration().detail(config.ownerId,ideaDetail[1]!);
        return json(response,result ? 200 : 404,result ?? { error: 'idea_not_found' });
      }
      if (request.method === 'POST' && url.pathname.startsWith('/v1/lab/')) {
        const input = await body(request), owner = config.ownerId, lab = exploration();
        const result = url.pathname === '/v1/lab/capture' ? lab.capture(owner,input)
          : url.pathname === '/v1/lab/configure' ? lab.configure(owner,input)
          : url.pathname === '/v1/lab/start' ? lab.start(owner,input)
          : url.pathname === '/v1/lab/decide' ? await lab.decide(owner,input)
          : url.pathname === '/v1/lab/observe' ? lab.observe(owner,input)
          : url.pathname === '/v1/lab/reconcile' ? lab.reconcile(owner,input) : undefined;
        return result ? json(response,result.status === 'denied' ? 409 : 200,result)
          : json(response,404,{ error: 'not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/recheck-receipt') {
        const result=await delivery().recheckDshReceipt(await body(request));
        return json(response,result.ok?200:409,result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/confirm-stopped') {
        const ok = delivery().confirmStopped(await body(request));
        return json(response, ok ? 200 : 409, { ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/handoff') {
        const ok = operations().handoff(await body(request));
        return json(response, ok ? 200 : 409, { ok });
      }
      if (request.method === 'POST' && url.pathname === '/v1/engineering/scope') {
        const ok = await delivery().setup(await body(request));
        return json(response, ok ? 200 : 404, { ok: Boolean(ok) });
      }
      if (request.method === 'POST' && url.pathname === '/v1/owner-title') {
        const { title } = ownerTitleRequest.parse(await body(request));
        return json(response, 200, { title: governance.setOwnerTitle(config.ownerId, title) });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/schedule') {
        const data = scheduleRequest.parse(await body(request));
        return operations().setSchedule(data.projectId, data.time)
          ? json(response, 200, operations().overview()) : json(response, 404, { error: 'project_not_found' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/wechat-topics') {
        const data = topicRequest.parse(await body(request));
        if (data.day !== undefined) return json(response, 400, { error: 'topic_date_not_supported',
          message: '选题只读取过去 24 小时，请省略 day。' });
        const round = await operations().topicRound(data.projectId);
        const status = { recorded: 200, duplicate: 200, denied: 409, busy: 409, unavailable: 404, empty: 404, unparsed: 502 }[round.status];
        return json(response, status, round);
      }
      if (request.method === 'POST' && url.pathname === '/v1/operations/wechat-topics/catch-up') {
        const data = catchUpTopicRequest.parse(await body(request));
        const round = await operations().catchUpScheduledRound(data.projectId);
        const status = { recorded: 200, duplicate: 200, denied: 409, busy: 409, unavailable: 404, empty: 404, unparsed: 502 }[round.status];
        return json(response, status, round);
      }
      const sourceEvent = /^\/v1\/fixture-sources\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/events$/.exec(url.pathname);
      if (request.method === 'POST' && sourceEvent) {
        const result = governance.ingestSourceEvent(config.ownerId, sourceEvent[1], await body(request));
        return respondToObservation(response, result);
      }
      if (request.method === 'GET') {
        const recent = url.searchParams.get('recent') === '1';
        const preview = /^\/v1\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/publications\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/preview$/.exec(url.pathname);
        if (preview) {
          const publication = governance.fixturePublicationPreview(config.ownerId, preview[1], preview[2]);
          return publication ? json(response, 200, publication) : json(response, 404, { error: 'publication_not_approvable' });
        }
        const projectExport = /^\/v1\/export-project\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(url.pathname);
        if (projectExport) {
          const result = governance.exportProject(config.ownerId, projectExport[1]);
          return json(response, result ? 200 : 404, result ?? { error: 'project_not_found' });
        }
        if (url.pathname === '/v1/reading-signals') {
          const timeZone = operations().timeZone();
          const day = url.searchParams.get('day') ?? localDay((config.now ?? Date.now)() - 86_400_000, timeZone);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(response, 400, { error: 'invalid_day' });
          return json(response, 200, { day, timeZone, signals: operations().signals(day) });
        }
        if (url.pathname === '/v1/operations') return json(response, 200, operations().overview());
        if (url.pathname === '/v1/topic-rounds') return json(response, 200, { rounds: governance.topicRounds(config.ownerId) });
        const draftText = /^\/v1\/operations\/drafts\/([^/]+)\/text$/.exec(url.pathname);
        if (draftText) {
          const text = await operations().draftText(id.parse(decodeURIComponent(draftText[1])));
          return text ? json(response, 200, text) : json(response, 404, { error: 'draft_text_not_found' });
        }
        const draftLifecycle = /^\/v1\/operations\/drafts\/([^/]+)\/lifecycle$/.exec(url.pathname);
        if (draftLifecycle) {
          const lifecycle = operations().draftLifecycle(id.parse(decodeURIComponent(draftLifecycle[1])));
          return lifecycle ? json(response, 200, lifecycle) : json(response, 404, { error: 'draft_not_found' });
        }
        const draftArticle = /^\/v1\/operations\/drafts\/([^/]+)\/article$/.exec(url.pathname);
        if (draftArticle) {
          const article = await operations().draftArticle(id.parse(decodeURIComponent(draftArticle[1])));
          return article ? json(response, 200, article) : json(response, 404, { error: 'draft_text_not_found' });
        }
        // Every draft has a ticket, so every draft's status is needed (LIMIT -1 is no limit in SQLite).
        if (url.pathname === '/v1/tickets') return json(response, 200, { cards: delivery().board({
          drafts: config.operations?.drafts(-1), ideas: config.exploration?.list(config.ownerId) }) });
        if (url.pathname === '/v1/tickets/history') {
          const cursorParam = url.searchParams.get('after');
          const after = cursorParam === null ? undefined : decodeTicketHistoryCursor(cursorParam);
          if (after === null) throw new RequestError(400, 'invalid_cursor');
          const filters = z.object({ projectId: id.optional(), department: z.enum(employeeDepartments).optional(),
            status: z.enum(['done', 'cancelled']).optional(), q: z.string().trim().max(128).optional() })
            .parse(Object.fromEntries(url.searchParams));
          return json(response, 200, delivery().ticketHistory({
            drafts: config.operations?.drafts(-1), ideas: config.exploration?.list(config.ownerId),
          }, filters, after));
        }
        const statusTicket = /^\/v1\/tickets\/([A-Z]{2,5}-\d{5,})\/status$/.exec(url.pathname);
        if (statusTicket) {
          const result = config.workStatus?.(statusTicket[1]!);
          return result ? json(response, 200, result) : json(response, 404, { error: 'ticket_not_found' });
        }
        const ticket = /^\/v1\/tickets\/([A-Z]{2,5}-\d{5,})$/.exec(url.pathname);
        if (ticket) {
          if (config.ticketTrash?.removed(ticket[1]!)) return json(response, 404, {error:'ticket_not_found'});
          const detail = delivery().ticketDetail(ticket[1]!);
          return detail ? json(response, 200, detail) : json(response, 404, { error: 'ticket_not_found' });
        }
        if (url.pathname === '/v1/engineering') {
          const projectId = url.searchParams.get('projectId');
          return json(response, 200, { deliveries: delivery().overview(projectId === null ? undefined : id.parse(projectId)) });
        }
        if (url.pathname === '/v1/agents') return json(response, 200, agents().overview());
        if (url.pathname === '/v1/skills') return json(response, 200, await scanSkills(skills()));
        if (url.pathname === '/v1/hosts') return json(response, 200, await hosts().overview());
        if (url.pathname === '/v1/channels') return json(response, 200, channels().status());
        if (url.pathname === '/v1/secretary/messages') return json(response, 200, secretary().chatState());
        const messageReceipt=/^\/v1\/secretary\/messages\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/receipt$/.exec(url.pathname);
        if (messageReceipt) {
          const receipt=secretary().messageReceipt(messageReceipt[1]!);
          return receipt ? json(response,200,receipt) : json(response,404,{error:'message_not_found'});
        }
        const messageImage = /^\/v1\/secretary\/messages\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/images\/([1-4])$/.exec(url.pathname);
        if (messageImage) {
          const image = secretary().image(messageImage[1], Number(messageImage[2]));
          if (!image) return json(response, 404, { error: 'not_found' });
          response.writeHead(200, { 'content-type': image.mime, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
          return response.end(image.data);
        }
        if (url.pathname === '/v1/voice') return json(response, 200, await voice().status());
        const speech = /^\/v1\/secretary\/messages\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/speech$/.exec(url.pathname);
        if (speech) {
          const message = secretary().messages(1, speech[1])[0];
          if (!message?.reply || message.state !== 'answered') return json(response, 404, { error: 'not_found' });
          // Reading stops when the desktop stops listening.
          const listening = new AbortController();
          response.on('close', () => listening.abort());
          let audio: AsyncIterator<Uint8Array> | undefined;
          let first: IteratorResult<Uint8Array> | undefined;
          try {
            audio = (await voice().speak(message.reply, listening.signal))?.[Symbol.asyncIterator]();
            if (!audio) return json(response, 409, { error: 'voice_not_configured' });
            first = await audio.next();
          } catch (error) {
            if (listening.signal.aborted) return;
            const status = (error as { status?: unknown }).status;
            return json(response, 502, { error: 'speech_failed', detail: (error as Error).message.slice(0, 300),
              ...(typeof status === 'number' ? { upstreamStatus: status } : {}) });
          }
          // Nothing worth saying (the reply was only markup): not an error, and not a missing key.
          if (first.done) { response.writeHead(204); return response.end(); }
          response.writeHead(200, { 'content-type': 'audio/pcm;rate=24000;channels=1', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          try {
            for (let part: IteratorResult<Uint8Array> = first; !part.done; part = await audio.next()) {
              // A listener that leaves while the socket is full never drains; its leaving ends the wait.
              if (!response.write(part.value)) await once(response, 'drain', { signal: listening.signal });
            }
          } catch (error) {
            if (!listening.signal.aborted) process.stderr.write(`[voice error] ${(error as Error).message}\n`);
          } finally {
            await audio.return?.().catch(() => undefined);
          }
          return response.end();
        }
        if (url.pathname === '/v1/secretary/memory') return json(response, 200, { session: secretary().session(), memory: await secretary().memory() });
        if (url.pathname === '/v1/secretary/notifications') {
          return json(response, 200, { deliveries: secretary().notificationDeliveries() });
        }
        const notification = /^\/v1\/secretary\/notifications\/([1-9][0-9]*)\/attempts$/.exec(url.pathname);
        if (notification) {
          const feedSequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(Number(notification[1]));
          return json(response, 200, { attempts: secretary().notificationAttempts(feedSequence) });
        }
        switch (url.pathname) {
          case '/v1/status':
            return json(response, 200, {
              projects: governance.status(config.ownerId), localNode: governance.localCapacity(),
              portfolioBudget: governance.portfolioBudget(config.ownerId),
              planningAllowance: governance.planningAllowance(config.ownerId),
              ...(config.executionCapacity ? { executionCapacity:config.executionCapacity() } : {}),
              ...(config.runtimeHealth ? { runtime: config.runtimeHealth() } : {}),
            });
          case '/v1/workspace-settings':
            return json(response, 200, governance.workspaceSettings(config.ownerId));
          case '/v1/owner-title':
            return json(response, 200, { title: governance.ownerTitle(config.ownerId) });
          case '/v1/project-discovery':
            return json(response, 200, await discover());
          case '/v1/ideas':
            return json(response, 200, { ideas: governance.ideas(config.ownerId) });
          case '/v1/inbox':
            return json(response, 200, { ...governance.inbox(config.ownerId),
              ...(designs ? { designs:designs.list(),designRoster:designs.roster(),ledger:await designs.ledger() } : {}), ...(ownerPreview ? { decisionPreview: ownerPreview.cards() } : {}) });
          case '/v1/schema/owner-command':
            return json(response, 200, ownerCommandJsonSchema());
          case '/v1/schema/owner-message':
            return json(response, 200, ownerMessageJsonSchema());
          case '/v1/schema/owner-message-confirmation':
            return json(response, 200, ownerMessageJsonSchema(true));
          case '/v1/schema/fixture-source-event':
            return json(response, 200, fixtureSourceEventJsonSchema());
          case '/v1/sources':
            return json(response, 200, { sources: governance.sources(config.ownerId) });
          case '/v1/observations':
            return json(response, 200, { observations: governance.observations(config.ownerId, cursor(url)) });
          case '/v1/audit':
            return json(response, 200, { decisions: governance.audit(config.ownerId, cursor(url)) });
          case '/v1/events':
            return json(response, 200, { events: governance.events(config.ownerId, cursor(url)) });
          case '/v1/reports':
            return json(response, 200, { reports: governance.reports(config.ownerId, cursor(url)) });
          case '/v1/department-reports':
            return json(response, 200, { reports: governance.departmentReports(config.ownerId, cursor(url)) });
          case '/v1/secretary/feed': {
            const feed = governance.secretaryFeed(config.ownerId, cursor(url), undefined, recent);
            const notes = config.secretary?.notes(feed.entries.map(entry => entry.sequence));
            return json(response, 200, notes ? { ...feed, entries: feed.entries.map(entry => notes.has(entry.sequence)
              ? { ...entry, note: notes.get(entry.sequence) } : entry) } : feed);
          }
          case '/v1/briefs':
            return json(response, 200, { briefs: governance.briefs(config.ownerId, cursor(url), undefined, recent) });
          case '/v1/finance':
            return json(response, 200, { receipts: governance.finance(config.ownerId, cursor(url)), shared: governance.sharedFinance(config.ownerId) });
          case '/v1/feedback':
            return json(response, 200, { feedback: governance.feedback(config.ownerId, cursor(url)) });
          case '/v1/owner-messages': {
            const ids = url.searchParams.get('ids');
            const requested = ids === null ? undefined : z.array(id).min(1).max(100).parse(ids.split(','));
            return json(response, 200, { messages: governance.ownerMessages(config.ownerId, cursor(url), undefined, recent, requested) });
          }
          case '/v1/experiment-assessments':
            return json(response, 200, { assessments: governance.experimentAssessments(config.ownerId, cursor(url)) });
          case '/v1/publication-reach':
            return json(response, 200, { reports: governance.publicationReachReports(config.ownerId, cursor(url), undefined, recent) });
          case '/v1/wechat/reads':
            return json(response, 200, { reads: governance.wechatReads(config.ownerId, cursor(url)) });
          case '/v1/wechat/backfills':
            return json(response, 200, { backfills: governance.wechatBackfills(config.ownerId, cursor(url)) });
          case '/v1/wechat/reach':
            return json(response, 200, { reports: governance.wechatReachReports(config.ownerId, cursor(url), undefined, recent) });
          case '/v1/attention':
            return json(response, 200, { policy: governance.attentionPolicy(config.ownerId),
              digests: governance.attention(config.ownerId, cursor(url), undefined, recent) });
          case '/v1/memories':
            return json(response, 200, { memories: governance.memories(config.ownerId, cursor(url)) });
        }
      }
      json(response, 404, { error: 'not_found' });
    } catch (error) {
      if (error instanceof RequestError) return json(response, error.status, { error: error.code });
      if (error instanceof WorkspaceRegistryError) return json(response,409,{error:error.reason});
      if (error instanceof CommandConflict) return json(response, 409, { error: error.message });
      if (error instanceof ZodError) {
        return json(response, 400, {
          error: 'invalid_command',
          issues: error.issues.map(issue => ({ path: issue.path, code: issue.code })),
        });
      }
      process.stderr.write('Perpetua control command failed\n');
      json(response, 500, { error: 'internal_error' });
    }
  });
}
