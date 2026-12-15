import { defaultSkillDirectory } from './skills.js';
import { withoutProviderStamp } from './provider-stamp.js';
import { claudeReviewKey, claudeReviewPaidUnavailable, isolatedClaudeReviewEnvironment } from './claude-review-auth.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dshHeadlessArgs, dshPatch, dshReadOnlyReplyPatch, type Agent, type AgentKind } from './agents.js';
import { connectDshDesktop, DshAdapterUnavailable, dshAdapterUnavailable, unsupportedDshWorktreeGrouping, type DshDesktop, type DshWorktree, type DshTurnCheckpoint, type PromptImage } from './dsh-desktop.js';
import { groupCodexThread } from './codex-project.js';
import type { RecordUsage } from './resource-budget.js';
import type { SessionCapabilities } from './workspace-registry.js';

export type AgentSessionMode = 'engineering' | 'writer' | 'topics' | 'review' | 'review-dsh' | 'research' | 'secretary' | 'secretary-readonly';
export type NativeSessionReceipt = { backend:AgentKind; cwd:string; nativeSessionId:string|null;
  nativeWorkspaceId?:string|null; capabilities:SessionCapabilities; openTarget?:string|null };
export type AgentSessionTurn = { cwd?:string; sessionId?:string|null; allowDesktop?:boolean;
  /** Titles shown in the DSH app: the workspace the session is grouped under, and a new session's own title. */
  workspaceTitle?:string; disambiguateWorkspaceTitle?:boolean; title?:string;
  /** Project directory used to group a native session independently of its execution cwd. */
  projectDirectory?:string;
  /** Bind a non-persistent read-only answer to the selected Desktop model/provider snapshot. */
  dshReplyProfileDigest?:string;
  /** An automatic continuation must not use headless's built-in paid default. */
  requireSelectedDshModel?:true;
  nativeDshWorktree?: { base:string; expectedPath?:string; desktop?:DshDesktop; record(worktree:DshWorktree):Promise<void> };
  onNative?(receipt:NativeSessionReceipt):void; onStarted?(pid?:number):void;
  onDshTurn?(checkpoint:DshTurnCheckpoint):void; onDshAccepted?(checkpoint:DshTurnCheckpoint):void };
export type AgentSessionReply = { text:string; sessionId:string|null; receipt:NativeSessionReceipt };
export type AgentSessionRequest = { agent:Agent; mode:AgentSessionMode; cwd:string; prompt:string;
  /** Pictures sent with the prompt where the backend takes them (the DSH desktop); others get the paths in the prompt. */
  images?:readonly PromptImage[];
  signal?:AbortSignal; record?:RecordUsage; turn?:AgentSessionTurn; timeoutMs?:number;
  /** Test seam for the output bound; runtime uses `defaultOutputBytes`. */
  maxOutputBytes?:number;
  /** Test seam. Runtime callers use the existing authenticated desktop adapter. */
  connectDesktop?:()=>Promise<DshDesktop|undefined> };

/** Marks an error raised after the local CLI process closed. Such a failure has a known end; a desktop
 * prompt or an error before close does not, and stays an unknown outcome for its caller. */
export class DshPresetRefusal extends Error {
  readonly processExited=true;
  constructor() { super('DSH 拒绝续接原会话的预设。'); }
}

export const processExited = (error:unknown):boolean => typeof error==='object' && error!==null && (error as {processExited?:unknown}).processExited===true;
function markProcessExited(error:unknown) {
  if (typeof error==='object' && error!==null) {
    try { Object.defineProperty(error,'processExited',{value:true,enumerable:false}); } catch { /* frozen errors keep their outcome unknown */ }
  }
  return error;
}

const validId = (value:unknown):value is string => typeof value==='string' && /^[\w][\w.:-]{0,255}$/.test(value);

// A long coding turn streams every tool event as JSON. 16 MiB was a bootstrap constant that a busy session can
// pass, and execFile then failed the whole turn with a bare "stdout maxBuffer length exceeded" (PP-00011).
const defaultOutputBytes = 64 * 1024 * 1024;
const closeAfterAbortGraceMs = 2_000;

export class DshReviewTimedOut extends Error {
  constructor() { super('DSH review timed out without a final result'); }
}
// The DSH headless read-only phase must not inherit execution, network tools,
// jobs, skills, MCP or subagents from the normal secretary profile.
const secretaryReadOnlyDshPatch = [
  'tool-bash','tool-pwsh','tool-jobs','tool-fs','tool-fs-search','tool-skill','tool-subagent-control',
  'tool-subagent-list-agents','tool-subagent','tool-subagent-fork','tool-workflow','tool-todo','tool-goal',
  'tool-web','mcp-resources','session-title-llm','tool-working-directory','plan-mode',
].map(id=>`- id: ${id}\n  disabled: true\n`).join('');
const humanBytes = (bytes:number) => bytes >= 1024*1024 ? Math.round(bytes/1024/1024)+'MB' : Math.round(bytes/1024)+'KB';

/** execFile keeps no partial result when stdout passes its buffer; name the bound and the next step instead. */
export function agentOutputLimitError(error:unknown, limit:number, cwd:string):Error|undefined {
  if ((error as {code?:unknown}|null)?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return;
  return new Error(`agent 输出超过 ${humanBytes(limit)} 上限，本轮结果没有完整取回。先看会话记录（${cwd}）做到哪一步，再决定重跑，还是让下一轮分段说明。`);
}

export function nativeSessionCapabilities(nativeSessionId:string|null, desktopGrouped=false):SessionCapabilities {
  return { persistent:true,historyReadable:false,resumable:nativeSessionId!==null,openable:false,desktopGrouped,
    reason:nativeSessionId ? 'native_history_managed_by_backend' : 'native_session_id_not_reported' };
}

export const independentReviewUnsupported = '选定的审稿工具不能保证只收到冻结的正文和来源。本次没有调用模型、没有改稿或上传。请明确选择 DSH 并配置当前桌面模型，或选择独立授权的 Claude Code API。';

/** Modes preserve the existing tool restrictions; persistence does not grant more tools. */
export function agentSessionArguments(kind:'claude'|'codex',mode:AgentSessionMode,sessionId:string|null):string[] {
  if (mode==='secretary-readonly'||mode==='review-dsh') throw new Error('Secretary read-only continuation only supports the selected DSH runtime');
  if (sessionId && !validId(sessionId)) throw new Error('Invalid native session ID');
  if (mode==='review') {
    if (sessionId) throw new Error('Independent review cannot resume an author or previous review session');
    if (kind!=='claude') throw new Error(independentReviewUnsupported);
    // The reviewer works like any other employee: it loads its skills, reads, looks things up and takes as many turns as it needs.
    return ['-p','--output-format','json','--permission-mode','dontAsk','--no-session-persistence',
      '--allowedTools','Skill,Read,Glob,Grep,WebSearch,WebFetch,Bash','--max-turns','200'];
  }
  const resume=sessionId ? ['--resume',sessionId] : [];
  if (kind==='claude') {
    const prefix=['-p','--output-format','json'];
    if (mode==='engineering') return [...prefix,'--permission-mode','dontAsk','--allowedTools',
      'Read,Write,Edit,Glob,Grep,Bash,WebSearch,WebFetch','--max-turns','200',...resume];
    if (mode==='writer') return [...prefix,'--permission-mode','dontAsk','--allowedTools',
      'Skill,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Bash,mcp__chrome-devtools','--max-turns','200',...resume];
    const constrained=[...prefix,'--strict-mcp-config','--mcp-config','{"mcpServers":{}}'];
    if (mode==='secretary') return [...constrained,'--permission-mode','dontAsk','--setting-sources','','--disable-slash-commands',
      '--tools','Read,Glob,Grep,Edit,Write,Bash','--allowedTools','Read,Glob,Grep,Edit(./memory.md),Write(./memory.md),Bash(./perpetua:*)',
      '--max-turns','40',...resume];
    return [...constrained,'--no-chrome','--tools','WebSearch,WebFetch','--allowedTools','WebSearch,WebFetch',
      '--permission-mode','dontAsk','--max-turns','20',...resume];
  }
  const prefix=['--ask-for-approval','never','exec'];
  const isolation=mode==='secretary'
    ? ['--ignore-user-config','--disable','plugins','--disable','remote_plugin','--disable','hooks'] : [];
  const write=mode==='writer' || mode==='engineering' || mode==='secretary';
  const config=['--skip-git-repo-check','-c',`sandbox_mode="${write?'workspace-write':'read-only'}"`,
    ...(mode==='writer' ? ['-c','sandbox_workspace_write.network_access=true'] : []),
    ...(mode==='secretary' ? ['-c','sandbox_workspace_write.network_access=false'] : []),
    ...(mode==='secretary' ? ['-c','web_search="disabled"'] : [])];
  return [...prefix,...isolation,...config,...(sessionId ? ['resume',sessionId] : []),'--json','-'];
}

function frames(stdout:string):Record<string,unknown>[] {
  return stdout.split('\n').flatMap(line=>{ try { const value=JSON.parse(line);return value && typeof value==='object' ? [value] : []; } catch { return []; } });
}

export function parseAgentSession(kind:AgentKind,stdout:string) {
  let nativeSessionId:string|null=null,nativeWorkspaceId:string|null=null,text:string|undefined;
  const events=kind==='claude' ? (()=>{ try { return [JSON.parse(stdout) as Record<string,unknown>]; } catch { return []; } })() : frames(stdout);
  for (const event of events) {
    const candidate=kind==='claude' ? event.session_id : kind==='codex' && event.type==='thread.started'
      ? event.thread_id : kind==='dsh' ? event.sessionId : undefined;
    if (validId(candidate)) nativeSessionId=candidate;
    if (kind==='dsh' && validId(event.workspaceId)) nativeWorkspaceId=event.workspaceId;
    if (kind==='claude' && event.is_error===false && typeof event.result==='string') text=event.result;
    if (kind==='codex' && event.type==='item.completed') {
      const item=event.item as {type?:string;text?:unknown}|undefined;
      if (item?.type==='agent_message' && typeof item.text==='string') text=item.text;
    }
    if (kind==='codex' && event.type==='turn.failed') text=undefined;
    if (kind==='dsh' && event.type==='final') text=(event.reason as {kind?:string}|undefined)?.kind==='completed'
      && typeof event.text==='string' ? event.text : undefined;
  }
  return {text,nativeSessionId,nativeWorkspaceId};
}

/** The caller owns admission, durable launch intent and settlement. This runner only invokes the selected tool. */
export async function runAgentSession(request:AgentSessionRequest):Promise<AgentSessionReply|undefined> {
  const {agent,mode,prompt,signal,record,turn}=request;
  signal?.throwIfAborted();
  const requested=turn?.sessionId ?? null;
  if (requested && !validId(requested)) throw new Error('Invalid native session ID');
  let reviewApiKey:string|undefined;
  if (mode==='review') {
    if (requested || request.images?.length || turn?.nativeDshWorktree)
      throw new Error('Independent review requires a fresh text-only session');
    if (agent.kind!=='claude') throw markProcessExited(new Error(independentReviewUnsupported));
    reviewApiKey=claudeReviewKey();
    if (!reviewApiKey) throw markProcessExited(new Error(claudeReviewPaidUnavailable));
  }
  const cwd=await realpath(turn?.cwd ?? request.cwd);
  if (mode==='review-dsh' && (agent.kind!=='dsh'||requested||request.images?.length||turn?.nativeDshWorktree))
    throw new Error('Independent DSH review requires a fresh session');
  if (mode==='secretary-readonly' && (agent.kind!=='dsh' || requested || turn?.nativeDshWorktree))
    throw new Error('Secretary read-only continuation requires a fresh DSH session');
  const timeout=request.timeoutMs ?? (mode==='engineering' || mode==='writer' ? 60*60_000 : 10*60_000);
  let receipt:NativeSessionReceipt={backend:agent.kind,cwd,nativeSessionId:null,capabilities:nativeSessionCapabilities(null)};
  let reportedReceipt:string|undefined;
  const report=(nativeSessionId:string|null,nativeWorkspaceId:string|null=null,desktopGrouped=false) => {
    receipt={backend:agent.kind,cwd,nativeSessionId,nativeWorkspaceId,
      capabilities:mode==='review' ? { persistent:false,resumable:false,historyReadable:false,openable:false,desktopGrouped:false,
        reason:'isolated_review_audit_in_perpetua' } : nativeSessionCapabilities(nativeSessionId,desktopGrouped)};
    const key=JSON.stringify(receipt);
    if (reportedReceipt===key) return;
    turn?.onNative?.(receipt);
    reportedReceipt=key;
  };

  // A DSH review runs as a fresh Desktop session when the app is up: the Owner lets reviewers use their tools,
  // and the Desktop agent keeps hold of a long review where the headless one repeatedly lost the task.
  // The article folder is still inventoried around the review. Headless stays the fallback.
  if (agent.kind==='dsh' && mode!=='secretary-readonly' && turn?.allowDesktop!==false) {
    const managed=turn?.nativeDshWorktree;
    const desktop=managed?.desktop ?? await (request.connectDesktop ?? (()=>connectDshDesktop({totalMs:timeout})))().catch(()=>undefined);
    if (managed?.expectedPath && !requested) {
      throw markProcessExited(new Error('工单已有 DSH 工作树，需续接原会话；未创建新会话'));
    }
    if (managed && (!desktop?.requestWorktree || !desktop.worktree)) {
      throw markProcessExited(new Error('DSH 桌面原生工作树不可用，工单未发送'));
    }
    if (desktop) {
      let workspaceId: string | undefined;
      let sid = requested;
      if (!sid && turn?.projectDirectory) {
        const project = await realpath(turn.projectDirectory);
        if (project !== cwd) {
          workspaceId = await desktop.workspaceFor(project);
          signal?.throwIfAborted();
          try {
            sid = await desktop.create({workspaceId,cwd});
          } catch (error) {
            if (!unsupportedDshWorktreeGrouping(error)) throw error;
            // Older desktops cannot group a child cwd. Avoid creating one workspace per article.
            if (mode==='writer') {
              workspaceId=undefined;
              sid=await desktop.create({cwd});
            }
          }
        }
      }
      if (!sid) {
        workspaceId = await desktop.workspaceFor(cwd).catch(()=>undefined);
        // Titles are only labels in the app: a refused rename never stops the turn.
        if (workspaceId && turn?.workspaceTitle && desktop.rename) {
          try { await desktop.rename({ workspaceId }, turn.workspaceTitle); }
          catch (error) {
            // After a project moves, the old DSH workspace can still own the canonical name.
            // Keep its history in place and only give the current directory a stable distinct title.
            if (turn.disambiguateWorkspaceTitle && error instanceof Error
              && /title_taken|duplicate|already (?:exists|in use|taken)|(?:标题|名称).*(?:重复|已存在|已被使用)/i.test(error.message)) {
              const directoryKey = createHash('sha256').update(cwd).digest('hex').slice(0, 8);
              await desktop.rename({ workspaceId }, turn.workspaceTitle + '（目录 ' + directoryKey + '）').catch(() => undefined);
            }
          }
        }
        signal?.throwIfAborted();
        sid = await desktop.create(workspaceId ? {workspaceId} : {cwd});
      }
      if (!validId(sid)) throw new Error('DSH returned an invalid session ID');
      if (!requested && turn?.title) await desktop.rename?.({sessionId:sid},turn.title).catch(()=>undefined);
      // Commit the real session reference before submitting a prompt. Failures from here never fall back
      // to a second headless invocation: the first prompt may already have been accepted by the backend.
      report(sid,workspaceId ?? null,!!workspaceId);
      if (managed) {
        try {
          if (!requested) await desktop.requestWorktree!(sid,managed.base,signal);
          else {
            const current=await desktop.worktree!(sid,signal);
            if (!current) throw new Error('DSH 原工作树未就绪，请先在 DSH 恢复工作树；工单未发送');
            // A first attempt that failed before record() left the ticket without a checkout. The retained
            // session's own worktree is the one the Owner restored: validate and bind it rather than compare
            // its path with a value that was never recorded.
            if (!managed.expectedPath) await managed.record(current);
            else if (current.path!==managed.expectedPath) {
              throw new Error('DSH 原工作树未就绪，请先在 DSH 恢复工作树；工单未发送');
            }
          }
        } catch (error) { throw markProcessExited(error); }
      }
      let observed=false;
      const activity=()=>{
        if (observed) return;
        observed=true;
        turn?.onStarted?.();
      };
      const result=await desktop.prompt(sid,prompt,signal,request.images,turn?.onDshTurn,
        {accepted:turn?.onDshAccepted, activity});
      record?.('');
      // The desktop reports no result on a polling deadline or an input request; the session may still be
      // working, so the caller must keep the outcome unknown rather than treat the turn as failed.
      if (!result) throw new Error('DSH Desktop turn did not finish; its outcome needs checking');
      if (result.sessionId!==sid) throw new Error('DSH returned a different session');
      // A final assistant reply is enough if the backend didn't expose earlier activity.
      // An empty terminal record can also represent cancellation before any model work.
      if (!('noReply' in result)) activity();
      if (managed) {
        const tree=await desktop.worktree!(sid,signal);
        if (!tree) throw new Error('没有核实到 DSH 的原生工作树，工程交付需要核对');
        await managed.record(tree);
      }
      // The session went idle without a usable reply: the turn is over, so it is a missing reply, not an unknown outcome.
      if ('noReply' in result) return;
      return {text:withoutProviderStamp(result.text),sessionId:sid,receipt};
    }
  }

  let scratch:string|undefined;
  let execCwd=cwd;
  let codexGrouping: Promise<void> | undefined;
  try {
    let args:string[];
    if (agent.kind==='dsh') {
      scratch=await mkdtemp(join(tmpdir(),'perpetua-session-'));
      const patch=join(scratch,'dsh-credentials.patch.yml');
      const profile=mode==='secretary-readonly'||mode==='review-dsh'||turn?.requireSelectedDshModel
        ? dshReadOnlyReplyPatch() : dshPatch();
      if (profile === undefined || ((mode==='secretary-readonly'||mode==='review-dsh') && turn?.dshReplyProfileDigest &&
        turn.dshReplyProfileDigest!==createHash('sha256').update(profile).digest('hex'))) throw markProcessExited(new Error('DSH 当前桌面模型或账户无法原样用于本轮；没有调用别的模型'));
      await writeFile(patch,profile+(mode==='secretary-readonly' ? secretaryReadOnlyDshPatch : ''),{mode:0o600});
      args=dshHeadlessArgs(patch,requested ?? undefined,mode==='review' || mode==='review-dsh' || mode==='secretary-readonly' ? 'read-only' : 'workspace-write');
      if (mode==='review-dsh') {
        // Start the reviewer in an empty folder: the project folder is the Owner's archive, whose instructions
        // and other articles pulled a real reviewer away from the package. Never the folder holding the patch.
        execCwd=await mkdtemp(join(scratch,'review-'));
      }
    } else {
      args=agentSessionArguments(agent.kind,mode,requested);
      if (mode==='review') {
        // A clean directory keeps the author's project context out. The Owner's skills
        // (~/.agents/skills) are linked into the isolated Claude config so the reviewer can load them.
        scratch=await mkdtemp(join(tmpdir(),'perpetua-review-'));
        execCwd=scratch;
        const skills=process.env.PERPETUA_AGENT_SKILLS || defaultSkillDirectory();
        if (await stat(skills).then(info=>info.isDirectory(),()=>false)) {
          await mkdir(join(scratch,'.claude'),{recursive:true});
          await symlink(skills,join(scratch,'.claude','skills'),'dir');
        }
      }
    }
    signal?.throwIfAborted();
    const stdout=await new Promise<string>((resolve,reject)=>{
      let pending='',callbackError:unknown,reported:string|null=null;
      let closed=false, settle: (()=>void)|undefined, closeTimer: ReturnType<typeof setTimeout>|undefined;
      const notify=(data:string) => {
        const parsed=parseAgentSession(agent.kind,data);
        if (mode!=='review' && parsed.nativeSessionId && parsed.nativeSessionId!==reported) {
          report(parsed.nativeSessionId,parsed.nativeWorkspaceId,false);
          reported=parsed.nativeSessionId;
          const projectDirectory = turn?.projectDirectory;
          if (agent.kind==='codex' && !requested && projectDirectory && !codexGrouping) {
            codexGrouping=groupCodexThread(agent.bin,projectDirectory,reported).catch(()=>undefined);
          }
        }
      };
      const outputLimit=request.maxOutputBytes ?? defaultOutputBytes;
      const env=reviewApiKey?isolatedClaudeReviewEnvironment(execCwd,reviewApiKey):undefined;
      // execFile's timeout only sends SIGTERM; its callback can still wait indefinitely
      // for an unresponsive CLI. An abort delivers a callback even without a close event.
      const deadline=mode==='review-dsh' ? AbortSignal.timeout(timeout) : undefined;
      const childSignal=deadline && signal ? AbortSignal.any([signal,deadline]) : deadline ?? signal;
      let settled=false;
      const child=execFile(agent.bin,args,{cwd:execCwd,...(env?{env}:{}),encoding:'utf8',signal:childSignal,
        ...(deadline?{}:{timeout}),maxBuffer:outputLimit},(error,rawOutput,stderr)=>{
        const output=reviewApiKey?rawOutput.replaceAll(reviewApiKey,'[redacted-review-key]'):rawOutput;
        try { record?.(output);notify(output); } catch (e) { callbackError ??=e; }
        // Node can call back on AbortSignal/execFile errors before the child's close event. A request
        // to kill the process isn't exit evidence. Allow a bounded grace period to confirm its actual close.
        settle=()=>{
          if (settled) return;
          settled=true;
          if (closeTimer) clearTimeout(closeTimer);
          const timedOut=deadline?.aborted && error?.name==='AbortError' && error.cause===deadline.reason;
          const failure=callbackError ?? (timedOut ? new DshReviewTimedOut() : error && (agentOutputLimitError(error,outputLimit,cwd) ?? error));
          // Supervised reviewer errors can include stderr. Do not retain the key in a failure receipt.
          const safeFailure=reviewApiKey&&failure instanceof Error&&failure.message.includes(reviewApiKey)
            ? new Error(failure.message.replaceAll(reviewApiKey,'[redacted-review-key]')) : failure;
          if (closed && agent.kind==='dsh' && mode==='secretary' && !callbackError && !childSignal?.aborted) {
            const refusal=/^dsh: session "([^"]+)" runs under agent preset "[\w.-]+", which the one-shot runner does not compose$/.exec(stderr.trim());
            if (error && requested && !output.trim() && refusal?.[1]===requested)
              return reject(new DshPresetRefusal());
            const last=frames(output).at(-1);
            if (last?.type==='final' && dshAdapterUnavailable(last.reason)) return reject(new DshAdapterUnavailable());
          }
          if (safeFailure) reject(closed ? markProcessExited(safeFailure) : safeFailure);
          else if (closed) resolve(output);
          else reject(new Error('Agent close not confirmed.'));
        };
        if (closed) settle();
        else closeTimer=setTimeout(settle,closeAfterAbortGraceMs);
      });
      child.once('close',()=>{closed=true;settle?.();});
      child.once('spawn',()=>{try{turn?.onStarted?.(child.pid);}catch(error){callbackError=error;child.kill();}});
      child.stdout?.on('data',(chunk:string)=>{
        if (settled || callbackError || agent.kind==='claude') return;
        pending+=chunk;
        let newline:number;
        while ((newline=pending.indexOf('\n'))>=0) {
          const line=pending.slice(0,newline);pending=pending.slice(newline+1);
          try { notify(line); } catch (error) { callbackError=error;child.kill();return; }
        }
      });
      child.stdin?.on('error',()=>{});
      child.stdin?.end(prompt);
    });
    if (mode==='secretary-readonly' && frames(stdout).some(frame=>
      ['tool_call','tool_result','tool_use','tool-call','tool-result'].includes(String(frame.type))))
      throw markProcessExited(new Error('DSH 只读回复出现了意外工具事件，没有采用这条答复'));
    if (mode==='review') {
      let frame:{ type?:unknown;subtype?:unknown };
      try { frame=JSON.parse(stdout); }
      catch(error) { throw markProcessExited(error); }
      if (frame?.type!=='result' || frame.subtype!=='success')
        throw markProcessExited(new Error('审稿没有正常结束，未采纳报告。'));
    }
    const parsed=parseAgentSession(agent.kind,stdout);
    const sid=mode==='review' ? null : parsed.nativeSessionId ?? requested;
    report(sid,parsed.nativeWorkspaceId,false);
    if (parsed.text===undefined) return;
    return {text:agent.kind==='dsh' ? withoutProviderStamp(parsed.text) : parsed.text,sessionId:sid,receipt};
  } finally {
    // This directory contains only the runner's credential patch, never task artifacts or history.
    if (scratch) await rm(scratch,{recursive:true,force:true});
    await codexGrouping;
  }
}
