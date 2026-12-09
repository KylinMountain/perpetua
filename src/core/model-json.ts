/** Extract a JSON object from a bounded model reply. The receiving domain
 * must still validate its own shape and authority; this helper does neither. */
export function jsonObject(text:string):unknown {
  const start=text.indexOf('{'), end=text.lastIndexOf('}');
  if(start<0||end<=start)return;
  try{return JSON.parse(text.slice(start,end+1)) as unknown;}catch{return;}
}
