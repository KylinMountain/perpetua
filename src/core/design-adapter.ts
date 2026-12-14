import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from './agents.js';
import { runAgentSession } from './agent-session-runner.js';
import { codexTextArgs, codexTextReceipt, receiptSchema, runModelText } from './codex-text.js';
import { claudeTextArgs, claudeTextReceipt } from './claude-text.js';
import { codexEnvironment } from './codex-quota.js';
import type { RecordUsage } from './resource-budget.js';

export type DesignInvocation = {
  ownerId:string; projectId:string; operationId:string; actor:string; stage:string;
  agent:Agent; prompt:string; record:RecordUsage; signal:AbortSignal;
};
export type DesignReply = {session:string; text:string};
export type DesignAdapter = (input:DesignInvocation)=>Promise<DesignReply>;

// Only the dedicated text credentials may be used for Claude. Never borrow editorial credentials.
export function designAdapter(claude?:{bin:string;apiKey:string}):DesignAdapter {
  return async ({ownerId,projectId,operationId,agent,prompt,record,signal})=>{
    const cwd=await mkdtemp(join(tmpdir(),'perpetua-design-'));
    try {
      if (agent.kind==='dsh') {
        const result=await runAgentSession({mode:'secretary-readonly',agent,cwd,prompt,record,signal,turn:{allowDesktop:false}});
        if (!result?.sessionId) throw new Error('Missing independent DSH receipt');
        return {session:result.sessionId,text:result.text};
      }
      const adapter=agent.kind==='codex' ? {
        kind:'codexText' as const,args:[...codexTextArgs.slice(0,-1),'--disable','memories','--disable','multi_agent','-'],
        env:codexEnvironment,parse:codexTextReceipt,
      } : {
        kind:'claudeText' as const,args:claudeTextArgs,parse:claudeTextReceipt,
        env:(dir:string)=>({HOME:dir,PATH:'/usr/bin:/bin',TMPDIR:dir,CLAUDE_CONFIG_DIR:join(dir,'.claude'),
          ANTHROPIC_API_KEY:claude?.apiKey,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}),
      };
      if (agent.kind==='claude' && (!claude || claude.bin!==agent.bin)) throw new Error('Claude text unavailable');
      const result=await runModelText(cwd,agent.bin,{ownerId,projectId,operationId,dispatchId:operationId,
        epoch:1,leaseOwner:operationId,placement:{nodeId:'local',capabilityVersion:adapter.kind},instruction:prompt},
        adapter,signal,undefined,120_000);
      if (result.state!=='succeeded') throw Object.assign(new Error('No valid model receipt'),{
        processExited:result.state==='unknown' && result.localStopped===true});
      const receipt=receiptSchema.parse(JSON.parse(await readFile(join(cwd,result.artifactRef),'utf8'))[adapter.kind]);
      if (receipt.operationId!==operationId) throw new Error('Unexpected receipt operation');
      record(JSON.stringify({type:'turn.completed',usage:receipt.usage}));
      return {session:receipt.sessionId,text:receipt.value};
    } finally { await rm(cwd,{recursive:true,force:true}); }
  };
}
