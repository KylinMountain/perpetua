// Natural text is a front end to the same durable work commands. The parser is
// deliberately conservative: it extracts an explicit request, not permission.
export type OwnerWorkIntent =
  | { kind: 'engineering'; project: string; goal: string }
  | { kind: 'continue'; project: string; note?: string }
  | { kind: 'status'; ticket: string };

const prefix = /^(?:(?:麻烦你|辛苦你|请你|帮我|麻烦|请|你)\s*){0,2}/;
const projectToken = (input: string) => input.trim()
  .replace(/^项目\s*/u, '').replace(/\s*项目$/u, '').trim()
  .replace(/^[「『“"《](.*)[」』”"》]$/u, '$1').trim();

export function ownerWorkIntent(text: string): OwnerWorkIntent | undefined {
  const words = text.trim().replace(prefix, '');
  // Don't turn questions, hypotheticals, citations or forwarded transcripts into a dispatch.
  if (!words || /^(?:假设|如果|假如|不要|先别|别|转发|引用|他说|比如|例如|我说过|「|『|“|>|［)/u.test(words)
    || /[？?]|(?:了吗|吗|行不行|可以么|好不好)[。！!]?$/u.test(words)) return;
  const status = /^(?:查(?:一下)?|看看|看一下|核对(?:一下)?)\s*(?:工单\s*)?([a-z]{2,5}-\d{5,})(?:\s*(?:的)?(?:状态|进度))?[。！!]?$/iu.exec(words);
  if (status) return { kind: 'status', ticket: status[1]!.toUpperCase() };
  const ordered = /^(?:继续推进|接着推进|继续做)\s*([^：:,，。！!\n]{1,140})(?:[：:,，]\s*([\s\S]{1,3900}))?[。！!]?$/u.exec(words)
    ?? /^(?:把|让)\s*([^：:,，。！!\n]{1,140}?)\s*(?:继续推进|接着推进|继续做)(?:[：:,，]\s*([\s\S]{1,3900}))?[。！!]?$/u.exec(words);
  if (ordered) {
    const project = projectToken(ordered[1]!);
    if (project) return { kind: 'continue', project, ...(ordered[2]?.trim() ? { note: ordered[2].trim() } : {}) };
  }
  const engineering = /^(?:在|给)\s*(\S.{0,139}?)\s*(?:项目里|项目中|里|中|项目[：:,，])\s*((?:修复|修一下|修理|实现|加上|新增|改一下|补上|写个|写一下|重构|优化|验证|排查)[\s\S]{1,3850})$/u.exec(words)
    ?? /^(?:给|把)\s*([^：:,，。！!\n]{1,140}?)\s*(?:项目)?\s*(?:派个活|派个任务|派一张工单|开一张工单)[：:,，]\s*([\s\S]{1,3850})$/u.exec(words);
  if (!engineering) return;
  const project = projectToken(engineering[1]!);
  const goal = engineering[2]!.trim();
  if (project && goal) return { kind: 'engineering', project, goal };
}

export function ownerProjectKey(value: string) {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}
