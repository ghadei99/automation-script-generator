import test from 'node:test';import assert from 'node:assert/strict';import {startDemo} from '../demo/server.mjs';
test('document save, search data, edit, upload receipt, TXT/CSV exports use actual server data',async()=>{
 const demo=await startDemo(0);try{
  const data={title:'Quarterly plan',description:'Business review'};
  await fetch(demo.url+'/documents/data',{method:'POST',body:JSON.stringify(data)});
  assert.deepEqual(await (await fetch(demo.url+'/documents/data')).json(),data);
  const text=await (await fetch(demo.url+'/documents/export.txt')).text();assert.ok(text.includes('Quarterly plan'));
  await fetch(demo.url+'/documents/data',{method:'POST',body:JSON.stringify({...data,title:'Reviewed plan'})});
  const received=await (await fetch(demo.url+'/documents/attachment',{method:'POST',headers:{'x-file-name':'notes.txt'},body:'Fictional notes'})).json();assert.equal(received.name,'notes.txt');assert.equal(received.size,15);
  const stored=await (await fetch(demo.url+'/documents/data')).json();assert.equal(stored.attachmentBytes,15);
  const csv=await fetch(demo.url+'/documents/export.csv');assert.equal(csv.headers.get('content-type'),'text/csv');assert.ok((await csv.text()).includes('Reviewed plan'));
  assert.equal((await fetch(demo.url+'/documents/export.empty')).headers.get('content-disposition'),'attachment; filename="document.txt"');
 }finally{await demo.close();}
});
