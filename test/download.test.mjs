import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const schema=require('../lib/schema.js');
const d=require('../lib/downloads.js');
const code=require('../codegen.js');
const report=require('../lib/report.js');
const sel={strategy:'testid',value:'export-txt'};
const spec=schema.sanitizeDownload({filename:'document.txt',extension:'txt'});
function api(item, permission=true) { return {permitted:async()=>permission,start:async()=>4,search:async id=>[{id:99,filename:'unrelated.csv',state:'complete'}, {...item,id}],cancel:async()=>{}}; }
const complete={filename:'/private/fake/document.txt',state:'complete',mime:'text/plain',fileSize:42};
test('download immediate TXT/CSV completion uses own ID and basename only', async()=>{
 for(const extension of ['txt','csv']) {
  const r=await d.downloadFile(api({...complete,filename:'/private/fake/document.'+extension}), 'http://localhost/export',schema.sanitizeDownload({filename:'document.'+extension,extension}));
  assert.equal(r.download.filename,'document.'+extension);assert.ok(!JSON.stringify(r).includes('/private'));assert.equal(r.download.bytes,42);
 }
});
test('download mismatch, zero bytes, MIME, extension, size and interruption fail honestly',async()=>{
 for(const [item,rules] of [[{...complete,filename:'wrong.txt'},spec],[{...complete,fileSize:0},spec],[complete,{...spec,mime:'text/csv'}],[complete,{...spec,extension:'csv'}],[complete,{...spec,maxBytes:10}],[{...complete,state:'interrupted',error:'NETWORK_FAILED'},spec]]) await assert.rejects(d.downloadFile(api(item),'http://localhost/export',rules),/validation failed/);
 const r=await d.downloadFile(api({...complete,state:'interrupted',error:'NETWORK_FAILED'}),'http://localhost/export',schema.sanitizeDownload({state:'interrupted',minBytes:0}));assert.equal(r.download.state,'interrupted');
});
test('download permission, missing ID, timeout, stop, revoked permission',async()=>{
 await assert.rejects(d.downloadFile(api(complete,false),'http://localhost',spec),/permission denied/);
 await assert.rejects(d.downloadFile({...api(complete),start:async()=>undefined},'http://localhost',spec),/ID/);
 let time=0,cancelled=0;const a={...api({...complete,state:'in_progress'}),cancel:async()=>cancelled++};
 await assert.rejects(d.downloadFile(a,'http://localhost',spec,{timeoutMs:10,now:()=>time,sleep:async()=>{time+=11;}}),/timed out/);assert.equal(cancelled,1);
 await assert.rejects(d.downloadFile(a,'http://localhost',spec,{shouldStop:()=>true}),/stopped/);
 await assert.rejects(d.downloadFile({...a,search:async()=>{throw Error('secret path');}},'http://localhost',spec),/revoked/);
});
test('duplicates fail exact name; no download is a timeout; unrelated metadata ignored',async()=>{
 await assert.rejects(d.downloadFile(api({...complete,filename:'document (1).txt'}),'http://localhost',spec),/filename/);
 let t=0;await assert.rejects(d.downloadFile({...api(complete),search:async()=>[{id:99,...complete}]},'http://localhost',spec,{timeoutMs:5,now:()=>t,sleep:async()=>{t+=10;}}),/timed out/);
});
test('canonical expectations reject paths and content for unknown formats',()=>{
 for(const filename of ['/private/a.txt','C:\\Users\\a.txt','bad\nname'])assert.throws(()=>schema.sanitizeDownload({filename}),/basename/);
 assert.throws(()=>schema.sanitizeDownload({extension:'pdf',contentIncludes:'x'}),/TXT or CSV/);
 assert.throws(()=>schema.sanitizeDownload({minBytes:5,maxBytes:2}),/limits/);
 assert.equal(schema.sanitizeStep({type:'download',selector:sel,download:spec},0).download.filename,'document.txt');
});
test('generators preserve atomic Playwright wait-before-click; others explicitly unsupported',()=>{
 const actions=[{type:'download',selector:sel,download:{...spec,contentIncludes:'Quarterly'}}];
 const ts=code.renderPlaywright(actions);assert.ok(ts.indexOf("waitForEvent('download'")<ts.indexOf('.click('));
 for(const part of ['suggestedFilename','download.failure()','stat(filePath)','readFile(filePath','outputPath'])assert.ok(ts.includes(part));
 assert.throws(()=>code.renderSelenium(actions),/unsupported/);assert.throws(()=>code.renderCypress(actions),/unsupported/);
 assert.throws(()=>code.renderPlaywright([{...actions[0],download:{...spec,mime:'text/plain'}}]),/reliable MIME/);
 assert.ok(code.renderRestAssured([]).includes('RestAssured'));
});
test('HTML/JSON reports retain sanitized download metadata without bytes or paths',()=>{
 const run={status:'failed',results:[{type:'download',status:'failed',expected:'document.txt',actual:'wrong.txt',download:{...complete,bytes:[1,2],url:'secret',localPath:'/private/secret'}}]};
 const r=report.buildReport(run);const json=JSON.stringify(report.publicReport(r));assert.ok(!json.includes('/private'));assert.ok(!json.includes('localPath'));assert.equal(r.steps[0].download.bytes,42);assert.ok(report.renderReportHtml(r).includes('wrong.txt'));
});

test('download recovery never treats a pending recording as approved',()=>{
 const s=schema.sanitizeStep({type:'download',selector:sel,download:spec,unresolved:true},0);assert.equal(s.unresolved,true);
});

test('late initiation times out and cancels only its late owned ID',async()=>{
 let release,cancelled;const pending=new Promise(r=>release=r);
 await assert.rejects(d.downloadFile({...api(complete),start:()=>pending,cancel:async id=>{cancelled=id;}},'http://localhost',spec,{timeoutMs:10}),/timed out before/);
 release(42);await new Promise(r=>setImmediate(r));assert.equal(cancelled,42);
});
