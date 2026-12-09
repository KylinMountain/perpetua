import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {jsonObject} from '../dist/core/model-json.js';

test('the standalone Lab, engineering and editorial entry points do not import another department worker',async()=>{
  const workers=['operations','idea-exploration','engineering-delivery'];
  for(const worker of workers){
    const body=await readFile(new URL('../src/core/'+worker+'.ts',import.meta.url),'utf8');
    for(const other of workers.filter(name=>name!==worker))
      assert(!body.includes("'./"+other+".js'")&&!body.includes('"./'+other+'.js"'),worker+' depends on '+other);
  }
  assert.deepEqual(jsonObject('prefix {"evidence":true} suffix'),{evidence:true});
  assert.equal(jsonObject('{not JSON}'),undefined);
});
