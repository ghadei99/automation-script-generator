import puppeteer from 'puppeteer-core';
import {startDemo} from '../demo/server.mjs';
import {mkdtemp,mkdir,writeFile,rm,readdir,readFile,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
const require=createRequire(import.meta.url);require('../lib/schema.js');require('../lib/downloads.js');const code=require('../codegen.js');const reports=require('../lib/report.js');
const root=process.cwd(),out=path.join(root,'test-results/v103');await mkdir(out,{recursive:true});
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dir=await mkdtemp(path.join(tmpdir(),'btr-download-test-'));await mkdir(path.join(dir,'profile/Default'),{recursive:true});await writeFile(path.join(dir,'profile/Default/Preferences'),JSON.stringify({download:{default_directory:dir,prompt_for_download:false}}));const demo=await startDemo(0);const checks=[];
function check(name,pass,detail=''){checks.push({name,pass,detail});console.log(`${pass?'PASS':'FAIL'} ${name} ${detail}`);}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const browser=await puppeteer.launch({executablePath:chrome,userDataDir:path.join(dir,'profile'),headless:true,enableExtensions:true,args:['--no-first-run','--disable-default-apps','--apps-gallery-install-auto-confirm-for-tests=accept']});
try {
 // Native Chrome preferences keep real filename-conflict semantics; no CDP download override.
 // Headless Chrome cannot display the optional permission prompt. Provision downloads
 // at installation in a temporary manifest fixture; production manifest stays optional.
 const fixture=path.join(dir,'extension');await cp(root,fixture,{recursive:true,filter:src=>!['node_modules','.git','dist','artifacts','test-results'].some(n=>path.relative(root,src).split(path.sep).includes(n))});
 const manifest=JSON.parse(await readFile(path.join(fixture,'manifest.json'),'utf8'));manifest.permissions.push('downloads');delete manifest.optional_permissions;await writeFile(path.join(fixture,'manifest.json'),JSON.stringify(manifest));
 const id=await browser.installExtension(fixture);const ui=await browser.newPage();await ui.goto(`chrome-extension://${id}/popup.html`);await ui.evaluate(()=>{globalThis.keep=chrome.runtime.connect({name:'download-test'});});
 const app=await browser.newPage();await app.goto(demo.url+'/documents.html');const tabId=await ui.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url).id,app.url());
 const send=m=>ui.evaluate(m=>chrome.runtime.sendMessage(m),m);const store=()=>ui.evaluate(()=>chrome.storage.local.get(null));
 // Actual opt-in permission request via a user click. Fresh temporary profile only.
 await ui.bringToFront();await ui.evaluate(()=>document.querySelector('[data-view="recorder"]').click());await ui.click('#downloadCapture');
 await delay(600);
 const granted=await ui.evaluate(()=>chrome.permissions.contains({permissions:['downloads']}));check('Chrome downloads permission provisioned in test-only manifest (optional prompt NOT verified)',granted);
 if(!granted)throw Error('Chrome did not grant optional permission');
 let r=await send({type:'session:start',tabId,downloadCapture:true});check('Selected-tab download recording starts',r.ok);
 await app.bringToFront();await delay(400);await app.click('[data-testid="export-txt"]');
 let session;for(let i=0;i<100;i++){session=(await store()).session;if(session.steps.some(s=>s.type==='download'&&!s.unresolved&&s.download.filename))break;await delay(100);}
 await send({type:'session:stop'});session=(await store()).session;let download=session.steps.find(s=>s.type==='download');check('Direct link records atomic download with real filename',!!download&&!download.unresolved&&download.download.filename==='document.txt',JSON.stringify(download?.download));
 if(!download||download.unresolved)throw Error('Recording did not verify a download');
 async function clearFiles(){for(const f of (await readdir(dir)).filter(f=>!['extension','profile'].includes(f)))await rm(path.join(dir,f),{recursive:true,force:true});}
 async function run(steps){await send({type:'steps:update',steps});const start=await send({type:'run:start',draft:true,tabId});if(!start.ok) return {status:'blocked',error:start.message};for(let i=0;i<300;i++){const d=(await store()).activeRun;if(d&&d.id===start.run.id&&d.status!=='running')return d;await delay(100);}throw Error('Run timeout');}
 await clearFiles();let result=await run(session.steps);check('Immediate TXT download replay completes',result.status==='passed',JSON.stringify(result.results?.at(-1)?.download));
 const csv={...download,selector:{strategy:'testid',value:'export-csv'},download:{...download.download,filename:'document.csv',extension:'csv',mime:'text/csv'}};
 await clearFiles();result=await run([session.steps[0],csv]);check('CSV and reliable Chrome MIME metadata',result.status==='passed');
 await clearFiles();result=await run([session.steps[0],{...download,download:{...download.download,filename:'incorrect.txt'}}]);check('Filename mismatch is a real failure',result.status==='failed'&&result.results.at(-1).actual.includes('document.txt'));
 const rep=reports.buildReport(result);await writeFile(path.join(out,'download-failure.html'),reports.renderReportHtml(rep));await writeFile(path.join(out,'download-failure.json'),JSON.stringify(reports.publicReport(rep),null,2));check('HTML JSON retain actual failure without paths',!JSON.stringify(rep).includes(dir)&&rep.status==='failed');
 // Exact duplicate names are not silently accepted.
 result=await run(session.steps);check('Duplicate filename is detected',result.status==='failed'&&(/\(1\)/.test(result.results.at(-1).actual || '') || /filename/.test(result.results.at(-1).message || '')),JSON.stringify(result.results?.at(-1)));
 await clearFiles();await app.goto(demo.url+'/documents.html');
 // Tests use a controlled fixture link to exercise zero-byte and timeout endpoints; no application pass is seeded.
 await app.evaluate(()=>{const a=document.querySelector('[data-testid="export-txt"]');a.href='/documents/export.empty';});
 result=await run([{...download,download:{...download.download,minBytes:1}}]);check('Zero-byte real download fails nonempty rule',result.status==='failed'&&result.results.at(-1).download?.bytes===0);
 await app.evaluate(()=>{document.querySelector('[data-testid="export-txt"]').href='/documents/export.slow';});
 result=await run([{...download,timeoutMs:500}]);check('Real slow download times out',result.status==='failed'&&/timed out/.test(result.results.at(-1).message));
 await app.goto(demo.url+'/documents.html');await clearFiles();
 // Cancellation is a genuine Chrome interruption, not mocked state.
 await app.evaluate(()=>{document.querySelector('[data-testid="export-txt"]').href='/documents/export.slow';});
 await send({type:'steps:update',steps:[{...download,timeoutMs:8000,download:{state:'interrupted',minBytes:0}}]});
 const pending=await send({type:'run:start',draft:true,tabId});
 for(let i=0;i<50;i++) {const did=await ui.evaluate(async()=>{const a=await chrome.downloads.search({state:'in_progress',orderBy:['-startTime'],limit:1});if(a.length){await chrome.downloads.cancel(a[0].id);return true;}return false;});if(did)break;await delay(100);}
 for(let i=0;i<100;i++){result=(await store()).activeRun;if(result.status!=='running')break;await delay(100);}
 check('Actual Chrome interruption verified',result.status==='passed'&&result.results.at(-1).download?.state==='interrupted',JSON.stringify(result.results?.at(-1)));
 await app.goto(demo.url+'/documents.html');await clearFiles();
 const other=await browser.newPage();await other.goto(demo.url+'/documents.html');
 await send({type:'session:start',tabId,downloadCapture:true});await other.click('[data-testid="export-csv"]');await delay(350);const noOther=(await store()).session.steps;check('Unrelated tab download is never recorded',noOther.length===1);await send({type:'session:stop'});
 await app.goto(demo.url+'/documents.html');await clearFiles();
 await app.evaluate(()=>{const a=document.querySelector('[data-testid="export-txt"]');a.after(a.cloneNode(true));});
 result=await run([download]);check('Ambiguous multiple matching download links fail before initiation',result.status==='failed'&&/match|multiple|unique/i.test(result.results.at(-1).message));
 await app.goto(demo.url+'/documents.html');await app.evaluate(()=>{document.querySelector('[data-testid="export-txt"]').href='blob:'+location.origin+'/unsupported';});
 result=await run([download]);check('Blob and scripted download triggers explicitly unsupported',result.status==='failed'&&/direct|supported/i.test(result.results.at(-1).message));
 await app.goto(demo.url+'/documents.html');await clearFiles();await app.evaluate(()=>{document.querySelector('[data-testid="export-txt"]').href='/documents/export.slow';});
 await send({type:'steps:update',steps:[{...download,timeoutMs:8000}]});const navStart=await send({type:'run:start',draft:true,tabId});await delay(400);await app.goto(demo.url+'/app.html');
 for(let i=0;i<120;i++){result=(await store()).activeRun;if(result.id===navStart.run.id&&result.status!=='running')break;await delay(100);}
 check('Owned download ID survives navigation',result.status==='passed'&&result.results.at(-1).download?.state==='complete');
 const deniedId=await browser.installExtension(root);const denied=await browser.newPage();await denied.goto(`chrome-extension://${deniedId}/popup.html`);
 const ds=m=>denied.evaluate(m=>chrome.runtime.sendMessage(m),m);
 await ds({type:'session:start',tabId});await ds({type:'session:stop'});await ds({type:'steps:update',steps:[download]});const dr=await ds({type:'run:start',draft:true,tabId});
 let denial;for(let i=0;i<100;i++){denial=await denied.evaluate(()=>chrome.storage.local.get('activeRun').then(d=>d.activeRun));if(denial?.status!=='running')break;await delay(100);}
 check('Production optional permission denial blocks actual run',denial?.status==='failed'&&/permission denied/.test(denial.results.at(-1).message));
 // Execute the exported Playwright test, including local TXT content assertion.
 const pw=path.join(root,'test-results/v103/playwright');await mkdir(pw,{recursive:true});const steps=[{type:'navigate',url:demo.url+'/documents.html'},{...download,download:{...download.download,contentIncludes:'Quarterly review'}}];
 const parts=code.renderPlaywright(steps).split(/\/\/ ==== (.+?) ====\n/);for(let i=1;i<parts.length;i+=2)await writeFile(path.join(pw,parts[i]),parts[i+1]);
 await writeFile(path.join(pw,'playwright.config.ts'),`import {defineConfig} from '@playwright/test';export default defineConfig({testDir:'.',outputDir:'output',reporter:'line',use:{headless:true,launchOptions:{executablePath:${JSON.stringify(chrome)}}}});`);
 const executed=await new Promise(resolve=>{const c=spawn(path.join(root,'node_modules/.bin/playwright'),['test','--config',path.join(pw,'playwright.config.ts')],{cwd:root});let text='';c.stdout.on('data',x=>text+=x);c.stderr.on('data',x=>text+=x);c.on('close',status=>resolve({status,text}));});
 check('Generated Playwright TXT event, completion, size and content test executes',executed.status===0);
 await writeFile(path.join(out,'playwright-download.log'),executed.text.replaceAll(root,'[project]').replaceAll(dir,'[temporary downloads]'));
 await writeFile(path.join(out,'download-browser.json'),JSON.stringify({chrome:await browser.version(),checks},null,2));
} catch(e){check('Download browser harness',false,e.message.replaceAll(root,'[project]'));}finally{await writeFile(path.join(out,'download-browser.json'),JSON.stringify({checks},null,2));await browser.close();await demo.close();await rm(dir,{recursive:true,force:true});}
if(checks.some(c=>!c.pass))process.exitCode=1;
