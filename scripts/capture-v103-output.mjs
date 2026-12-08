// Render the retained, unmodified runner output with an explicit readable background.
import puppeteer from 'puppeteer-core';
import {readFile} from 'node:fs/promises';
const out='artifacts/linkedin-demo-v103';
const browser=await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try{const p=await browser.newPage();await p.setViewport({width:1920,height:1080});await p.setContent('<!doctype html><html style="background:white;color:#111"><style>body{font:28px sans-serif;margin:48px;background:white;color:#111}pre{font:23px monospace;white-space:pre-wrap}</style><h1>Actual Playwright runner output</h1><p>Full document workflow · native download event · local TXT content assertion</p><pre></pre></html>');await p.$eval('pre',(e,t)=>e.textContent=t,await readFile(out+'/playwright-result.txt','utf8'));const recorder=await p.screencast({path:out+'/07b-execution-output.webm',ffmpegPath:'/opt/homebrew/bin/ffmpeg',fps:30});await new Promise(r=>setTimeout(r,2500));await p.screenshot({path:out+'/07b-execution-output.png'});await recorder.stop();}finally{await browser.close();}
