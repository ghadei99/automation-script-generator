importScripts(
  'lib/id.js',
  'lib/mutex.js',
  'lib/origin.js',
  'lib/redact.js',
  'lib/selectors.js',
  'lib/schema.js',
  'lib/downloads.js',
  'lib/reducer.js',
  'lib/ai.js',
  'lib/runner.js',
  'lib/registration.js',
  'lib/library.js',
  'lib/build.js'
);

const withLock = ASG.createMutex();
const DEFAULT_SETTINGS = {
  stepTimeoutMs: 10000,
  navigationTimeoutMs: 20000,
  aiMode: 'mock',
  aiProxyUrl: '',
  aiProxyToken: '',
};
const RECORDER_FILES = ['lib/id.js', 'lib/origin.js', 'lib/redact.js', 'lib/selectors.js', 'content.js'];
const NETWORK_FILE = 'injected/network.js';

let session = null;
let activeRun = null;
let stopRequested = false;
let startInFlight = false;
let scriptQueue = Promise.resolve();
let ready = Promise.resolve();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function publicState() {
  return {
    ok: true,
    recording: !!(session && session.status === 'recording'),
    downloads: !!(session && session.downloadCapture && session.status === 'recording'),
    network: !!(session && session.networkCapture && session.status === 'recording'),
    paused: !!(session && session.status === 'paused'),
    origin: session ? session.origin : '',
    tabId: session ? session.tabId : null,
    status: session ? session.status : 'idle',
  };
}

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

async function getTests() {
  const stored = await chrome.storage.local.get('tests');
  return Array.isArray(stored.tests) ? stored.tests : [];
}

async function getRuns() {
  const stored = await chrome.storage.local.get('runs');
  return Array.isArray(stored.runs) ? stored.runs : [];
}

async function saveSession(next) {
  session = next;
  await chrome.storage.local.set({ session });
  await updateBadge();
  return session;
}

async function updateBadge() {
  if (activeRun && activeRun.status === 'running') {
    await chrome.action.setBadgeBackgroundColor({ color: '#175cd3' });
    await chrome.action.setBadgeText({ text: 'RUN' });
    return;
  }
  if (session && session.status === 'recording') {
    await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
    await chrome.action.setBadgeText({ text: 'REC' });
    return;
  }
  if (session && session.status === 'paused') {
    await chrome.action.setBadgeBackgroundColor({ color: '#b54708' });
    await chrome.action.setBadgeText({ text: '||' });
    return;
  }
  await chrome.action.setBadgeText({ text: '' });
}

async function broadcastState() {
  if (!session || session.tabId == null) return;
  try {
    await chrome.tabs.sendMessage(session.tabId, { type: 'recording-state', state: publicState() });
  } catch (error) {
    // The tab may still be loading. The content script asks again on startup.
  }
}

async function hasOriginPermission(url) {
  const pattern = ASG.originPattern(url);
  if (!pattern) return false;
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  const parsed = new URL(url);
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
    return chrome.permissions.contains({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] });
  }
  return false;
}

function enqueueScripts(task) {
  const run = scriptQueue.then(task, task);
  scriptQueue = run.then(() => {}, () => {});
  return run;
}

async function removeManagedScripts() {
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const ids = registered.map((script) => script.id).filter((id) => ASG.MANAGED_IDS.includes(id));
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
}

async function ensureRegisteredScripts(current) {
  return enqueueScripts(async () => {
    const desired = ASG.desiredScripts(current.origin, !!current.networkCapture, RECORDER_FILES, NETWORK_FILE);
    const registered = await chrome.scripting.getRegisteredContentScripts();
    const plan = ASG.planRegistration(registered, desired);
    if (plan.remove.length) await chrome.scripting.unregisterContentScripts({ ids: plan.remove });
    if (plan.update.length) await chrome.scripting.updateContentScripts(plan.update);
    if (plan.insert.length) await chrome.scripting.registerContentScripts(plan.insert);
    const after = await chrome.scripting.getRegisteredContentScripts();
    const remaining = ASG.planRegistration(after, desired);
    if (remaining.remove.length || remaining.update.length || remaining.insert.length) {
      throw new Error(`Recording scripts were not ready for ${current.origin}. Start again.`);
    }
  });
}

async function injectNow(tabId, networkCapture) {
  await chrome.scripting.executeScript({ target: { tabId }, files: RECORDER_FILES });
  if (networkCapture) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['injected/network.js'], world: 'MAIN' });
  }
}

function ping(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: 'ping' }, (response) => {
      if (chrome.runtime.lastError || !response || !response.ok) resolve(false);
      else resolve(true);
    });
  });
}

async function ensureContent(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const reason = ASG.unsupportedReason(tab.url || '');
  if (!tab.url || (reason && reason !== 'ignore')) {
    throw Object.assign(new Error(reason || 'This page cannot be scripted.'), {
      expected: 'http(s) page',
      actual: tab.url || 'unknown',
    });
  }
  if (!(await hasOriginPermission(tab.url))) {
    throw Object.assign(new Error(`Missing permission for ${ASG.originOf(tab.url)}. Start a recording on that site to grant access.`), {
      expected: ASG.originPattern(tab.url),
      actual: 'permission denied',
    });
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await ping(tabId)) return;
    if (attempt === 0) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: RECORDER_FILES });
      } catch (error) {
        throw Object.assign(new Error(error.message || 'Chrome blocked script injection on this page.'), {
          expected: 'content script',
          actual: error.message || 'injection failed',
        });
      }
    }
    await delay(150);
  }
  throw new Error('This page did not load the recorder. Chrome may block scripts here.');
}

async function waitForPossibleNavigation(tabId, previousUrl, timeoutMs) {
  const start = Date.now();
  let sawLoading = false;
  while (Date.now() - start < timeoutMs) {
    let current;
    try {
      current = await chrome.tabs.get(tabId);
    } catch (error) {
      throw Object.assign(new Error('The browser tab closed during execution'), { actual: 'tab closed' });
    }
    if (current.status === 'loading') sawLoading = true;
    if (current.url && current.url !== previousUrl && current.status === 'complete') return current;
    if (sawLoading && current.status === 'complete' && current.url !== previousUrl) return current;
    if (!sawLoading && current.url === previousUrl && Date.now() - start > 500) return null;
    await delay(50);
  }
  return null;
}

async function waitForNavigationEffect(tabId, previousUrl, timeoutMs) {
  const start = Date.now();
  let sawLoading = false;
  while (Date.now() - start < timeoutMs) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (error) {
      throw Object.assign(new Error('The browser tab closed during execution'), { actual: 'tab closed' });
    }
    if (tab.status === 'loading') sawLoading = true;
    if (tab.url && tab.url !== previousUrl && tab.status === 'complete') return tab;
    if (sawLoading && tab.status === 'complete') return tab;
    await delay(100);
  }
  return null;
}

async function navigateTab(tabId, url, timeoutMs) {
  const reason = ASG.unsupportedReason(url);
  if (!url || (reason && reason !== 'ignore')) {
    throw Object.assign(new Error(reason || 'Only http(s) URLs can be opened.'), { expected: 'http(s) URL', actual: String(url || '') });
  }
  if (!(await hasOriginPermission(url))) {
    throw Object.assign(new Error(`Cannot open this URL. Grant access by starting a recording on ${ASG.originOf(url)}.`), {
      expected: ASG.originPattern(url),
      actual: 'permission denied',
    });
  }
  const current = await chrome.tabs.get(tabId);
  if (current.url === url && current.status === 'complete') {
    await ensureContent(tabId);
    return { actual: current.url };
  }
  await chrome.tabs.update(tabId, { url });
  const settled = await waitForNavigationEffect(tabId, current.url, timeoutMs);
  if (!settled) throw Object.assign(new Error('Navigation timed out'), { expected: url, actual: 'timed out' });
  const afterReason = ASG.unsupportedReason(settled.url || '');
  if (afterReason && afterReason !== 'ignore') {
    throw Object.assign(new Error(afterReason), { expected: url, actual: settled.url || '' });
  }
  await ensureContent(tabId);
  return { actual: settled.url || url };
}

function sendToTab(tabId, message, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, message: 'Step timed out', expected: `${timeoutMs}ms`, actual: 'timed out' });
    }, timeoutMs + 500);
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, channelClosed: true, message: err.message || 'The page did not respond' });
        return;
      }
      resolve(response || { ok: false, message: 'Empty response from the page' });
    });
  });
}

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

function paramsForStep(step, params) {
  if (!step.secret) return {};
  const name = step.paramName || 'secret';
  return { [name]: params && params[name] != null ? String(params[name]) : '' };
}

function runtimeFiles(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  Object.entries(input).forEach(([key, value]) => {
    const name = String(key).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
    if (!name || !value || typeof value !== 'object') return;
    let bytes = value.bytes;
    if (typeof value.data === 'string' && value.data) {
      const binary = atob(value.data);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    } else if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    else if (Array.isArray(bytes)) bytes = Uint8Array.from(bytes);
    else return;
    if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) return;
    const fileName = String(value.name || '').replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f]/g, '').slice(0, 180);
    if (!fileName || fileName === '.' || fileName === '..') return;
    out[name] = { name: fileName, type: String(value.type || 'application/octet-stream').slice(0, 120), bytes };
  });
  return out;
}

function encodeBytes(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + chunk, bytes.length)));
  }
  return btoa(binary);
}

function fileForStep(step, files) {
  if (!step || step.type !== 'upload') return undefined;
  const name = step.paramName || 'file';
  const file = files && files[name];
  if (!file) return undefined;
  return { name: file.name, type: file.type, data: encodeBytes(file.bytes) };
}

async function executeLinkedDownload(tabId, step, timeoutMs, replay = true) {
  if (ASG.downloadsEnabled === false) throw new Error('Download validation is withheld from this store build pending optional-permission approval verification.');
  if (!await chrome.permissions.contains({ permissions: ['downloads'] })) throw new Error('Download permission denied. Enable download validation in Recorder first.');
  if (replay && step.download.contentIncludes) throw new Error('File content assertion is Playwright-only. Extension validates metadata only.');
  await ensureContent(tabId);
  const response = await sendToTab(tabId, { type: 'execute-step', step: { ...step, type: 'downloadLink' }, timeoutMs }, timeoutMs);
  if (!response.ok) throw new Error(response.message || 'Unsupported download link');
  const url = new URL(response.href);
  const tab = await chrome.tabs.get(tabId);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== ASG.originOf(tab.url) || url.search || url.hash || url.username || url.password) throw new Error('Only direct same-origin HTTP(S) download links without query parameters are supported');
  return ASG.downloadFile({
    permitted: () => chrome.permissions.contains({ permissions: ['downloads'] }),
    start: url => chrome.downloads.download({ url, saveAs: false, conflictAction: 'uniquify' }),
    search: id => chrome.downloads.search({ id }),
    cancel: id => chrome.downloads.cancel(id),
  }, url.href, replay ? step.download : ASG.sanitizeDownload({ minBytes: 0 }), { timeoutMs, shouldStop: () => replay && stopRequested });
}

async function executeStepOnTab(tabId, step, timeoutMs, params, files) {
  if (stopRequested) throw Object.assign(new Error('Execution stopped'), { actual: 'stopped' });
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (error) {
    throw Object.assign(new Error('The browser tab closed during execution'), { actual: 'tab closed' });
  }
  if (step.type === 'download') return executeLinkedDownload(tabId, step, timeoutMs);
  if (step.type === 'navigate') return navigateTab(tabId, step.url, timeoutMs);
  if (step.type === 'assertUrl') {
    const actual = tab.url || '';
    const expected = step.expected || step.url || '';
    if (!expected) {
      throw Object.assign(new Error('Expected URL was not set'), { expected: '', actual });
    }
    const ok = step.match === 'partial' ? actual.includes(expected) : actual === expected;
    if (!ok) throw Object.assign(new Error('URL did not match'), { expected, actual });
    return { actual };
  }
  await ensureContent(tabId);
  const message = {
    type: 'execute-step',
    step,
    timeoutMs,
    params: paramsForStep(step, params),
  };
  if (step.type === 'upload') message.file = fileForStep(step, files);
  const response = await sendToTab(tabId, message, timeoutMs);
  if (response.channelClosed && ['click', 'dblclick', 'submit'].includes(step.type)) {
    const settled = await waitForNavigationEffect(tabId, tab.url, timeoutMs);
    if (settled) {
      await ensureContent(tabId);
      return { actual: settled.url || 'navigated' };
    }
  }
  if (!response.ok) {
    throw Object.assign(new Error(response.message || 'Step failed'), {
      expected: response.expected,
      actual: response.actual,
      repairs: response.repairs,
    });
  }
  if (['click', 'dblclick', 'submit'].includes(step.type)) {
    const moved = await waitForPossibleNavigation(tabId, tab.url, Math.min(timeoutMs, 5000));
    if (moved && moved.url && moved.url !== tab.url) {
      await ensureContent(tabId);
      return { actual: moved.url };
    }
  }
  return { actual: response.actual };
}

function unavailable(reason) {
  return { screenshot: null, screenshotError: `Screenshot unavailable. ${reason}` };
}

function isCapturedJpeg(value) {
  return typeof value === 'string' && value.startsWith('data:image/jpeg;base64,/9j/') && value.length > 100;
}

async function readCaptureGrants() {
  try {
    const stored = await chrome.storage.session.get('captureGrants');
    return stored.captureGrants && typeof stored.captureGrants === 'object' ? stored.captureGrants : {};
  } catch (error) {
    return {};
  }
}

async function noteCaptureGrant(tab) {
  if (!tab || tab.id == null) return;
  const grants = await readCaptureGrants();
  grants[String(tab.id)] = { url: tab.url || '', at: Date.now() };
  await chrome.storage.session.set({ captureGrants: grants });
}

function expireCaptureGrant(details) {
  if (!details || details.frameId !== 0) return;
  readCaptureGrants().then((grants) => {
    const grant = grants[String(details.tabId)];
    if (!grant || grant.cleared || !grant.url || details.url === grant.url) return;
    grants[String(details.tabId)] = { url: details.url, at: grant.at, cleared: 'navigation' };
    return chrome.storage.session.set({ captureGrants: grants });
  }).catch(() => {});
}

chrome.webNavigation.onCommitted.addListener(expireCaptureGrant);

async function captureFailure(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (error) {
    return unavailable('The tab closed before a screenshot could be taken.');
  }
  const blocked = ASG.unsupportedReason(tab.url || '');
  if (!tab.url || blocked) {
    const reason = blocked === 'ignore'
      ? 'This browser page cannot be captured.'
      : (blocked || 'This page cannot be captured.');
    return unavailable(reason);
  }
  if (!(await hasOriginPermission(tab.url))) {
    return unavailable(`Site access for ${ASG.originOf(tab.url)} is missing or was revoked. Approve that origin from the recorder, then run again.`);
  }
  const grant = (await readCaptureGrants())[String(tabId)];
  try {
    await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } catch (error) {
    return unavailable(`The tab could not be brought to the front. ${error.message || 'It may be discarded or closed.'}`);
  }
  try {
    await delay(200);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 60 });
    if (!isCapturedJpeg(dataUrl)) return unavailable('Chrome did not return a JPEG image.');
    if (dataUrl.length > 900000) return unavailable('Chrome returned an image, but it is too large to store.');
    return { screenshot: dataUrl, screenshotError: null };
  } catch (error) {
    const message = error.message || 'Chrome did not allow the capture.';
    if (/all_urls|activeTab/i.test(message)) {
      const why = grant && grant.cleared === 'navigation'
        ? 'The page navigated after the extension icon was clicked, which clears Chrome\'s capture permission for that tab. Click the icon again on this tab and rerun before the page navigates.'
        : grant
          ? 'The extension icon was used on this tab, but Chrome did not keep the capture permission. Click the icon again and rerun before the page navigates.'
          : 'Click the extension icon while this tab is active, then run the test again. Chrome grants capture for that tab after the click and clears it when the page navigates.';
      return unavailable(`${why} Chrome reported: ${message}`);
    }
    return unavailable(message);
  }
}

async function persistActive() {
  try {
    await chrome.storage.local.set({ activeRun });
  } catch (error) {
    activeRun = {
      ...activeRun,
      results: (activeRun.results || []).map((result) => (result.screenshot
        ? { ...result, screenshot: null, screenshotError: 'Screenshot omitted because extension storage is full.' }
        : result)),
    };
    await chrome.storage.local.set({ activeRun });
  }
}

async function archiveRun() {
  const runs = await getRuns();
  runs.unshift(activeRun);
  await chrome.storage.local.set({ runs: runs.slice(0, 30), activeRun });
}

async function runLoop(steps, tabId, params, files) {
  const settings = await getSettings();
  try {
    const executed = await ASG.executeSequence(steps, {
      execute(step, timeoutMs) {
        const limit = step.type === 'navigate' ? (settings.navigationTimeoutMs || timeoutMs) : timeoutMs;
        return executeStepOnTab(tabId, step, limit, params, files);
      },
    }, {
      timeoutMs: settings.stepTimeoutMs || 10000,
      shouldStop: () => stopRequested,
      onResult: async (result) => {
        if (result.status === 'failed') {
          const shot = await captureFailure(tabId);
          result.screenshot = shot.screenshot;
          result.screenshotError = shot.screenshotError;
        }
        activeRun = { ...activeRun, results: [...(activeRun.results || []), result] };
        await persistActive();
        await updateBadge();
      },
    });
    activeRun = {
      ...activeRun,
      status: executed.status,
      finishedAt: Date.now(),
      results: executed.results,
      error: null,
    };
  } catch (error) {
    activeRun = {
      ...activeRun,
      status: 'failed',
      finishedAt: Date.now(),
      error: error.message || 'Execution failed',
    };
  }
  await archiveRun();
  await updateBadge();
}

async function migrateLegacy() {
  const data = await chrome.storage.local.get(['recordedActions', 'recordedApiCalls', 'legacyImported']);
  if (data.legacyImported) return;
  const actions = Array.isArray(data.recordedActions) ? data.recordedActions : [];
  const apiCalls = Array.isArray(data.recordedApiCalls) ? data.recordedApiCalls : [];
  if (actions.length || apiCalls.length) {
    const steps = [];
    actions.forEach((action, index) => {
      if (!action || typeof action !== 'object') return;
      const step = { ...action, id: action.id || ASG.createId() };
      const hint = `${(step.selector && step.selector.value) || ''} ${(step.selector && step.selector.strategy) || ''}`;
      if (step.type === 'input' && /(pass(word|wd)?|secret|token|api[_-]?key)/i.test(hint)) {
        step.secret = true;
        step.paramName = 'password';
        delete step.value;
      }
      try {
        steps.push(ASG.sanitizeStep(step, index));
      } catch (error) {
        // Drop steps the current schema cannot represent.
      }
    });
    const tests = await getTests();
    if (steps.length || apiCalls.length) {
      tests.unshift({
        id: ASG.createId(),
        name: 'Imported recording',
        source: 'recorded',
        origin: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        steps,
        apiCalls: apiCalls.slice(0, 100).map((call) => ASG.redactApiCall(call)),
        warning: 'Imported from an older always-on recording. Raw legacy storage was deleted. Review every step.',
      });
      await chrome.storage.local.set({ tests });
    }
  }
  await chrome.storage.local.remove(['recordedActions', 'recordedApiCalls']);
  await chrome.storage.local.set({ legacyImported: true });
}

async function loadState() {
  const data = await chrome.storage.local.get(['session', 'activeRun']);
  session = data.session || null;
  activeRun = data.activeRun || null;
  if (activeRun && activeRun.status === 'running') {
    activeRun = {
      ...activeRun,
      status: 'interrupted',
      finishedAt: Date.now(),
      error: 'Execution stopped because the extension service worker restarted. This is not a pass.',
    };
    const runs = await getRuns();
    runs.unshift(activeRun);
    await chrome.storage.local.set({ activeRun, runs: runs.slice(0, 30) });
  }
  await migrateLegacy();
  if (session && (session.status === 'recording' || session.status === 'paused')) {
    try {
      await ensureRegisteredScripts(session);
    } catch (error) {
      session = {
        ...session,
        status: 'paused',
        warnings: [...(session.warnings || []), `Recording paused after reload: ${error.message}`].slice(-20),
      };
      await chrome.storage.local.set({ session });
    }
  } else {
    await removeManagedScripts().catch(() => {});
  }
  await updateBadge();
}

function onNavigation(details) {
  if (!details || details.frameId !== 0 || !session || session.status !== 'recording') return;
  withLock(async () => {
    const next = ASG.reduceEvent(session, { kind: 'navigate', url: details.url, tabId: details.tabId });
    if (next !== session) await saveSession(next);
  }).catch((error) => console.error('navigation record failed', error));
}

chrome.webNavigation.onCommitted.addListener(onNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(onNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(onNavigation);

chrome.tabs.onRemoved.addListener((tabId) => {
  readCaptureGrants().then((grants) => {
    if (!grants[String(tabId)]) return;
    delete grants[String(tabId)];
    return chrome.storage.session.set({ captureGrants: grants });
  }).catch(() => {});
  if (session && session.tabId === tabId && (session.status === 'recording' || session.status === 'paused')) {
    withLock(async () => {
      const paused = ASG.reduceEvent(session, { kind: 'status', status: 'paused' });
      const warnings = [...(paused.warnings || [])];
      if (!warnings.includes('Recording paused because the selected tab closed.')) {
        warnings.push('Recording paused because the selected tab closed.');
      }
      await saveSession({ ...paused, warnings });
    }).catch((error) => console.error(error));
  }
  if (activeRun && activeRun.status === 'running' && activeRun.tabId === tabId) stopRequested = true;
});

async function beginRecording(message) {
  const tab = await chrome.tabs.get(message.tabId);
  const reason = ASG.unsupportedReason(tab.url || '');
  if (!tab.url || (reason && reason !== 'ignore')) throw new Error(reason || 'Open an http or https page before recording.');
  if (!(await hasOriginPermission(tab.url))) throw new Error(`Permission was not granted for ${ASG.originOf(tab.url)}.`);
  if (session && session.status === 'recording') throw new Error('A recording is already running. Stop it before starting another.');
  if (message.downloadCapture && ASG.downloadsEnabled === false) throw new Error('Download validation is not included in this store build.');
  if (message.downloadCapture && !await chrome.permissions.contains({ permissions: ['downloads'] })) throw new Error('Download permission denied.');
  const previous = session;
  const next = ASG.createSession({
    tabId: tab.id,
    origin: ASG.originOf(tab.url),
    url: tab.url,
    networkCapture: !!message.networkCapture,
  });
  next.downloadCapture = !!message.downloadCapture;
  try {
    await ensureRegisteredScripts(next);
    await injectNow(tab.id, next.networkCapture);
    const alive = await ping(tab.id);
    if (!alive) throw new Error(`The recorder did not respond on ${next.origin}. Start again on that tab.`);
    await saveSession(next);
    await broadcastState();
  } catch (error) {
    await removeManagedScripts().catch(() => {});
    await saveSession(previous);
    if (previous && (previous.status === 'recording' || previous.status === 'paused')) {
      await ensureRegisteredScripts(previous).catch(() => {});
    }
    const detail = (error && error.message) || 'Could not start recording on this page.';
    throw new Error(detail.includes('Duplicate script ID')
      ? `Recording did not start on ${next.origin}. A recorder script was already registered. Start again.`
      : `Recording did not start on ${next.origin}. ${detail}`);
  }
  return { ok: true, session };
}

async function handleMessage(message, sender) {
  await ready;
  if (!message || typeof message.type !== 'string') return { ok: false, message: 'Unknown message' };

  if (message.type === 'recorder:hello') {
    const tabId = sender.tab && sender.tab.id;
    const url = sender.tab && sender.tab.url;
    const sameTab = !!(session && tabId === session.tabId && url && ASG.originOf(url) === session.origin);
    return {
      ok: true,
      recording: sameTab && session.status === 'recording',
      downloads: sameTab && !!session.downloadCapture && session.status === 'recording',
      network: sameTab && session.networkCapture && session.status === 'recording',
      origin: session ? session.origin : '',
      status: session ? session.status : 'idle',
    };
  }

  if (message.type === 'recorder:event' || message.type === 'recorder:api') {
    const tabId = sender.tab && sender.tab.id;
    await withLock(async () => {
      if (!session || session.status !== 'recording' || tabId !== session.tabId) return;
      const url = sender.tab && sender.tab.url;
      if (!url || ASG.originOf(url) !== session.origin) return;
      const event = message.type === 'recorder:api'
        ? { kind: 'api', call: message.call }
        : { kind: 'ui', step: message.step };
      const next = ASG.reduceEvent(session, event);
      if (next !== session) await saveSession(next);
    });
    return { ok: true };
  }

  if (message.type === 'recorder:download') {
    if (!session || session.status !== 'recording' || !session.downloadCapture || !sender.tab || sender.tab.id !== session.tabId || ASG.originOf(sender.tab.url) !== session.origin) throw new Error('Download recording is not enabled for this tab');
    const step = ASG.sanitizeStep(message.step, session.steps.length);
    if (step.type !== 'download') throw new Error('Expected download action');
    step.unresolved = true;
    step.warning = 'Download observation pending. If interrupted, record this link again before running.';
    const sourceSession = session.id;
    await withLock(async () => { await saveSession(ASG.reduceEvent(session, { kind: 'ui', step })); });
    const stepId = step.id;
    let result;
    try { result = await executeLinkedDownload(sender.tab.id, step, 20000, false); }
    catch (error) {
      await withLock(async () => {
        if (session && session.id === sourceSession) await saveSession({ ...session, steps: session.steps.map(s => s.id === stepId ? { ...s, unresolved: true, warning: error.message.slice(0, 500) } : s) });
      });
      throw error;
    }
    await withLock(async () => {
      if (!session || session.id !== sourceSession) return;
      const observed = result.download;
      const steps = session.steps.map(s => s.id === stepId ? { ...s, unresolved: false, warning: '', download: ASG.sanitizeDownload({ filename: observed.filename, extension: observed.filename.includes('.') ? observed.filename.split('.').pop() : '', mime: '', minBytes: observed.bytes > 0 ? 1 : 0 }) } : s);
      await saveSession({ ...session, steps });
    });
    return { ok: true };
  }

  if (message.type === 'app:get') {
    return {
      ok: true,
      session,
      tests: await getTests(),
      runs: await getRuns(),
      activeRun,
      settings: await getSettings(),
    };
  }

  if (message.type === 'session:start') {
    if (startInFlight) throw new Error('A recording is already starting.');
    startInFlight = true;
    try {
      return await beginRecording(message);
    } finally {
      startInFlight = false;
    }
  }

  if (message.type === 'session:load') {
    const test = (await getTests()).find((item) => item.id === message.id);
    if (!test) throw new Error('Saved test not found.');
    if (session && session.status === 'recording') throw new Error('Stop the current recording before loading a saved test.');
    await removeManagedScripts().catch(() => {});
    await saveSession({
      id: ASG.createId(),
      status: 'stopped',
      tabId: null,
      origin: test.origin || '',
      networkCapture: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      warnings: test.proposed ? ['This draft came from an AI proposal. Selectors are unverified until you run the test.'] : [],
      steps: ASG.sanitizeSteps(test.steps || []),
      apiCalls: test.apiCalls || [],
      loadedFrom: test.id,
    });
    return { ok: true, session };
  }

  if (message.type === 'session:pause' || message.type === 'session:resume' || message.type === 'session:stop') {
    if (!session) throw new Error('There is no recording session.');
    const status = message.type === 'session:pause' ? 'paused' : message.type === 'session:resume' ? 'recording' : 'stopped';
    if (status === 'recording') {
      const tab = await chrome.tabs.get(session.tabId);
      if (ASG.originOf(tab.url || '') !== session.origin) {
        throw new Error(`The selected tab is no longer on ${session.origin}.`);
      }
      await ensureRegisteredScripts(session);
    }
    await withLock(async () => {
      await saveSession(ASG.reduceEvent(session, { kind: 'status', status }));
    });
    if (status === 'stopped') await removeManagedScripts().catch(() => {});
    await broadcastState();
    return { ok: true, session };
  }

  if (message.type === 'session:discard') {
    await removeManagedScripts().catch(() => {});
    await saveSession(null);
    return { ok: true, session: null };
  }

  if (message.type === 'steps:update') {
    if (!session) throw new Error('There is no draft to edit.');
    const steps = ASG.sanitizeSteps(message.steps);
    await withLock(async () => {
      await saveSession({ ...session, steps, updatedAt: Date.now() });
    });
    return { ok: true, session };
  }

  if (message.type === 'tests:save') {
    if (!session || !session.steps || !session.steps.length) throw new Error('Nothing to save.');
    const test = {
      id: ASG.createId(),
      name: String(message.name || 'Untitled test').trim().slice(0, 120) || 'Untitled test',
      source: 'recorded',
      origin: session.origin,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      steps: ASG.sanitizeSteps(session.steps),
      apiCalls: (session.apiCalls || []).map((call) => ASG.redactApiCall(call)),
    };
    const tests = await getTests();
    tests.unshift(test);
    await chrome.storage.local.set({ tests });
    return { ok: true, test };
  }

  if (message.type === 'tests:create') {
    const body = message.test || {};
    const test = {
      id: ASG.createId(),
      name: String(body.name || 'Untitled test').trim().slice(0, 120) || 'Untitled test',
      source: body.source === 'ai' ? 'ai' : 'recorded',
      origin: String(body.origin || ''),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      proposed: body.source === 'ai',
      planner: body.planner === 'live' ? 'live' : 'mock',
      planKey: typeof body.planKey === 'string' ? body.planKey.slice(0, 40) : '',
      steps: ASG.sanitizeSteps(body.steps || []),
      apiCalls: [],
    };
    const block = ASG.approvalBlock(test.steps, 'approval');
    if (block) throw new Error(block);
    const tests = await getTests();
    tests.unshift(test);
    await chrome.storage.local.set({ tests });
    return { ok: true, test };
  }

  if (message.type === 'tests:rename') {
    const tests = await getTests();
    const test = tests.find((item) => item.id === message.id);
    if (!test) throw new Error('Saved test not found.');
    test.name = String(message.name || test.name).trim().slice(0, 120) || test.name;
    test.updatedAt = Date.now();
    await chrome.storage.local.set({ tests });
    return { ok: true, test };
  }

  if (message.type === 'tests:duplicate') {
    const tests = await getTests();
    const test = tests.find((item) => item.id === message.id);
    const copy = ASG.duplicateTest(test, () => ASG.createId());
    tests.unshift(copy);
    await chrome.storage.local.set({ tests });
    return { ok: true, test: copy };
  }

  if (message.type === 'tests:delete') {
    const tests = (await getTests()).filter((item) => item.id !== message.id);
    await chrome.storage.local.set({ tests });
    return { ok: true };
  }

  if (message.type === 'tests:update') {
    const tests = await getTests();
    const test = tests.find((item) => item.id === message.id);
    if (!test) throw new Error('Saved test not found.');
    test.steps = ASG.sanitizeSteps(message.steps);
    test.updatedAt = Date.now();
    await chrome.storage.local.set({ tests });
    return { ok: true, test };
  }

  if (message.type === 'run:start') {
    if (activeRun && activeRun.status === 'running') throw new Error('A test is already running.');
    let test;
    if (message.draft) {
      if (!session || !session.steps || !session.steps.length) throw new Error('There is no draft to run.');
      test = { id: 'draft', name: 'Draft recording', source: 'recorded', origin: session.origin, steps: session.steps };
    } else {
      test = (await getTests()).find((item) => item.id === message.testId);
      if (!test) throw new Error('Saved test not found.');
    }
    const steps = ASG.sanitizeSteps(test.steps);
    if (!steps.length) throw new Error('This test has no steps.');
    const block = ASG.approvalBlock(steps, 'execution');
    if (block) throw new Error(block);
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {};
    const missing = ASG.missingSecretParams(steps, params);
    if (missing.length) throw new Error(ASG.missingSecretMessage(missing));
    const files = runtimeFiles(message.files);
    const missingFiles = ASG.missingFileParams(steps, files);
    if (missingFiles.length) throw new Error(ASG.missingFileMessage(missingFiles));
    await chrome.tabs.get(message.tabId);
    stopRequested = false;
    activeRun = {
      id: ASG.createId(),
      testId: test.id,
      testName: test.name,
      source: test.source || 'recorded',
      proposed: !!test.proposed,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      tabId: message.tabId,
      paramNames: ASG.listSecretParams(steps),
      fileParams: ASG.listFileParams(steps),
      results: [],
      error: null,
    };
    await persistActive();
    await updateBadge();
    runLoop(steps, message.tabId, params, files).catch((error) => console.error('run failed', error));
    return { ok: true, run: { ...activeRun, results: [] } };
  }

  if (message.type === 'run:stop') {
    stopRequested = true;
    if (activeRun && activeRun.tabId != null) {
      chrome.tabs.sendMessage(activeRun.tabId, { type: 'cancel-execution' }).catch(() => {});
    }
    return { ok: true };
  }

  if (message.type === 'settings:set') {
    const current = await getSettings();
    const requested = message.settings || {};
    if (ASG.storeBuild && requested.aiMode === 'live') {
      return { ok: false, message: 'Live AI is not included in this package. Proposals stay on this computer.' };
    }
    const next = {
      ...current,
      stepTimeoutMs: clampTimeout(requested.stepTimeoutMs, current.stepTimeoutMs),
      navigationTimeoutMs: clampTimeout(requested.navigationTimeoutMs, current.navigationTimeoutMs),
    };
    if (ASG.storeBuild) next.aiMode = 'mock';
    else if (Object.prototype.hasOwnProperty.call(requested, 'aiMode')) {
      next.aiMode = requested.aiMode === 'live' ? 'live' : 'mock';
      next.aiProxyUrl = String(requested.aiProxyUrl || '').trim().slice(0, 500);
      next.aiProxyToken = String(requested.aiProxyToken || '');
    }
    await chrome.storage.local.set({ settings: next });
    return { ok: true, settings: { ...next, aiProxyToken: next.aiProxyToken ? 'stored' : '' } };
  }

  if (message.type === 'ai:plan') {
    const settings = await getSettings();
    const mode = message.mode || settings.aiMode || 'mock';
    const evidence = await pageEvidence(message.tabId);
    const context = {
      origin: message.origin || '',
      pageUrl: (evidence && evidence.pageUrl) || message.origin || '',
      evidence,
    };
    const planKey = ASG.planCacheKey(message.prompt, evidence);
    if (ASG.storeBuild && mode === 'live') {
      return { ok: false, message: 'Live AI is not included in this package. Proposals stay on this computer.' };
    }
    if (mode !== 'live') {
      return { ok: true, mode: 'mock', planKey, plan: ASG.mockPlan(message.prompt, context) };
    }
    const reused = await reusedLivePlan(message.prompt, planKey);
    if (reused) return { ok: true, mode: 'live', planKey, reused: true, plan: reused };
    if (!settings.aiProxyUrl) {
      return { ok: false, message: 'No AI proxy is configured. Use mock mode, or save a proxy URL in Settings.' };
    }
    const live = await requestLivePlan(message.prompt, context.pageUrl, evidence, settings);
    return {
      ok: true,
      mode: 'live',
      planKey,
      usage: live.usage || null,
      plan: ASG.bindPlan(ASG.groundPlan(live.plan, evidence), evidence),
    };
  }

  if (message.type === 'ai:rebind') {
    const evidence = await pageEvidence(message.tabId);
    if (!evidence) throw new Error('Open the page in the selected tab before revalidating.');
    const steps = ASG.sanitizeSteps(message.steps || []);
    if (!steps.length) throw new Error('There are no steps to revalidate.');
    const plan = ASG.bindPlan({
      title: 'Revalidate',
      summary: '',
      source: 'mock',
      cases: [{ name: 'Current', steps }],
    }, evidence);
    return { ok: true, steps: plan.cases[0].steps };
  }

  return { ok: false, message: 'Unknown message' };
}

function clampTimeout(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1000, Math.min(120000, Math.round(number)));
}

async function pageEvidence(tabId) {
  if (tabId == null) return null;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (error) {
    return null;
  }
  const reason = ASG.unsupportedReason(tab.url || '');
  if (!tab.url || (reason && reason !== 'ignore')) return null;
  if (!(await hasOriginPermission(tab.url))) return null;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/selectors.js', 'lib/ai.js'],
    });
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const api = globalThis.ASG;
        return api && api.collectPageEvidence ? api.collectPageEvidence() : null;
      },
    });
    const result = injected && injected.result;
    if (!result || !Array.isArray(result.items)) return null;
    const summary = ASG.compactSummary({ ...result, pageUrl: result.pageUrl || tab.url });
    return summary;
  } catch (error) {
    return null;
  }
}

async function reusedLivePlan(prompt, planKey) {
  const matches = (await getTests()).filter((test) => test && test.planner === 'live' && test.planKey === planKey && test.source === 'ai');
  if (!matches.length) return null;
  try {
    return ASG.validatePlan({
      title: String(prompt || 'Approved plan').slice(0, 80),
      summary: 'Reused the approved plan for this page and request. No provider call was made.',
      source: 'live',
      cases: matches.slice(0, 8).map((test) => ({ name: test.name, steps: test.steps || [] })),
    });
  } catch (error) {
    return null;
  }
}

async function requestLivePlan(prompt, origin, evidence, settings) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (settings.aiProxyToken) headers.authorization = `Bearer ${settings.aiProxyToken}`;
    const response = await fetch(settings.aiProxyUrl, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        prompt: String(prompt || '').slice(0, 2000),
        targetOrigin: origin || '',
        summary: evidence && ASG.providerSummary ? ASG.providerSummary(evidence) : { purpose: '', items: [], messages: [] },
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body && typeof body.error === 'string' ? body.error.slice(0, 200) : '';
      if (response.status === 401) throw new Error('The proxy rejected the access token. Check the proxy token in Settings.');
      if (response.status === 429) throw new Error('The proxy rate limit was reached. Wait a minute and try again.');
      throw new Error(detail || `AI proxy returned HTTP ${response.status}`);
    }
    return {
      plan: ASG.validatePlan(ASG.scrubPlan({ ...(body.plan || body), source: 'live' })),
      usage: body.usage || null,
    };
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('AI proxy timed out after 20 seconds.');
    throw new Error(error.message || 'AI proxy request failed.');
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onConnect.addListener(() => {
  // An open controller port keeps the service worker alive during a run.
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse).catch((error) => {
    sendResponse({ ok: false, message: error.message || 'Request failed' });
  });
  return true;
});

chrome.action.onClicked.addListener(async (tab) => {
  await noteCaptureGrant(tab).catch(() => {});
  const url = chrome.runtime.getURL('popup.html');
  const existing = await chrome.tabs.query({ url });
  if (existing[0]) {
    await chrome.windows.update(existing[0].windowId, { focused: true });
    await chrome.tabs.update(existing[0].id, { active: true });
    return;
  }
  await chrome.windows.create({ url, type: 'popup', width: 1120, height: 800, focused: true });
});

ready = loadState().catch((error) => console.error('startup failed', error));
