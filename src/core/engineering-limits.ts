import { z } from 'zod';

// Dependency-free limits shared by engineering dispatch and the laboratory, which
// checks a prototype scope before it reserves budget for that dispatch.
export const engineeringCheckPath = z.string().min(1).max(240).refine(s => s.split('/').every(part => /^[\w][\w.-]*$/.test(part)));
export const continuationWindowMs = 7 * 86_400_000;
