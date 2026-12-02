import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import puppeteer from 'puppeteer-core';
import { startDemo } from '../demo/server.mjs';

const require = createRequire(import.meta.url);
const code = require('../codegen.js');

const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const marker = 'BTR-FILE-MARKER-9c2e';
const report = { scenarios: [] };

function record(name, pass, detail) {
  report.scenarios.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}\n  ${detail}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const directory = await mkdtemp(path.join(tmpdir(), 'btr-file-'));
const markerPath = path.join(directory, 'marker.txt');
const rejectedPath = path.join(directory, 'notes.exe');
await writeFile(markerPath, marker);
await writeFile(rejectedPath, 'not-a-program');

const demo = await startDemo(0);
const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  enableExtensions: true,
  protocolTimeout: 60000,
  args: ['--no-first-run', '--disable-default-apps'],
});

try {
  const extensionId = await browser.installExtension(process.cwd());
  const extensionPage = await browser.newPage();
  await extensionPage.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'domcontentloaded' });
  await extensionPage.evaluate(() => {
    globalThis.__keepAlive = chrome.runtime.connect({ name: 'file-upload' });
  });
  const send = (message) => extensionPage.evaluate((payload) => chrome.runtime.sendMessage(payload), message);
  const storage = () => extensionPage.evaluate(() => chrome.storage.local.get(null));
  const app = await browser.newPage();
  const pageUrl = `${demo.url}/upload.html`;
  await app.goto(pageUrl, { waitUntil: 'domcontentloaded' });
  const tabId = await extensionPage.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((item) => item.url === url);
    return tab ? tab.id : null;
  }, pageUrl);
  const started = await send({ type: 'session:start', tabId, networkCapture: false });
  record('Recording starts on the upload page', !!started.ok, started.ok ? started.session.origin : started.message);

  const handle = await app.$('[data-testid="file-input"]');
  await handle.uploadFile(markerPath);
  let uploadStep = null;
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const data = await storage();
    uploadStep = data.session && data.session.steps.find((step) => step.type === 'upload');
    if (uploadStep) break;
    await delay(200);
  }
  await send({ type: 'session:stop' });
  const recorded = JSON.stringify(uploadStep || {});
  record(
    'File selection records a name and no contents',
    !!uploadStep
      && uploadStep.fileName === 'marker.txt'
      && uploadStep.paramName
      && !recorded.includes(marker)
      && !recorded.includes(markerPath)
      && !recorded.includes('fakepath'),
    uploadStep ? `${uploadStep.paramName} ${uploadStep.fileName} ${uploadStep.selector && uploadStep.selector.strategy}` : 'no upload step',
  );

  const param = uploadStep && uploadStep.paramName;
  const steps = (await storage()).session.steps.concat([{
    id: 'selected-file',
    type: 'assertText',
    selector: { strategy: 'testid', attr: 'data-testid', value: 'upload-msg' },
    expected: 'Selected marker.txt',
    match: 'exact',
  }]);
  await send({ type: 'steps:update', steps });
  const markerBytes = Array.from(await readFile(markerPath));
  const passedStart = await send({
    type: 'run:start',
    draft: true,
    tabId,
    files: { [param]: { name: 'marker.txt', type: 'text/plain', bytes: markerBytes } },
  });
  let passedRun = null;
  const passStart = Date.now();
  while (passedStart.ok && Date.now() - passStart < 20000) {
    const data = await storage();
    if (data.activeRun && data.activeRun.status && data.activeRun.status !== 'running') {
      passedRun = data.activeRun;
      break;
    }
    await delay(250);
  }
  const pageText = await app.$eval('[data-testid="upload-msg"]', (node) => node.textContent);
  const stored = JSON.stringify(await storage());
  const encoded = Buffer.from(marker).toString('base64');
  record(
    'Replay sets the runtime file and the page confirms it',
    !!passedRun && passedRun.status === 'passed' && pageText === 'Selected marker.txt' && !stored.includes(marker) && !stored.includes(encoded),
    `${passedRun ? passedRun.status : passedStart.message}; page "${pageText}"; contents stored ${stored.includes(marker) || stored.includes(encoded)}`,
  );

  const rejectedBytes = Array.from(await readFile(rejectedPath));
  const failedStart = await send({
    type: 'run:start',
    draft: true,
    tabId,
    files: { [param]: { name: 'notes.exe', type: 'application/octet-stream', bytes: rejectedBytes } },
  });
  let failedRun = null;
  const failStart = Date.now();
  while (failedStart.ok && Date.now() - failStart < 20000) {
    const data = await storage();
    if (data.activeRun && data.activeRun.id !== (passedRun && passedRun.id) && data.activeRun.status !== 'running') {
      failedRun = data.activeRun;
      break;
    }
    await delay(250);
  }
  const failedStep = failedRun && failedRun.results.find((result) => result.status === 'failed');
  const rejectedText = await app.$eval('[data-testid="upload-msg"]', (node) => node.textContent);
  record(
    'A rejected file keeps the page error and fails the assertion',
    rejectedText === 'notes.exe: type not allowed'
      && !!failedStep
      && failedStep.expected === 'Selected marker.txt'
      && failedStep.actual === 'notes.exe: type not allowed'
      && failedRun.status === 'failed',
    failedStep ? `${failedStep.expected} / ${failedStep.actual}` : `${rejectedText}; ${failedStart.message || 'no failed step'}`,
  );

  const beforeMissing = await storage();
  const missing = await send({ type: 'run:start', draft: true, tabId, files: {} });
  const afterMissing = await storage();
  record(
    'A run without a file does not start or pass',
    missing.ok !== true
      && /not stored/.test(missing.message || '')
      && afterMissing.activeRun
      && afterMissing.activeRun.id === beforeMissing.activeRun.id
      && afterMissing.activeRun.status !== 'passed',
    missing.message || 'the run started',
  );

  const rendered = code.renderPlaywright(steps);
  const playwrightDir = path.resolve('test-results/file-upload-playwright');
  await rm(playwrightDir, { recursive: true, force: true });
  await mkdir(playwrightDir, { recursive: true });
  const parts = {};
  const chunks = rendered.split(/\/\/ ==== (.+?) ====\n/);
  for (let index = 1; index < chunks.length; index += 2) parts[chunks[index]] = chunks[index + 1];
  await writeFile(path.join(playwrightDir, 'RecordedPage.ts'), parts['RecordedPage.ts']);
  await writeFile(path.join(playwrightDir, 'recorded.spec.ts'), parts['recorded.spec.ts']);
  await writeFile(path.join(playwrightDir, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  timeout: 30000,
  reporter: 'line',
  outputDir: 'output',
  use: {
    headless: true,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    launchOptions: { executablePath: process.env.CHROME_PATH },
  },
});
`);
  const envName = `TEST_${String(param || 'FILE').toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const playwright = await new Promise((resolve) => {
    const child = spawn(path.resolve('node_modules/.bin/playwright'), ['test', 'recorded.spec.ts', '--config', 'playwright.config.ts'], {
      cwd: playwrightDir,
      env: { ...process.env, [envName]: markerPath, CHROME_PATH: chromePath },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (status) => resolve({ status, output }));
  });
  record(
    'Exported Playwright setInputFiles passes',
    playwright.status === 0 && !playwright.output.includes(marker) && !rendered.includes(markerPath),
    `exit ${playwright.status}; ${playwright.output.split('\n').filter(Boolean).slice(-4).join(' | ')}`,
  );
} catch (error) {
  record('File upload harness', false, error.stack || error.message);
} finally {
  await mkdir(path.resolve('test-results'), { recursive: true });
  await writeFile(path.resolve('test-results/file-upload.json'), JSON.stringify(report, null, 2));
  await rm(directory, { recursive: true, force: true });
  await demo.close();
  await Promise.race([browser.close(), delay(4000)]);
}

if (report.scenarios.some((item) => !item.pass)) process.exitCode = 1;
