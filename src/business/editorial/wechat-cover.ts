import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

function pngChunk(type: string, data: Buffer) {
  const out=Buffer.alloc(data.length+12);
  out.writeUInt32BE(data.length);
  out.write(type,4,'ascii');
  data.copy(out,8);
  let crc=~0;
  for (const byte of out.subarray(4,-4)) {
    crc^=byte;
    for(let bit=0;bit<8;bit++) crc=(crc>>>1)^((crc&1)?0xedb88320:0);
  }
  out.writeUInt32BE((~crc)>>>0,out.length-4);
  return out;
}

/** Original abstract cover for a text-only draft. Pure and deterministic so
 * preparing approval and uploading always hash the very same PNG bytes. */
export function textOnlyWechatCover(title: string) {
  const width=900,height=400,row=width*3+1;
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);
  header[8]=8;header[9]=2;
  const image=Buffer.alloc(row*height);
  const palettes=[[108,184,253],[140,213,185],[253,181,129],[201,173,251]];
  const accent=palettes[createHash('sha256').update(title).digest()[0]%palettes.length];
  const rounded=(x:number,y:number,left:number,top:number,w:number,h:number,r:number)=>
    Math.hypot(Math.max(left+r-x,0,x-(left+w-r)),Math.max(top+r-y,0,y-(top+h-r)))<=r;

  for(let y=0;y<height;y++) for(let x=0;x<width;x++){
    const fill=Math.max(0,1-Math.hypot((x-445)/635,(y-155)/475));
    let color=[12+fill*15,22+fill*22,42+fill*35];
    if ((x%36===0||y%36===0)&&x>=140&&x<=760&&y>=55&&y<=345) color=color.map(v=>v+6);
    if (rounded(x,y,203,111,280,135,24)) color=[30,48,75];
    if (rounded(x,y,240,147,167,9,4)||rounded(x,y,240,175,117,8,4)) color=[173,193,215];
    if (rounded(x,y,434,158,268,130,23)) color=accent;
    if (rounded(x,y,471,190,161,9,4)||rounded(x,y,471,221,106,9,4)) color=[21,36,57];
    if (x>161&&x<215&&y>293&&y<298)color=accent;
    image.set(color.map(Math.round),y*row+x*3+1);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),
    pngChunk('IDAT',deflateSync(image,{level:6})),pngChunk('IEND',Buffer.alloc(0))]);
}
