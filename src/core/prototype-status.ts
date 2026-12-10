/** Status returned across the prototype bridge; no department owns the transport contract. */
export type PrototypeStatus = { state: 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
  evidence?: unknown; usedUnits?: number; reason?: string; processStopped?: boolean };
