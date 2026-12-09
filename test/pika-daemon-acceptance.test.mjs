import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';

test('actual daemon control: a delayed provider receipt holds only its real resource; restart does not replay it', {timeout:35_000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'perpetua-daemon-acceptance-')),workspace=join(home,'newsletter');
  await mkdir(workspace);
  const modelCalls=[];
  const provider=createServer(async(req,res)=>{
    let text=''; for await(const block of req)text+=block;
    const call=JSON.parse(text), {protocol,operationId,step,revision,title,urls}=call;
    modelCalls.push({operationId,step,title});
    if (step==='review'&&title==='Hold one review') return; // Lost/uncertain receipt, not proof of no launch.
    const output=step==='write'
      ? {title,markdown:'# '+title+'\n\nA small local fixture.',sources:[{url:urls[0],text:'The sandbox source fixture is deliberately short and fixed.'}]}
      : {report:'The supplied fixture source supports this one small observation and nothing else.'};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({protocol,operationId,step,revision,output}));
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port;await new Promise(res=>probe.close(res));
  const token='test-acceptance-only-long-control-token',origin='http://127.0.0.1:'+port;
  let child,log='';
  const stop=async signal=>{
    if(!child||child.exitCode!==null||child.signalCode!==null)return;
    const exited=once(child,'exit'); child.kill(signal);await exited;
  };
  t.after(async()=>{await stop('SIGKILL');provider.closeAllConnections();await new Promise(r=>provider.close(r));await rm(home,{recursive:true,force:true});});
  const request=async (path, method='GET', body)=> {
    const res=await fetch(origin+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(2500)});
    return [res.status,await res.json()];
  };
  const until=async(fn,label)=>{
    for(let i=0;i<55;i++){
      const value=await fn().catch(()=>null);
      if(value)return value;
      if(child&&(child.exitCode!==null||child.signalCode!==null))throw new Error(label+': daemon ended: '+log.slice(-1400));
      await delay(200);
    }
    throw new Error(label+': '+log.slice(-1400));
  };
  const start=async()=>{
    log='';
    child=spawn(process.execPath,['dist/cli.js','employee','start',String(port)],{env:{
      PATH:'/usr/bin:/bin',HOME:home,TMPDIR:home,PERPETUA_CONTROL_TOKEN:token,
      PERPETUA_EMPLOYEE_DB:join(home,'employee.sqlite'),PERPETUA_NOTIFY:'0',
      PERPETUA_PIKA_EDITOR_TRUSTED_LOOPBACK:'1',PERPETUA_PIKA_EDITOR_PORT:String(provider.address().port),
      PERPETUA_PIKA_EDITOR_PROJECTS:'offline-news'
    }});
    child.stderr.on('data',b=>{log+=b;});child.stdout.on('data',b=>{log+=b;});
    await until(async()=>{const [s,b]=await request('/v1/runtime/health');return s===200&&b.state==='ready';},'daemon health');
  };
  await start();
  for(const [i,[type,payload]] of [
    ['CreateProject',{title:'Offline newsletter',workspace}],
    ['ActivateCharter',{purpose:'Disposable controlled provider',reportIntervalMs:86_400_000}],
    ['RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}]
  ].entries()){
    const [s,r]=await request('/v1/commands','POST',{version:1,commandId:'fixture-'+i,projectId:'offline-news',type,payload,
      ...(i?{expectedVersion:i}:{})});
    assert.equal(s,200);assert.equal(r.verdict,'allow');
  }
  const intake=async (key,title)=>{
    const [s,o]=await request('/v1/operations/pika/drafts','POST',{projectId:'offline-news',operationId:key,title,urls:['https://example.test/evidence']});
    assert.equal(s,202,JSON.stringify(o));return o;
  };
  const read=async draft=> (await request('/v1/operations/drafts/'+draft+'/lifecycle'))[1];
  const a=await intake('test-a','Hold one review');
  await until(async()=>modelCalls.some(o=>o.title==='Hold one review'&&o.step==='review'),'first review reached the local endpoint');
  assert.equal((await intake('test-a','Hold one review')).draftId,a.draftId);
  assert.equal((await request('/v1/status'))[0],200);
  await stop('SIGKILL');await start();
  await until(async()=>(await read(a.draftId)).job.executionStatus==='outcome_unconfirmed','original review stays unknown after restart');
  const b=await intake('test-b','Independent draft');
  await until(async()=>(await read(b.draftId)).review?.state==='passed','independent draft completes after restart');
  assert.equal(modelCalls.filter(o=>o.title==='Hold one review'&&o.step==='review').length,1,'never repeats the old provider operation');
  assert.equal(modelCalls.filter(o=>o.title==='Independent draft').length,2,'one writer and one reviewer');
  assert.equal((await read(a.draftId)).publication,null);
  assert.equal((await read(b.draftId)).publication,null,'separate authorized upload remains outside the Pika writing lane');
});
