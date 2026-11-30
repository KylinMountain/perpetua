import { createHash } from 'node:crypto';

export const name = 'perpetua-employee-bridge';
export const inject = ['tools'];

const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

export function apply(ctx, config) {
  const origin = new URL(config?.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port
    || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Perpetua Employee bridge requires an explicit loopback HTTP origin');
  }
  const token = process.env.PERPETUA_DSH_BRIDGE_TOKEN;
  if (!token || !/^[\x21-\x7e]{24,}$/.test(token)) throw new Error('Missing Perpetua Employee bridge token');
  const endpoint = new URL('/v1/integrations/dsh/source', origin);
  const shutdown = new AbortController();

  async function request(execution, body) {
    const response = await fetch(endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([execution.signal, shutdown.signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok && response.status !== 409) {
      await response.body?.cancel();
      throw new Error('Perpetua Employee bridge returned HTTP ' + response.status);
    }
    return response.json();
  }

  const output = {
    schema: object({
      state: { type: 'string' }, cursor: { type: 'integer' },
      replayThrough: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
      projectCount: { type: 'integer' }, reason: { type: 'string' },
    }, ['state', 'cursor']),
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  };
  const removeObservation = ctx.tools.register({
    name: 'perpetua_observe',
    description: 'Submit an observation to the single Perpetua project configured for this bridge. Replay with the same event ID and sequence.',
    parameters: object({
      eventId: { type: 'string', description: 'Use a stable short identifier.' },
      sequence: { type: 'integer', description: 'The next positive source sequence.' },
      observedAt: { type: 'integer', description: 'Observation time in Unix milliseconds.' },
      text: { type: 'string', description: 'Observation text, up to 8000 characters.' },
    }, ['eventId', 'sequence', 'observedAt', 'text']),
    output,
    execute: ({ eventId, sequence, observedAt, text }, execution) => request(execution, {
      schemaVersion: 1, eventId, sequence, observedAt, text,
      evidenceDigest: createHash('sha256').update(text).digest('hex'),
    }),
  });
  const removeStatus = ctx.tools.register({
    name: 'perpetua_source_status',
    description: 'Read the last committed observation cursor and replay watermark for this bridge.',
    parameters: object({}, []),
    output,
    execute: (_args, execution) => request(execution),
  });
  ctx.effect(() => () => {
    shutdown.abort();
    removeObservation();
    removeStatus();
  });
}
