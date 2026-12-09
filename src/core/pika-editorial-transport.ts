import { z } from 'zod';
import type { PikaEditorialRunner } from './operations.js';

const protocol='perpetua-editorial-v1';
const maxRequestBytes=512*1024, maxResponseBytes=1024*1024;
const responseSchema=z.strictObject({
  protocol:z.literal(protocol), operationId:z.string().min(1).max(512),
  step:z.enum(['write','review']),revision:z.number().int().nonnegative(),output:z.unknown(),
});

/** Only connect to an explicitly trusted service on the very same host. This is
 * a text transport, not a sandbox for that service or a license to use a proxy. */
export function loopbackPikaEditorial(port:number):PikaEditorialRunner {
  if (!Number.isInteger(port)||port<1||port>65535) throw new Error('invalid_pika_editorial_port');
  const endpoint='http://127.0.0.1:'+port+'/perpetua/editorial/v1';
  return async (input,signal)=>{
    // Explicit projection. Do not let future fields silently confer filesystem,
    // durable context, arbitrary headers, shell or model-tool permissions.
    const {operationId,step,revision,title,angle,urls,note,markdown,sources,review}=input;
    const body=JSON.stringify({protocol,operationId,step,revision,title,angle,urls,note,markdown,sources,review});
    if(Buffer.byteLength(body)>maxRequestBytes) throw new Error('pika_editorial_input_over_limit');
    const response=await fetch(endpoint,{method:'POST',redirect:'error',
      signal:AbortSignal.any([signal,AbortSignal.timeout(600_000)]),
      headers:{'Content-Type':'application/json','Accept':'application/json','Idempotency-Key':operationId},body});
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'') || !response.body) {
      await response.body?.cancel();
      throw new Error('pika_editorial_invalid_transport_reply');
    }
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];
    let bytes=0;
    try {
      for(;;) {
        const {done,value}=await reader.read();
        if(done)break;
        bytes+=value.byteLength;
        if(bytes>maxResponseBytes){await reader.cancel();throw new Error('pika_editorial_response_over_limit');}
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const envelope=responseSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if(envelope.operationId!==operationId||envelope.step!==step||envelope.revision!==revision)
      throw new Error('pika_editorial_receipt_scope_mismatch');
    return envelope.output; // Operations validates the domain result and source allowlist before adopting it.
  };
}

export function configuredPikaEditorial(env:Record<string,string|undefined>) {
  if(env.PERPETUA_PIKA_EDITOR_TRUSTED_LOOPBACK!=='1')return;
  const port=env.PERPETUA_PIKA_EDITOR_PORT??'',
    projects=(env.PERPETUA_PIKA_EDITOR_PROJECTS??'').split(',').map(p=>p.trim()).filter(Boolean);
  if (!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535
    || projects.length===0||projects.length>20||projects.some(id=>!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)))return;
  const scoped=new Set(projects);
  return {pikaEditorial:loopbackPikaEditorial(Number(port)),pikaProjectApproved:(projectId:string)=>scoped.has(projectId)};
}
