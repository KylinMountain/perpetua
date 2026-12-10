import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const claudeReviewPaidUnavailable='独立审稿需要专用 Claude API 密钥及明确的付费授权；订阅登录和通用密钥不会被使用。本次没有调用模型。';
export const claudeReviewSelectionRequired='未明确选择 Claude Code 独立审稿；还须单独授权并配置付费 API。本次没有调用模型。';
export const claudeReviewCliUnavailable='本机 Claude Code 未确认支持隔离审稿（需要 2.1.286 或更新版本）。本次没有调用模型。';

/** Authorization is exact and purpose-specific. An ambient API key is neither
 * the review credential nor approval to incur charges. Never log this value. */
export function approvedClaudeReviewKey(env:NodeJS.ProcessEnv=process.env) {
  if (env.PERPETUA_REVIEW_CLAUDE_ALLOW_PAID!=='1') return undefined;
  const key=env.PERPETUA_REVIEW_CLAUDE_API_KEY;
  return key&&/^[A-Za-z0-9_-]{16,4096}$/.test(key)?key:undefined;
}

let daemonCaptured=false;
let daemonKey:string|undefined;
/** Strip the dedicated secret before the daemon spawns any other tools. */
export function captureDaemonClaudeReviewAuthorization() {
  if (daemonCaptured) return;
  daemonKey=approvedClaudeReviewKey();
  daemonCaptured=true;
  delete process.env.PERPETUA_REVIEW_CLAUDE_API_KEY;
}
export function claudeReviewKey() {
  return daemonCaptured?daemonKey:approvedClaudeReviewKey();
}

/** Do not inherit another account/provider, gateway, proxy, plugin environment
 * or configuration directory. The credential is only passed to the model child. */
export function isolatedClaudeReviewEnvironment(cwd:string,key?:string):NodeJS.ProcessEnv {
  return {PATH:process.env.PATH??'/usr/bin:/bin',HOME:cwd,TMPDIR:cwd,USERPROFILE:cwd,
    ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,PATHEXT:process.env.PATHEXT}:{}),
    CLAUDE_CONFIG_DIR:join(cwd,'.claude'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    ...(key?{ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:'https://api.anthropic.com'}:{})};
}

/** Version-only local preflight. In particular it never receives either prompt
 * material or any API key and cannot make an authenticated model call. */
export async function claudeReviewCliReady(bin:string,signal?:AbortSignal) {
  if(signal?.aborted) return false;
  const cwd=await mkdtemp(join(tmpdir(),'perpetua-review-check-'));
  try {
    return await new Promise<boolean>(resolve=>{
      execFile(bin,['--version'],{cwd,env:isolatedClaudeReviewEnvironment(cwd),encoding:'utf8',signal,timeout:3_000,maxBuffer:8_192},
        (error,stdout)=>{
          if(error) {resolve(false);return;}
          const match=/^\s*(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(stdout);
          if(!match) {resolve(false);return;}
          const [major,minor,patch]=match.slice(1).map(Number);
          // Restricted mode appeared in 2.1.248; bare mode's stronger no-background/MCP behavior in 2.1.286.
          resolve(major>2||(major===2&&(minor>1||(minor===1&&patch>=286))));
        });
    });
  } finally { await rm(cwd,{recursive:true,force:true}).catch(()=>undefined); }
}
