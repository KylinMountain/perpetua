import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import type { Governance } from './governance.js';
import { decimalHalf, twiceMedian } from './publication-reach.js';
import { wechatGrant, type WechatReader, type WechatSnapshot, validWechatReadDate } from './wechat-article-reader.js';

const subject = z.strictObject({ projectId: id, draftId: id, accountId: id, articleId: z.string().regex(/^\d{1,24}_\d{1,8}$/) });
const link = subject.extend({ publishedAt: z.number().int().positive(), cohort: z.string().trim().min(1).max(100) });
const observation = subject.extend({ hours: z.union([z.literal(6),z.literal(24),z.literal(72)]),
  readUsers: z.number().int().nonnegative(), windowEnd: z.number().int().positive(), evidence: z.string().trim().min(1).max(500) });
type Window = { draft_id: string; project_id: string; account_id: string; article_id: string; published_at: number; cohort: string;
  hours: number; due_at: number; state: string; read_users: number | null; source: string | null; digest: string };
const hour = 3_600_000;
const from = ' FROM article_links l JOIN article_windows w ON w.owner_id=l.owner_id AND w.draft_id=l.draft_id ';
const fields = 'l.project_id,l.draft_id,l.account_id,l.article_id,l.published_at,l.digest,l.cohort,w.hours,w.due_at,w.state,w.read_users,w.source';

export class ArticleFollowup {
  constructor(private db: DatabaseSync, private owner: string, private governance: Governance, private now: () => number) {}

  link(raw: unknown) {
    const data = link.parse(raw);
    if (data.publishedAt > this.now()) return false;
    const old = this.db.prepare('SELECT * FROM article_links WHERE owner_id=? AND draft_id=?').get(this.owner,data.draftId);
    if (old) return old.project_id === data.projectId && old.account_id === data.accountId && old.article_id === data.articleId
      && old.published_at === data.publishedAt && old.cohort === data.cohort;
    const draft = this.db.prepare(`SELECT a.digest FROM operations_publications p JOIN draft_approvals a
      ON a.owner_id=p.owner_id AND a.report_id=p.report_id WHERE p.owner_id=? AND p.project_id=? AND p.draft_id=?
      AND p.state='published' AND p.media_id IS NOT NULL AND p.finished_at<=?`).get(this.owner,data.projectId,data.draftId,data.publishedAt);
    if (!draft) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const saved = this.db.prepare('INSERT OR IGNORE INTO article_links VALUES (?,?,?,?,?,?,?,?)').run(this.owner,
        data.projectId,data.draftId,draft.digest,data.accountId,data.articleId,data.publishedAt,data.cohort);
      if (saved.changes) for (const hours of [6,24,72]) {
        this.db.prepare("INSERT INTO article_windows VALUES (?,?,?,?,'pending',NULL,NULL,NULL,NULL)").run(this.owner,data.draftId,
          hours,data.publishedAt + hours * hour);
      }
      this.db.exec('COMMIT');
      return Boolean(saved.changes);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  record(raw: unknown) {
    const data = observation.parse(raw);
    const row = this.db.prepare('SELECT ' + fields + from + ' WHERE l.owner_id=? AND l.draft_id=? AND w.hours=?')
      .get(this.owner,data.draftId,data.hours) as Window | undefined;
    if (!row || row.project_id !== data.projectId || row.article_id !== data.articleId || row.account_id !== data.accountId
      || data.windowEnd !== row.due_at || this.now() < row.due_at) return false;
    if (row.state === 'observed') return row.read_users === data.readUsers && row.source === data.evidence;
    return this.governance.departmentTransaction(() => {
      this.db.prepare("UPDATE article_windows SET state='observed',read_users=?,source=?,recorded_at=? WHERE owner_id=? AND draft_id=? AND hours=?")
      .run(data.readUsers,data.evidence,this.now(),this.owner,data.draftId,data.hours);
      this.report({ ...row, state:'observed', read_users:data.readUsers, source:data.evidence });
      return true;
    });
  }

  private assessment(row: Window) {
    const peers = this.db.prepare('SELECT w.read_users,l.article_id' + from + ` WHERE l.owner_id=? AND l.project_id=? AND l.account_id=?
      AND l.cohort=? AND l.published_at<? AND w.hours=? AND w.state='observed' ORDER BY l.published_at DESC LIMIT 12`)
      .all(this.owner,row.project_id,row.account_id,row.cohort,row.published_at,row.hours);
    const median = twiceMedian(peers.map(peer => Number(peer.read_users)));
    const below = row.read_users !== null && median !== null && 2n * BigInt(row.read_users) < median;
    return { draftId:row.draft_id, version:row.digest, articleId:row.article_id, hours:row.hours, state:row.state, dueAt:row.due_at,
      reads:row.read_users, evidence:row.source, baseline:median === null ? null : decimalHalf(median), peers:peers.map(p=>p.article_id),
      conclusion:below ? '低于同类文章中位数，原因未知' : '原因未知',
      suggestion:below ? '下一篇仅调整标题角度，保持栏目和分发方式，按相同窗口比较。' : null };
  }

  reviews(projectId?: string) {
    const rows = this.db.prepare('SELECT ' + fields + from + ' WHERE l.owner_id=?' + (projectId ? ' AND l.project_id=?' : '')
      + ' ORDER BY l.published_at DESC,w.hours DESC LIMIT 60').all(...(projectId ? [this.owner,projectId] : [this.owner])) as Window[];
    return rows.map(row => this.assessment(row));
  }

  private report(row: Window) {
    const a = this.assessment(row);
    const key = 'article-' + createHash('sha256').update(row.draft_id).digest('hex').slice(0,32) + '-' + row.hours;
    this.governance.reportFromDepartment(this.owner,{ projectId:row.project_id, department:'operations', reportId:key + '-' + row.state,
      factKey:key, causationId:row.draft_id, kind:'result', urgency:'digest', createdAt:this.now(), evidenceRefs:[row.draft_id],
      summary:`文章 ${row.article_id} 发表 ${row.hours} 小时，累计阅读人数 ${a.reads ?? '未知'}，同类基线 ${a.baseline ?? '不足'}。${a.conclusion}。${a.suggestion ?? ''}` });
  }

  async due(reader?: WechatReader) {
    const row = this.db.prepare('SELECT ' + fields + from + ` WHERE l.owner_id=? AND w.due_at<=? AND w.state='pending' AND (w.requested_at IS NULL OR w.requested_at<=?)
      ORDER BY w.due_at LIMIT 1`).get(this.owner,this.now(),this.now()-hour) as Window | undefined;
    if (!row) return false;
    const scope = { ownerId:this.owner, projectId:row.project_id };
    const date = new Date(row.published_at + 8 * hour).toISOString().slice(0,10);
    const aligned = (row.due_at + 8 * hour) % (24 * hour) === 0;
    if (aligned && reader && reader.accountId === row.account_id && wechatGrant(this.db,scope,row.account_id) && validWechatReadDate(date,this.now())) {
      const result = await this.governance.readWechatArticles(this.owner,{ projectId:row.project_id,accountId:row.account_id,publishedOn:date },reader);
      // Daily cumulative data matches an elapsed-hour window only when the boundaries coincide.
      if ((result.status === 'recorded' || result.status === 'duplicate') && wechatGrant(this.db,scope,row.account_id)) {
        const day = new Date(row.due_at + 8 * hour - 1).toISOString().slice(0,10);
        const source = this.db.prepare(`SELECT source_digest,snapshot FROM wechat_article_reads WHERE owner_id=? AND project_id=?
          AND account_id=? AND published_on=? AND sequence=?`).get(this.owner,row.project_id,row.account_id,date,result.sequence);
        const snapshot = source ? JSON.parse(String(source.snapshot)) as WechatSnapshot : null;
        const value = snapshot?.articles.find(a=>a.articleId === row.article_id)?.days.find(d=>d.on === day)?.readUsers;
        if (snapshot?.freshness === 'current' && value != null && this.record({ projectId:row.project_id,draftId:row.draft_id,
          accountId:row.account_id,articleId:row.article_id,hours:row.hours,windowEnd:row.due_at,readUsers:value,evidence:String(source!.source_digest) })) return true;
      }
      if (result.status !== 'denied' && this.now() < row.due_at + 24 * hour) {
        this.db.prepare("UPDATE article_windows SET requested_at=? WHERE owner_id=? AND draft_id=? AND hours=? AND state='pending'")
          .run(this.now(), this.owner, row.draft_id, row.hours);
        return true;
      }
    }
    return this.governance.departmentTransaction(() => {
      if (this.db.prepare("UPDATE article_windows SET state='missing',requested_at=? WHERE owner_id=? AND draft_id=? AND hours=? AND state='pending'")
        .run(this.now(),this.owner,row.draft_id,row.hours).changes) this.report({ ...row, state:'missing' });
      return true;
    });
  }
}
