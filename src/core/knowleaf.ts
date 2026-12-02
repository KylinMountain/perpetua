import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

// A collector-side adapter: converts records from a KnowLeaf receiver database into Perpetua reading signals,
// which the CLI then pushes to the daemon. The daemon itself never opens KnowLeaf's database.

const knowLeafBody = z.object({
  source: z.string(), action: z.string().default('share'), url: z.string().url(), title: z.string().optional(),
  captured: z.string(), action_at: z.string().nullable().optional(),
});
const actions = new Set(['share', 'repost', 'favorite', 'like', 'read']);
const sources = new Set(['x', 'wechat', 'chat']);

export function knowLeafSignals(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`SELECT s.fact,s.body,e.title AS entry_title,e.summary FROM signals s LEFT JOIN entries e ON e.key=s.key
      ORDER BY s.rowid`).all().flatMap(row => {
      let body;
      try { body = knowLeafBody.safeParse(JSON.parse(String(row.body))); } catch { return []; }
      if (!body.success) return [];
      const occurredAt = Date.parse(body.data.action_at ?? body.data.captured);
      if (!Number.isFinite(occurredAt) || occurredAt <= 0) return [];
      const title = String(row.entry_title ?? body.data.title ?? '').trim().slice(0, 500);
      const text = row.summary == null ? '' : String(row.summary).trim().slice(0, 20_000);
      return [{
        source: sources.has(body.data.source) ? body.data.source : 'knowleaf', externalId: String(row.fact).slice(0, 256),
        action: actions.has(body.data.action) ? body.data.action : 'share', url: body.data.url, occurredAt,
        ...(title ? { title } : {}), ...(text ? { text } : {}),
      }];
    });
  } finally {
    db.close();
  }
}
