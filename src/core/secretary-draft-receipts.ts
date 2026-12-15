import type { DatabaseSync } from 'node:sqlite';
import { draftUploadStatus } from '../business/editorial/index.js';
import { TicketIndex, ticketKeyPattern } from './tickets.js';

const usage = '用法：/草稿回执 WW-99001 WW-99002。每次最多核对 20 张稿单，只查当前版，不会上传。';
const separators = /[\s,，、和及]+/u;
const receiptCommand = /^\/草稿回执(?:\s|$)/u;
const locationQuestion = /^(?:可以|能)?在(?:公众号(?:后台)?的?)?(?:草稿箱|草稿列表)(?:里|中)?(?:找到|看到|查到)?了?(?:吗|么|没|没有|[?？])[?？。！!]*$/u;
const uploadQuestion = /^(?:上传|推送|推入|推到|存入)(?:到|进|入)?(?:公众号)?(?:草稿箱)?(?:成功|完成|好)?了?(?:吗|么|没|没有|[?？])[?？。！!]*$/u;
const statusQuestion = /^(?:公众号)?(?:草稿箱)?上传(?:状态|回执)[？?。]*$/u;

// Match a complete question, never a command, a conditional action or a mixed request.
export function draftReceiptQuery(db: DatabaseSync, owner: string, words: string): string | undefined {
  if (receiptCommand.test(words)) {
    const keys = words.slice('/草稿回执'.length).trim().toUpperCase().split(separators);
    if (keys.length > 20 || !keys.every(key=>ticketKeyPattern.test(key))) return usage;
    return draftReceiptLines(db,owner,keys);
  }
  const list = /^[A-Z]{2,5}-\d{5,}(?:[\s,，、和及]+[A-Z]{2,5}-\d{5,})*/i.exec(words)?.[0];
  if (!list) return;
  const suffix = words.slice(list.length).replace(/\s/g,'');
  const prefix = /^(?:第([1-9]\d{0,8})版|当前版|最新版)?(?:现在|目前)?(?:都|均)?(?:已经|已)?/u.exec(suffix)!;
  const question = suffix.slice(prefix[0].length);
  if (!locationQuestion.test(question) && !uploadQuestion.test(question) && !statusQuestion.test(question)) return;
  const keys = list.toUpperCase().split(separators);
  if (keys.length > 20) return usage;
  const tickets = new TicketIndex(db,owner);
  if (!keys.every(key=>tickets.get(key)?.recordKind==='draft')) return;
  return draftReceiptLines(db,owner,keys,prefix[1] ? Number(prefix[1]) : undefined);
}

// A model can imply success with “already listed” or “receipt received” without saying “uploaded”.
// This is a backstop for prose, not the source of truth for explicit status requests.
export function claimsDraftPresence(clause: string): boolean {
  const text = clause.replace(/\s/gu,'');
  if (/请|尝试|没|不|未|无法|能否|是否|[吗么]$/u.test(text)) return false;
  return /(?:可以|能|已|已经|现在)在公众号(?:后台)?的?草稿列表(?:里|中)?(?:找到|看到|查到|了|$)/u.test(text)
    || /公众号(?:后台)?的?草稿列表(?:里|中)?(?:(?:能|可以)(?:找到|看到|查到)|已有)/u.test(text)
    || /(?:收到|拿到|获得|有|看到了?)(?:了)?(?:公众号)?草稿箱上传(?:成功)?回执/u.test(text);
}

const labels = {
  confirmed: '当前版本有公众号草稿箱上传回执，不代表公开发表',
  reconciled: '你已核对这版写入过公众号草稿箱，不代表公开发表',
  uploading: '正在上传，等待回执',
  unknown: '上传结果待核对，远端可能已保存，请勿重复推送',
  rejected: '更新失败（40007），请核对原草稿和封面素材',
  unverified: '当前版本没有可核验的上传成功回执',
};

export function draftReceiptLines(db: DatabaseSync, owner: string, keys: string[], requestedVersion?: number): string {
  const tickets = new TicketIndex(db,owner);
  const lines = [...new Set(keys)].slice(0,20).map(key=>{
    const ticket = tickets.get(key);
    const status = ticket?.recordKind === 'draft' ? draftUploadStatus(db,owner,ticket.recordId) : undefined;
    if (!status) return key+' · 未找到对应稿单或当前版本';
    const version = status.revision+1;
    if (requestedVersion !== undefined && requestedVersion !== version)
      return key+' · 当前是第 '+version+' 版，不能用当前回执确认第 '+requestedVersion+' 版。';
    const previous = status.previousRevision;
    return key+' · 第 '+version+' 版：'+labels[status.state]+
      (previous === undefined ? '' : '；留存的回执是第 '+(previous+1)+' 版');
  });
  return lines.length ? lines.join('\n') : '暂时无法逐篇确认公众号草稿箱的上传结果。请提供稿单号，我会逐篇核对。';
}
