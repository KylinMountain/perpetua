import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {configuredPikaEditorial,loopbackPikaEditorial} from '../dist/business/editorial/pika-editorial-transport.js';

const request={operationId:'oa-test-1',step:'write',revision:0,title:'fixture',angle:'bounded',urls:['https://example.test/doc']};
async function service(t,handle) {
  const server=createServer(handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  return server.address().port;
}
test('editorial transport opts in per project and forwards only bounded text and exact operation identity',async t=>{
  const port=await service(t,async(req,res)=>{
    assert.equal(req.headers['idempotency-key'],request.operationId);
    let raw='';for await(const chunk of req)raw+=chunk;
    const supplied=JSON.parse(raw);
    assert.equal(supplied.cwd,undefined);
    assert.equal(supplied.tools,undefined);
    assert.deepEqual(supplied.urls,request.urls);
    const {protocol,operationId,step,revision}=supplied;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({protocol,operationId,step,revision,output:{title:'supported fixture'}}));
  });
  assert.equal(configuredPikaEditorial({PERPETUA_PIKA_EDITOR_PORT:String(port)}),undefined);
  const configured=configuredPikaEditorial({PERPETUA_PIKA_EDITOR_TRUSTED_LOOPBACK:'1',PERPETUA_PIKA_EDITOR_PORT:String(port),PERPETUA_PIKA_EDITOR_PROJECTS:'approved'});
  assert.equal(configured.pikaProjectApproved('approved'),true);
  assert.equal(configured.pikaProjectApproved('other'),false);
  assert.deepEqual(await configured.pikaEditorial({...request,cwd:'/never',tools:['never']},new AbortController().signal),{title:'supported fixture'});
});
test('redirects and mismatched operation receipts cannot fallback, replay or advance',async t=>{
  let calls=0;
  const port=await service(t,(req,res)=>{
    calls++;
    if(calls===1){res.writeHead(307,{Location:'/unapproved-path'});res.end();return;}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({protocol:'perpetua-editorial-v1',operationId:'old-operation',step:'write',revision:0,output:{}}));
  });
  const adapter=loopbackPikaEditorial(port),signal=new AbortController().signal;
  await assert.rejects(adapter(request,signal));
  assert.equal(calls,1);
  await assert.rejects(adapter(request,signal),/pika_editorial_receipt_scope_mismatch/);
  assert.equal(calls,2);
});
