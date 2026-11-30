import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { required } from './model.js';
import type { Store } from './store.js';

const maxBytes = 32 * 1024;
export const bridgeRoute = '/api/dsh/v1';

export interface BridgeScope {
  projectId: string;
  token: string;
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const hash = (text: string) => createHash('sha256').update(text).digest();

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
    throw new RequestError(415, 'Expected application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new RequestError(413, 'Proposal exceeds 32 KiB');
    }
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid proposal');
  return value;
}

export function dshBridge(store: Store, scope: BridgeScope, dashboardToken: string) {
  required(scope.projectId, 'bridge project ID', 128);
  if (scope.token.length < 24 || scope.token === dashboardToken) {
    throw new Error('DSH bridge requires a separate token of at least 24 characters');
  }
  store.project(scope.projectId);
  const auth = hash('Bearer ' + scope.token);
  const project = scope.projectId;
  const source = 'dsh:' + hash(project).toString('hex');
  return async (req: IncomingMessage, url: URL): Promise<{status: number; body: unknown}> => {
    if (!timingSafeEqual(auth, hash(req.headers.authorization ?? ''))) {
      return {status: 401, body: {error: 'Unauthorized'}};
    }
    try {
      if (req.method === 'GET') {
        const eventId = required(url.searchParams.get('eventId'), 'event ID', 128);
        const task = store.taskForEvent(source, eventId);
        if (!task) return {status: 404, body: {error: 'Proposal not found'}};
        return {status: 200, body: {...task, projectId: project}};
      }
      if (req.method !== 'POST') return {status: 405, body: {error: 'Method not allowed'}};
      const {eventId, task} = await json(req);
      const event = required(eventId, 'event ID', 128);
      if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('Invalid task');
      const id = 'dsh-' + hash(JSON.stringify([project, event])).toString('hex');
      store.submit(source, event, {...task, id, projectId: project});
      return {status: 200, body: {...store.taskForEvent(source, event), projectId: project}};
    } catch (error) {
      if (error instanceof RequestError) return {status: error.status, body: {error: error.message}};
      if (error instanceof Error && error.message === 'Conflicting duplicate event') {
        return {status: 409, body: {error: error.message}};
      }
      return {status: 400, body: {error: 'Invalid DSH bridge request'}};
    }
  };
}
