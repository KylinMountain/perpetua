import { createHash } from 'node:crypto';
import { z } from 'zod';
import { id } from './domain.js';

const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const nodeEventSchema = z.strictObject({
  protocolVersion: z.literal(1),
  messageId: id,
  nodeId: id,
  identityVersion: integer.min(1),
  incarnation: z.string().regex(/^[0-9a-f]{32}$/),
  dispatchId: id,
  attempt: integer.min(1),
  epoch: integer.min(1),
  sequence: integer,
  timestamp: integer,
  payloadDigest: digest,
  payload: z.json(),
});

export function nodeEventJsonSchema() {
  return z.toJSONSchema(nodeEventSchema, { io: 'input', target: 'draft-2020-12' });
}

type Json = z.infer<ReturnType<typeof z.json>>;
type NodeEvent = z.infer<typeof nodeEventSchema>;
type NodeIdentity = Pick<NodeEvent, 'nodeId' | 'identityVersion'>;
export type DispatchFence = Pick<NodeEvent, 'incarnation' | 'dispatchId' | 'attempt' | 'epoch'> & NodeIdentity;

function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key]));
    return '{' + fields.join(',') + '}';
  }
  return JSON.stringify(value);
}

export function nodePayloadDigest(payload: Json): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export function acceptNodeEvent(raw: unknown, peer: NodeIdentity, current: DispatchFence) {
  const parsed = nodeEventSchema.safeParse(raw);
  if (!parsed.success) return { accepted: false, reason: 'invalid_event' } as const;
  const event = parsed.data;
  if (event.nodeId !== peer.nodeId || event.identityVersion !== peer.identityVersion
    || peer.nodeId !== current.nodeId || peer.identityVersion !== current.identityVersion) {
    return { accepted: false, reason: 'stale_or_unbound_node' } as const;
  }
  if (event.incarnation !== current.incarnation || event.dispatchId !== current.dispatchId
    || event.attempt !== current.attempt || event.epoch !== current.epoch) {
    return { accepted: false, reason: 'stale_dispatch_fence' } as const;
  }
  if (event.payloadDigest !== nodePayloadDigest(event.payload)) {
    return { accepted: false, reason: 'payload_digest_mismatch' } as const;
  }
  return { accepted: true, event } as const;
}
