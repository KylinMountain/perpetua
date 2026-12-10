import assert from 'node:assert/strict';
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approvedClaudeReviewKey,claudeReviewCliReady } from '../dist/core/claude-review-auth.js';
import { runAgentSession } from '../dist/core/agent-session-runner.js';

test('review authorization ignores ambient and unauthorized credentials',()=>{
  const approved='fake-explicit-reviewer-key';
  assert.equal(approvedClaudeReviewKey({ANTHROPIC_API_KEY:approved,PERPETUA_REVIEW_CLAUDE_ALLOW_PAID:'1'}),undefined);
  assert.equal(approvedClaudeReviewKey({PERPETUA_REVIEW_CLAUDE_API_KEY:approved}),undefined);
  assert.equal(approvedClaudeReviewKey({PERPETUA_REVIEW_CLAUDE_API_KEY:approved,PERPETUA_REVIEW_CLAUDE_ALLOW_PAID:'true'}),undefined);
  assert.equal(approvedClaudeReviewKey({PERPETUA_REVIEW_CLAUDE_API_KEY:approved,PERPETUA_REVIEW_CLAUDE_ALLOW_PAID:'1'}),approved);
});

test('local CLI version checks get no key; approved review gets its own credential and no other provider environment',async t=>{
  const root=await mkdtemp(join(tmpdir(),'perpetua-review-auth-fixture-'));
  const cwd=join(root,'registered'),bin=join(root,'fake-claude'),trace=join(root,'model-spawned'),skills=join(root,'owner-skills');
  await mkdir(cwd);await mkdir(join(skills,'wechat-editorial-review'),{recursive:true});
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dedicated='fake-NOT-a-real-reviewer-key';
  const changes={ANTHROPIC_API_KEY:'ambient-not-authorized-key',CLAUDE_CODE_USE_VERTEX:'1',
    ANTHROPIC_BASE_URL:'https://not-used.invalid',CLAUDE_CODE_OAUTH_TOKEN:'ambient-token',
    CLAUDE_CONFIG_DIR:'/would-not-read',PERPETUA_REVIEW_CLAUDE_API_KEY:dedicated,PERPETUA_AGENT_SKILLS:skills};
  const original={...Object.fromEntries(Object.keys(changes).map(key=>[key,process.env[key]])),
    PERPETUA_REVIEW_CLAUDE_ALLOW_PAID:process.env.PERPETUA_REVIEW_CLAUDE_ALLOW_PAID};
  Object.assign(process.env,changes);
  delete process.env.PERPETUA_REVIEW_CLAUDE_ALLOW_PAID;
  t.after(()=>{for(const [key,value]of Object.entries(original)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  await writeFile(bin,'#!'+process.execPath+'\n'+`
    const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
    const e=process.env;
    assert.equal(e.CLAUDE_CODE_USE_VERTEX,undefined);
    assert.equal(e.CLAUDE_CODE_OAUTH_TOKEN,undefined);
    assert.equal(e.PERPETUA_REVIEW_CLAUDE_API_KEY,undefined);
    assert.equal(e.CLAUDE_CONFIG_DIR,path.join(process.cwd(),'.claude'));
    assert.equal(e.HOME,process.cwd());
    if(process.argv.includes('--version')){
      assert.equal(e.ANTHROPIC_API_KEY,undefined);
      assert.equal(e.ANTHROPIC_BASE_URL,undefined);
      console.log('2.1.300 (Claude Code)');process.exit(0);
    }
    assert.equal(e.ANTHROPIC_API_KEY,${JSON.stringify(dedicated)});
    assert.equal(e.ANTHROPIC_BASE_URL,'https://api.anthropic.com');
    assert.notEqual(process.cwd(),${JSON.stringify(cwd)});
    assert.equal(fs.realpathSync(path.join(e.CLAUDE_CONFIG_DIR,'skills')),fs.realpathSync(${JSON.stringify(skills)}));
    fs.writeFileSync(${JSON.stringify(trace)},'one scripted invocation');
    process.stdin.resume();
    process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',subtype:'success',num_turns:6,
      permission_denials:[],is_error:false,result:'fixture output '+e.ANTHROPIC_API_KEY})));
  `,{mode:0o700});
  const captured=[];
  const invoke=()=>runAgentSession({agent:{kind:'claude',bin},mode:'review',cwd,prompt:'Disposable fixture only',record:output=>captured.push(output)});
  await assert.rejects(invoke(),/专用 Claude API 密钥及明确的付费授权/);
  await assert.rejects(readFile(trace),{code:'ENOENT'});
  process.env.PERPETUA_REVIEW_CLAUDE_ALLOW_PAID='1';
  assert.equal(await claudeReviewCliReady(bin),true);
  await assert.rejects(readFile(trace),{code:'ENOENT'},'inspection must not send input or start a review');
  const reply=await invoke();
  assert.match(reply.text,/redacted-review-key/);
  assert.ok(captured.every(output=>!output.includes(dedicated)));
  assert.equal(await readFile(trace,'utf8'),'one scripted invocation');
});
