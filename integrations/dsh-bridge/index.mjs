export const name = 'perpetua-dsh-bridge';
export const inject = ['tools'];

const text = {type: 'string'};
const integer = {type: 'integer'};
const object = (properties, required) => ({type: 'object', properties, required, additionalProperties: false});

export function apply(ctx, config) {
  const origin = new URL(config?.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Perpetua bridge requires an explicit loopback HTTP origin');
  }
  const token = process.env.PERPETUA_DSH_BRIDGE_TOKEN;
  if (typeof token !== 'string' || token.length < 24) throw new Error('Missing Perpetua bridge token');
  const endpoint = new URL('/api/dsh/v1', origin);
  const shutdown = new AbortController();
  async function request(params, signal, proposal) {
    const url = new URL(endpoint);
    if (!proposal) url.searchParams.set('eventId', params.eventId);
    const response = await fetch(url, {
      method: proposal ? 'POST' : 'GET',
      headers: {authorization: 'Bearer ' + token, ...(proposal ? {'content-type': 'application/json'} : {})},
      redirect: 'error',
      signal: AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(5000)]),
      body: proposal ? JSON.stringify(params) : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Perpetua bridge returned HTTP ' + response.status);
    }
    return response.json();
  }

  const output = {
    schema: object({taskId: text, status: text, projectId: text}, ['taskId', 'status', 'projectId']),
    render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
  };
  const removeProposal = ctx.tools.register({
    name: 'perpetua_propose',
    description: 'Propose a task in the configured Perpetua project. Use a stable eventId for retries. The operator must authorize the proposal separately.',
    parameters: object({
      eventId: text,
      task: object({
        goal: text, prompt: text, evidencePath: text, expectedSha256: text,
        adapter: {type: 'string', enum: ['fake', 'dsh', 'codex', 'claude', 'acp']},
        reserveUnits: integer, timeoutMs: integer, dueAt: integer,
      }, ['goal', 'prompt', 'evidencePath', 'expectedSha256', 'adapter', 'reserveUnits']),
    }, ['eventId', 'task']),
    output,
    execute: (args, execution) => request(args, execution.signal, true),
  });
  const removeStatus = ctx.tools.register({
    name: 'perpetua_status',
    description: 'Look up the current status of a proposal previously sent through this Perpetua bridge.',
    parameters: object({eventId: text}, ['eventId']),
    output,
    execute: (args, execution) => request(args, execution.signal, false),
  });
  ctx.effect(() => () => {
    shutdown.abort();
    removeStatus();
    removeProposal();
  });
}
