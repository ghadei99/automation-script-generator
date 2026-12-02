import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const schema = require('../lib/schema.js');
const reducer = require('../lib/reducer.js');
const code = require('../codegen.js');

const selector = { strategy: 'testid', attr: 'data-testid', value: 'file-input' };
const marker = 'BTR-FILE-MARKER-9c2e';

test('an upload step keeps a file name and drops the path and contents', () => {
  const step = schema.sanitizeStep({
    type: 'upload',
    selector,
    paramName: 'fileInput',
    fileName: 'C:\\fakepath\\checklist.png',
    value: 'C:\\fakepath\\checklist.png',
    bytes: [137, 80, 78, 71],
    path: '/Users/example/checklist.png',
  }, 0);
  assert.equal(step.type, 'upload');
  assert.equal(step.file, true);
  assert.equal(step.paramName, 'fileInput');
  assert.equal(step.fileName, 'checklist.png');
  assert.equal(step.value, undefined);
  assert.equal(step.bytes, undefined);
  assert.equal(step.path, undefined);
  const stored = JSON.stringify(step);
  assert.equal(stored.includes('fakepath'), false);
  assert.equal(stored.includes(marker), false);
  assert.equal(stored.includes('/Users/'), false);
});

test('a second selection replaces the recorded file name and still stores no contents', () => {
  const ids = { id: () => 'id', now: () => 10 };
  let session = reducer.createSession({ tabId: 1, origin: 'http://127.0.0.1:4173', url: 'http://127.0.0.1:4173/upload.html' }, ids);
  const first = {
    type: 'upload',
    selector,
    paramName: 'fileInput',
    fileName: '/tmp/first.png',
    value: marker,
  };
  const second = {
    type: 'upload',
    selector,
    paramName: 'fileInput',
    fileName: 'second.txt',
    value: marker,
  };
  session = reducer.reduceEvent(session, { kind: 'ui', step: first }, ids);
  session = reducer.reduceEvent(session, { kind: 'ui', step: second }, ids);
  const uploads = session.steps.filter((step) => step.type === 'upload');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].fileName, 'second.txt');
  const stored = JSON.stringify(session);
  assert.equal(stored.includes(marker), false);
  assert.equal(stored.includes('/tmp/'), false);
});

test('exports ask for a runtime file path and do not embed one', () => {
  const steps = [{
    id: 'open',
    type: 'navigate',
    url: 'http://127.0.0.1:4173/upload.html',
  }, {
    id: 'choose',
    type: 'upload',
    selector,
    paramName: 'fileInput',
    fileName: 'checklist.png',
    value: '/Users/example/checklist.png',
    bytes: marker,
  }];
  const playwright = code.renderPlaywright(steps);
  const selenium = code.renderSelenium(steps);
  const cypress = code.renderCypress(steps);
  for (const source of [playwright, selenium, cypress]) {
    assert.equal(source.includes('/Users/'), false);
    assert.equal(source.includes('fakepath'), false);
    assert.equal(source.includes(marker), false);
    assert.equal(source.includes('checklist.png'), false);
  }
  assert.match(playwright, /setInputFiles\(filePath/);
  assert.match(playwright, /process\.env\["TEST_FILEINPUT"\]/);
  assert.match(selenium, /element\.sendKeys\(filePath\)/);
  assert.match(selenium, /System\.getenv\("TEST_FILEINPUT"\)/);
  assert.match(cypress, /selectFile\(filePath\)/);
  assert.match(cypress, /Cypress\.env\("TEST_FILEINPUT"\)/);
  assert.deepEqual(schema.missingFileParams(steps, {}), ['fileInput']);
  assert.match(schema.missingFileMessage(['fileInput']), /not stored/);
});
