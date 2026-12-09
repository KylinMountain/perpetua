import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from '../../core/domain.js';
import type { Governance } from '../../core/governance.js';
import { decimalHalf, twiceMedian } from './publication-reach.js';
import { resolveWechatReader, wechatGrant, type WechatReader, type WechatReaderFor, type WechatSnapshot, validWechatReadDate } from './wechat-article-reader.js';

const articleId = z.string().regex(/^\d{1,24}_\d{1,8}$/);
const subject = z.strictObject({ projectId: id, draftId: id, accountId: id, articleId });
const publicUrl = z.string().url().refine(raw => {
  const url = new URL(raw);
  return url.origin === 'https://mp.weixin.qq.com' && !url.username && !url.password
    && (url.pathname === '/s' || url.pathname.startsWith('/s/'));
});
const receipt = z.strictObject({ accountId: id, articleId, publishedAt: z.number().int().positive(),
  mediaId: z.string().min(1).max(512), publicUrl: publicUrl.optional(), note: z.string().trim().min(1).max(2000).optional() });
const link = subject.extend({ publishedAt: z.number().int().positive(), cohort: z.string().trim().min(1).max(100),
  windowPolicy: z.enum(['calendar','elapsed']).optional(), evidence: z.strictObject({ kind: z.enum(['manual','external']),
    reference: z.string().trim().min(1).max(1000), receipt }) });
const observation = subject.extend({ hours: z.union([z.literal(6),z.literal(24),z.literal(72),z.literal(168)]),
  readUsers: z.number().int().nonnegative(), windowEnd: z.number().int().positive(), evidence: z.string().trim().min(1).max(500) });
type Window = { draft_id: string; project_id: string; account_id: string; article_id: string; published_at: number; cohort: string;
  hours: number; due_at: number; state: string; read_users: number | null; source: string | null; digest: string;
  window_kind: 'calendar' | 'elapsed'; period_days: number | null; stat_date: string | null; window_label: string | null };
const hour = 3_600_000;
const day = 24 * hour;
const localDate = (at: number) => new Date(at + 8 * hour).toISOString().slice(0,10);
const from = ` FROM article_links l JOIN article_windows w ON w.owner_id=l.owner_id AND w.draft_id=l.draft_id
  LEFT JOIN article_window_specs s ON s.owner_id=w.owner_id AND s.draft_id=w.draft_id AND s.hours=w.hours `;
const fields = `l.project_id,l.draft_id,l.account_id,l.article_id,l.published_at,l.digest,l.cohort,w.hours,w.due_at,w.state,w.read_users,w.source,
  coalesce(s.kind,'elapsed') AS window_kind,s.period_days,s.stat_date,s.label AS window_label`;
export type FollowupOperator = (projectId:string,draftId:string,hours:number,runtime:'wechat-reader'|'article-followup') =>
  { current():boolean; record(reportId?:string):void } | undefined;

export class ArticleFollowup {
  constructor(private db: DatabaseSync, private owner: string, private governance: Governance, private now: () => number,
    private operator?:FollowupOperator) {}

  link(raw: unknown) {
    const data = link.parse(raw);
    const proof = data.evidence;
    if (data.publishedAt > this.now() || proof.receipt.accountId !== data.accountId || proof.receipt.articleId !== data.articleId
      || proof.receipt.publishedAt !== data.publishedAt) return false;
    const old = this.db.prepare('SELECT * FROM article_links WHERE owner_id=? AND draft_id=?').get(this.owner,data.draftId);
    if (old && (old.project_id !== data.projectId || old.account_id !== data.accountId || old.article_id !== data.articleId
      || old.published_at !== data.publishedAt || old.cohort !== data.cohort)) return false;
    const draft = this.db.prepare(`SELECT a.digest,p.media_id,p.uploaded_account_id FROM operations_publications p JOIN draft_approvals a
      ON a.owner_id=p.owner_id AND a.report_id=coalesce(p.uploaded_report_id,CASE WHEN p.state='published' THEN p.report_id END)
      LEFT JOIN operations_draft_jobs j ON j.owner_id=p.owner_id AND j.draft_id=p.draft_id
      WHERE p.owner_id=? AND p.project_id=? AND p.draft_id=? AND p.media_id IS NOT NULL
      AND (j.draft_id IS NULL OR p.uploaded_revision=j.revision)
      AND coalesce(p.detail,'') NOT IN ('upload_outcome_unknown','cancelled_upload_outcome_unknown')
      AND coalesce(p.uploaded_at,CASE WHEN p.state='published' THEN p.finished_at END)<=?`)
      .get(this.owner,data.projectId,data.draftId,data.publishedAt);
    if (!draft || proof.receipt.mediaId !== draft.media_id
      || (draft.uploaded_account_id !== null && draft.uploaded_account_id !== data.accountId)) return false;
    let sourceDigest: string | null = null;
    if (proof.kind === 'manual') {
      if (!proof.receipt.note) return false;
    } else {
      const sequence = /^wechat-read:(\d+)$/.exec(proof.reference)?.[1];
      if (!sequence || !Number.isSafeInteger(Number(sequence))) return false;
      const source = this.db.prepare(`SELECT snapshot,source_digest FROM wechat_article_reads WHERE owner_id=? AND project_id=?
        AND account_id=? AND published_on=? AND sequence=?`).get(this.owner,data.projectId,data.accountId,localDate(data.publishedAt),Number(sequence));
      const snapshot = source ? JSON.parse(String(source.snapshot)) as WechatSnapshot : null;
      const article = snapshot?.articles.find(item => item.articleId === data.articleId);
      if (!source || !article || (proof.receipt.publicUrl && proof.receipt.publicUrl !== article.publicUrl)) return false;
      sourceDigest = String(source.source_digest);
    }
    const existingEvidence = this.db.prepare('SELECT evidence_digest,window_policy FROM article_publication_evidence WHERE owner_id=? AND draft_id=?')
      .get(this.owner,data.draftId);
    // Existing elapsed windows retain their identity and readings. Attaching proof is not permission to rewrite history.
    const policy = data.windowPolicy ?? String(existingEvidence?.window_policy ?? (old ? 'elapsed' : 'calendar'));
    if (old && !existingEvidence && policy !== 'elapsed') return false;
    const body = { ...proof, sourceDigest, draftDigest: String(draft.digest),
      assurance: proof.kind === 'manual' ? 'owner_attested' : 'source_identity_verified' };
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    if (existingEvidence) return existingEvidence.evidence_digest === digest && existingEvidence.window_policy === policy;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const saved = this.db.prepare('INSERT OR IGNORE INTO article_links VALUES (?,?,?,?,?,?,?,?)').run(this.owner,
        data.projectId,data.draftId,draft.digest,data.accountId,data.articleId,data.publishedAt,data.cohort);
      if (!saved.changes && !old) {
        // The same public article may already belong to another draft. Do not leave an orphan evidence row.
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('INSERT INTO article_publication_evidence VALUES (?,?,?,?,?,?,?,?)').run(this.owner,data.draftId,
        proof.kind,proof.reference,digest,JSON.stringify(body),this.now(),policy);
      if (saved.changes) {
        const midnight = Date.parse(localDate(data.publishedAt) + 'T00:00:00+08:00');
        const periods = policy === 'calendar' ? [1,3,7] : [6,24,72];
        for (const period of periods) {
          const hours = policy === 'calendar' ? period * 24 : period;
          const due = policy === 'calendar' ? midnight + period * day : data.publishedAt + period * hour;
          const statDate = (due + 8 * hour) % day === 0 ? localDate(due - 1) : null;
          const label = policy === 'calendar' ? `发表第 ${period} 个自然日结束（北京时间）` : `发表后 ${period} 小时`;
          this.db.prepare("INSERT INTO article_windows VALUES (?,?,?,?,'pending',NULL,NULL,NULL,NULL)").run(this.owner,data.draftId,hours,due);
          this.db.prepare('INSERT INTO article_window_specs VALUES (?,?,?,?,?,?,?)').run(this.owner,data.draftId,hours,policy,
            policy === 'calendar' ? period : null,statDate,label);
        }
      }
      this.db.exec('COMMIT');
      return Boolean(saved.changes || old);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  publication(draftId: string) {
    const row = this.db.prepare(`SELECT l.account_id AS accountId,l.article_id AS articleId,l.published_at AS publishedAt,l.cohort,
      e.kind,e.reference,e.evidence_digest AS evidenceDigest,e.receipt_json,coalesce(e.window_policy,'elapsed') AS windowPolicy
      FROM article_links l LEFT JOIN article_publication_evidence e ON e.owner_id=l.owner_id AND e.draft_id=l.draft_id
      WHERE l.owner_id=? AND l.draft_id=?`).get(this.owner,draftId);
    if (!row) return null;
    const { receipt_json, ...rest } = row;
    const proof = receipt_json ? JSON.parse(String(receipt_json)) : null;
    return { ...rest, evidenceAssurance: proof?.assurance ?? null, receipt: proof?.receipt ?? null,
      sourceDigest: proof?.sourceDigest ?? null, legacyAssociation: !proof };
  }

  record(raw: unknown) {
    const data = observation.parse(raw);
    const row = this.db.prepare('SELECT ' + fields + from + ' WHERE l.owner_id=? AND l.draft_id=? AND w.hours=?')
      .get(this.owner,data.draftId,data.hours) as Window | undefined;
    if (!row || row.project_id !== data.projectId || row.article_id !== data.articleId || row.account_id !== data.accountId
      || data.windowEnd !== row.due_at || this.now() < row.due_at) return false;
    if (row.state === 'observed') return row.read_users === data.readUsers && row.source === data.evidence;
    const operator=this.operator?.(row.project_id,row.draft_id,row.hours,'article-followup');
    if (this.operator && !operator) return false;
    return this.governance.departmentTransaction(() => {
      if (operator && !operator.current()) return false;
      this.db.prepare("UPDATE article_windows SET state='observed',read_users=?,source=?,recorded_at=? WHERE owner_id=? AND draft_id=? AND hours=?")
        .run(data.readUsers,data.evidence,this.now(),this.owner,data.draftId,data.hours);
      const reportId=this.report({ ...row, state:'observed', read_users:data.readUsers, source:data.evidence });
      operator?.record(reportId);
      return true;
    });
  }

  private assessment(row: Window) {
    const peers = this.db.prepare('SELECT w.read_users,l.article_id' + from + ` WHERE l.owner_id=? AND l.project_id=? AND l.account_id=?
      AND l.cohort=? AND l.published_at<? AND w.hours=? AND w.state='observed' AND coalesce(s.kind,'elapsed')=?
      ORDER BY l.published_at DESC LIMIT 12`)
      .all(this.owner,row.project_id,row.account_id,row.cohort,row.published_at,row.hours,row.window_kind);
    const median = twiceMedian(peers.map(peer => Number(peer.read_users)));
    const below = row.read_users !== null && median !== null && 2n * BigInt(row.read_users) < median;
    return { draftId:row.draft_id, version:row.digest, articleId:row.article_id, hours:row.hours, state:row.state, dueAt:row.due_at,
      windowKind:row.window_kind, windowLabel:row.window_label ?? `发表后 ${row.hours} 小时`, periodDays:row.period_days,
      statDate:row.stat_date, windowEnd:row.due_at, reads:row.read_users, evidence:row.source,
      baseline:median === null ? null : decimalHalf(median), peers:peers.map(p=>p.article_id),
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
      summary:`文章 ${row.article_id}，${a.windowLabel}，累计阅读人数 ${a.reads ?? '未知'}，同类基线 ${a.baseline ?? '不足'}。${a.conclusion}。${a.suggestion ?? ''}` });
    return key+'-'+row.state;
  }

  async due(configured?: WechatReader | WechatReaderFor, signal?: AbortSignal) {
    const row = this.db.prepare('SELECT ' + fields + from + ` WHERE l.owner_id=? AND w.due_at<=? AND w.state='pending' AND (w.requested_at IS NULL OR w.requested_at<=?)
      ORDER BY w.due_at LIMIT 1`).get(this.owner,this.now(),this.now()-hour) as Window | undefined;
    if (!row) return false;
    const scope = { ownerId:this.owner, projectId:row.project_id };
    const date = localDate(row.published_at);
    const reader = resolveWechatReader(configured, row.project_id, row.account_id);
    const aligned = (row.due_at + 8 * hour) % day === 0;
    const canRead=Boolean(aligned && reader && reader.accountId === row.account_id && wechatGrant(this.db,scope,row.account_id) && validWechatReadDate(date,this.now()));
    const operator=this.operator?.(row.project_id,row.draft_id,row.hours,canRead ? 'wechat-reader' : 'article-followup');
    if ((this.operator && !operator) || (operator && !operator.current())) return false;
    if (aligned && reader && reader.accountId === row.account_id && wechatGrant(this.db,scope,row.account_id) && validWechatReadDate(date,this.now())) {
      operator?.record();
      const result = await this.governance.readWechatArticles(this.owner,{ projectId:row.project_id,accountId:row.account_id,publishedOn:date },reader,signal);
      if (signal?.aborted) return false;
      if (operator && !operator.current()) return false;
      if ((result.status === 'recorded' || result.status === 'duplicate') && wechatGrant(this.db,scope,row.account_id)) {
        const statDate = row.stat_date ?? localDate(row.due_at - 1);
        const source = this.db.prepare(`SELECT source_digest,snapshot FROM wechat_article_reads WHERE owner_id=? AND project_id=?
          AND account_id=? AND published_on=? AND sequence=?`).get(this.owner,row.project_id,row.account_id,date,result.sequence);
        const snapshot = source ? JSON.parse(String(source.snapshot)) as WechatSnapshot : null;
        const value = snapshot?.articles.find(a=>a.articleId === row.article_id)?.days.find(d=>d.on === statDate)?.readUsers;
        if (snapshot?.freshness === 'current' && value != null && this.record({ projectId:row.project_id,draftId:row.draft_id,
          accountId:row.account_id,articleId:row.article_id,hours:row.hours,windowEnd:row.due_at,readUsers:value,evidence:String(source!.source_digest) })) return true;
      }
      // Keep the existing bounded, hourly retry for delayed source data. Missing is never a fabricated zero.
      if (result.status !== 'denied' && this.now() < row.due_at + day) {
        this.db.prepare("UPDATE article_windows SET requested_at=? WHERE owner_id=? AND draft_id=? AND hours=? AND state='pending'")
          .run(this.now(), this.owner, row.draft_id, row.hours);
        return true;
      }
    }
    return this.governance.departmentTransaction(() => {
      if (operator && !operator.current()) return false;
      if (this.db.prepare("UPDATE article_windows SET state='missing',requested_at=? WHERE owner_id=? AND draft_id=? AND hours=? AND state='pending'")
        .run(this.now(),this.owner,row.draft_id,row.hours).changes) {
        const reportId=this.report({ ...row, state:'missing' });
        operator?.record(reportId);
      }
      return true;
    });
  }
}
