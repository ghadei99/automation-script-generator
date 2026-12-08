let downloadCaptureRequested = false;
const views = ['home', 'recorder', 'steps', 'library', 'run', 'results', 'export', 'ai', 'settings'];
let view = 'home';
let model = { session: null, tests: [], runs: [], activeRun: null, settings: defaultSettings() };
let targetTab = null;
let errorText = '';
let selectedStep = 0;
let selectedTestId = '';
let selectedRunId = '';
let exportFramework = 'playwright';
const runtimeSecrets = new Map();
const runtimeFiles = new Map();
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
let includeEvidence = false;
let libraryQuery = '';
let librarySource = 'all';
let aiPlan = null;
let aiPromptDraft = null;
let dirty = false;
const defaultPrompt = 'Test the login form, verify invalid credentials show an error, then test a successful login.';

function defaultSettings() {
  return {
    stepTimeoutMs: 10000,
    navigationTimeoutMs: 20000,
    aiMode: 'mock',
    aiProxyUrl: '',
    aiProxyToken: '',
  };
}

function h(tag, attrs) {
  const node = document.createElement(tag);
  const children = Array.from(arguments).slice(2);
  Object.entries(attrs || {}).forEach(([key, value]) => {
    if (value == null || value === false) return;
    if (key === 'disabled') {
      node.disabled = !!value;
      return;
    }
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = !!value;
    else node.setAttribute(key, value === true ? '' : value);
  });
  children.flat().forEach((child) => {
    if (child == null || child === false) return;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  });
  return node;
}

function statusOf() {
  if (model.activeRun && model.activeRun.status === 'running') return ['running', 'Running'];
  if (model.session && model.session.status === 'recording') return ['recording', 'Recording'];
  if (model.session && model.session.status === 'paused') return ['paused', 'Paused'];
  if (model.activeRun && model.activeRun.status) return [model.activeRun.status, model.activeRun.status];
  if (model.session && model.session.status === 'stopped') return ['stopped', 'Stopped'];
  return ['idle', 'Idle'];
}

function updateChrome() {
  const [kind, label] = statusOf();
  const pill = document.getElementById('statusPill');
  pill.className = `pill ${kind}`;
  pill.textContent = label;
  const target = document.getElementById('targetLabel');
  if (!targetTab) target.textContent = 'No browser tab is available.';
  else target.textContent = targetTab.url || 'Blank tab';
  document.querySelectorAll('#nav button').forEach((button) => {
    const active = button.dataset.view === view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  const bar = document.getElementById('errorBar');
  bar.hidden = !errorText;
  bar.textContent = errorText;
}

function selectorText(selector) {
  if (!selector) return 'no selector';
  if (selector.strategy === 'role' && selector.name) return `${selector.value} "${selector.name}"`;
  if (selector.strategy === 'testid') return `${selector.attr || 'data-testid'}=${selector.value}`;
  return selector.value || selector.uniqueCss || selector.strategy;
}

const STEP_ICONS = {
  navigate: '→',
  click: '●',
  dblclick: '●●',
  input: 'T',
  select: '▾',
  checkbox: '☑',
  radio: '◉',
  submit: '↵',
  upload: '⬆',
  wait: '…',
  assertVisible: '✓',
  assertExists: '✓',
  assertText: '✓',
  assertUrl: '✓',
};

function stepIcon(type) {
  return STEP_ICONS[type] || '·';
}

function humanTarget(step) {
  const selector = step.selector || {};
  if (selector.strategy === 'role' && selector.name) return selector.name;
  if (['testid', 'id', 'name', 'text', 'ariaLabel', 'label', 'placeholder'].includes(selector.strategy) && selector.value) {
    return selector.value;
  }
  if (step.textSnapshot) return step.textSnapshot;
  return 'element';
}

function stepTitle(step) {
  const target = humanTarget(step);
  switch (step.type) {
    case 'navigate': return `Open ${step.url || ''}`.trim();
    case 'click': return `Click ${target}`;
    case 'dblclick': return `Double-click ${target}`;
    case 'input': return step.secret ? `Enter {{${step.paramName || 'secret'}}}` : `Enter "${step.value || ''}"`;
    case 'select': return `Choose "${step.value || ''}"`;
    case 'checkbox': return `${step.checked ? 'Check' : 'Uncheck'} ${target}`;
    case 'radio': return `Choose ${target}`;
    case 'submit': return `Submit ${target}`;
    case 'download': return `Download and validate ${step.download && step.download.filename || target}`;
    case 'upload': return `Choose file {{${step.paramName || 'file'}}}`;
    case 'wait': return `Wait for ${target}`;
    case 'assertVisible': return `Visible ${target}`;
    case 'assertExists': return `Exists ${target}`;
    case 'assertText': return `Assert "${step.expected || ''}"`;
    case 'assertUrl': return `URL ${step.expected || step.url || ''}`;
    default: return step.type || 'Step';
  }
}

function reliabilityLabel(tier) {
  if (tier === 'verified-contract') return 'Verified test contract or semantic locator';
  if (tier === 'verified-attribute') return 'Verified stable attribute';
  if (tier === 'verified-scoped') return 'Verified scoped selector';
  if (tier === 'structural') return 'Structural fallback';
  return 'Recorded locator';
}

function locatorStatus(candidate) {
  if (!candidate) return 'Not verified';
  if (candidate.tier === 'structural') return 'Fragile fallback';
  if (candidate.unique === false) return 'Not unique';
  if (candidate.unique === true) return 'Verified unique';
  return 'Not rechecked';
}

function locatorDetail(selector) {
  if (!selector) return 'This step has no element locator.';
  const lines = [
    `Strategy: ${selector.strategy || 'css'}`,
    `Value: ${selector.value || ''}`,
  ];
  if (selector.name) lines.push(`Name: ${selector.name}`);
  if (selector.attr) lines.push(`Attribute: ${selector.attr}`);
  lines.push(`CSS: ${selector.uniqueCss || selector.value || ''}`);
  lines.push(`Verification: ${selector.verified || 'recorded'}`);
  lines.push(`Reliability: ${reliabilityLabel(selector.tier)}${Number.isFinite(selector.rank) ? ` (rank ${selector.rank})` : ''}. ${selector.explanation || ''}`.trim());
  lines.push(`Status: ${selector.fragile ? 'Fragile fallback' : locatorStatus({ tier: selector.tier, unique: !selector.ambiguous && !selector.fragile })}`);
  if (selector.warning) lines.push(selector.warning);
  if (selector.fragile) lines.push('Structural CSS is a fallback. Prefer a stable locator before relying on this step.');
  return lines.join('\n');
}

function sameCandidate(selector, candidate) {
  if (!selector || !candidate) return false;
  return selector.strategy === candidate.strategy
    && String(selector.value || '') === String(candidate.value || '')
    && String(selector.name || '') === String(candidate.name || '')
    && String(selector.attr || '') === String(candidate.attr || '');
}

function stepSummary(step) {
  switch (step.type) {
    case 'navigate': return `Navigate ${step.url || ''}`;
    case 'click': return `Click ${selectorText(step.selector)}`;
    case 'dblclick': return `Double-click ${selectorText(step.selector)}`;
    case 'input': return step.secret ? `Enter secret {{${step.paramName}}} into ${selectorText(step.selector)}` : `Enter "${step.value || ''}" into ${selectorText(step.selector)}`;
    case 'select': return `Choose "${step.value || ''}" in ${selectorText(step.selector)}`;
    case 'checkbox': return `Set ${selectorText(step.selector)} ${step.checked ? 'checked' : 'unchecked'}`;
    case 'radio': return `Select radio ${selectorText(step.selector)}`;
    case 'submit': return `Submit ${selectorText(step.selector)}`;
    case 'upload': return `Set {{${step.paramName || 'file'}}} on ${selectorText(step.selector)}${step.fileName ? ` (recorded name ${step.fileName})` : ''}`;
    case 'wait': return `Wait for ${selectorText(step.selector)}`;
    case 'assertVisible': return `Assert visible ${selectorText(step.selector)}`;
    case 'assertExists': return `Assert exists ${selectorText(step.selector)}`;
    case 'assertText': return `Assert text ${step.match === 'partial' ? 'contains' : 'equals'} "${step.expected || ''}" on ${selectorText(step.selector)}`;
    case 'assertUrl': return `Assert URL ${step.match === 'partial' ? 'contains' : 'equals'} "${step.expected || step.url || ''}"`;
    default: return step.type;
  }
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response || response.ok === false) throw new Error((response && response.message) || 'Request failed');
  return response;
}

async function reload() {
  const response = await send({ type: 'app:get' });
  model = {
    session: response.session,
    tests: response.tests || [],
    runs: response.runs || [],
    activeRun: response.activeRun,
    settings: { ...defaultSettings(), ...(response.settings || {}) },
  };
  if (!selectedTestId && model.tests[0]) selectedTestId = model.tests[0].id;
  if (!selectedRunId && model.runs[0]) selectedRunId = model.runs[0].id;
  if (model.session && selectedStep >= model.session.steps.length) selectedStep = Math.max(0, model.session.steps.length - 1);
}

async function refreshTarget() {
  let next = null;
  try {
    const win = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] });
    next = ((win && win.tabs) || []).find((tab) => tab.active) || null;
  } catch (error) {
    next = null;
  }
  const previousId = targetTab && targetTab.id;
  const previousUrl = targetTab && targetTab.url;
  targetTab = next;
  const changed = (next && next.id) !== previousId || (next && next.url) !== previousUrl;
  if (changed && view === 'recorder' && !dirty) {
    render();
    return;
  }
  const label = document.getElementById('targetLabel');
  if (label && !dirty) {
    label.textContent = targetTab ? (targetTab.url || 'Blank tab') : 'No browser tab is available.';
  }
}

function rememberRuntimeSecrets() {
  document.querySelectorAll('input[data-param]').forEach((input) => {
    if (input.dataset.param) runtimeSecrets.set(input.dataset.param, input.value);
  });
}

function render() {
  rememberRuntimeSecrets();
  updateChrome();
  const main = document.getElementById('main');
  main.replaceChildren();
  const builders = {
    home: renderHome,
    recorder: renderRecorder,
    steps: renderSteps,
    library: renderLibrary,
    run: renderRun,
    results: renderResults,
    export: renderExport,
    ai: renderAi,
    settings: renderSettings,
  };
  main.append((builders[view] || renderRecorder)());
}

function showView(next) {
  const active = document.activeElement;
  const main = document.getElementById('main');
  if (active && main && main.contains(active) && active.matches && active.matches('input, textarea, select')) {
    active.dispatchEvent(new Event('change', { bubbles: true }));
  }
  view = next;
  errorText = '';
  render();
}

function recordingLabel(status) {
  if (status === 'recording') return 'Recording';
  if (status === 'paused') return 'Paused';
  if (status === 'stopped') return 'Stopped';
  return 'Idle';
}

function renderHome() {
  const stats = ASG.dashboardStats(model.tests, model.runs, model.session);
  const latest = stats.latest;
  const recording = model.session && model.session.status === 'recording';
  const section = h('section', {},
    h('h2', {}, 'Home'),
    h('p', { class: 'muted' }, 'Counts come from tests and runs saved in this browser.'),
    h('div', { class: 'metrics' },
      metric('Saved tests', String(stats.savedTests)),
      metric('Recent executions', String(stats.executions)),
      metric('Passed', String(stats.passed), 'passed'),
      metric('Failed', String(stats.failed), 'failed')
    ),
    h('div', { class: 'card stack' },
      h('strong', {}, 'Latest execution'),
      latest
        ? h('div', { class: 'row' }, h('span', { class: `pill ${latest.status}` }, latest.status), h('span', { class: 'wrap' }, latest.testName))
        : h('div', { class: 'muted' }, 'No executions yet.')
    ),
    h('div', { class: 'card row' },
      h('strong', {}, 'Recording'),
      h('span', { class: `pill ${stats.recording}` }, recordingLabel(stats.recording))
    ),
    h('div', { class: 'row' },
      h('button', { class: 'primary', disabled: recording, onclick: startRecording }, 'Start Recording'),
      h('button', { onclick: () => showView('library') }, 'Open Test Library'),
      h('button', { onclick: () => showView('run') }, 'Run a saved test'),
      h('button', { onclick: () => showView('results') }, 'View Results')
    )
  );
  return section;
}

function metric(label, value, tone) {
  return h('div', { class: 'metric' },
    h('span', { class: tone ? `metric-value ${tone}` : 'metric-value' }, value),
    h('span', { class: 'muted' }, label)
  );
}

function renderLibrary() {
  const section = h('section', {},
    h('h2', {}, 'Test library'),
    h('div', { class: 'row' },
      h('input', {
        id: 'librarySearch',
        type: 'search',
        value: libraryQuery,
        placeholder: 'Search by test name',
        'aria-label': 'Search tests by name',
        oninput: (event) => {
          libraryQuery = event.target.value;
          fillLibrary(document.getElementById('libraryList'));
        },
      }),
      h('select', {
        id: 'libraryFilter',
        'aria-label': 'Filter tests',
        onchange: (event) => {
          librarySource = event.target.value;
          fillLibrary(document.getElementById('libraryList'));
        },
      },
      h('option', { value: 'all', selected: librarySource === 'all' }, 'All tests'),
      h('option', { value: 'recorded', selected: librarySource === 'recorded' }, 'Recorded'),
      h('option', { value: 'ai', selected: librarySource === 'ai' }, 'AI-created'))
    )
  );
  const list = h('div', { id: 'libraryList', class: 'stack' });
  section.append(list);
  fillLibrary(list);
  return section;
}

function fillLibrary(list) {
  if (!list) return;
  list.replaceChildren();
  if (!model.tests.length) {
    list.append(h('div', { class: 'card muted' }, 'No saved tests yet. Record a workflow or approve an AI proposal, then save it.'));
    return;
  }
  const visible = ASG.filterTests(model.tests, libraryQuery, librarySource);
  if (!visible.length) {
    list.append(h('div', { class: 'card muted' }, 'No tests match this search.'));
    return;
  }
  visible.forEach((test) => {
    const steps = Array.isArray(test.steps) ? test.steps.length : 0;
    const card = h('article', { class: 'card stack test-card' },
      h('div', { class: 'row' },
        h('strong', { class: 'wrap' }, test.name || 'Untitled test'),
        h('span', { class: test.source === 'ai' ? 'pill paused' : 'pill idle' }, test.source === 'ai' ? 'AI' : 'Recorded')
      ),
      h('div', { class: 'muted' }, `${steps} step${steps === 1 ? '' : 's'}`),
      h('div', { class: 'row' },
        h('input', {
          type: 'text',
          value: test.name || '',
          'data-rename': test.id,
          'aria-label': `Rename ${test.name || 'test'}`,
        }),
        h('button', { onclick: () => renameSavedTest(test.id) }, 'Rename'),
        h('button', { onclick: () => duplicateSavedTest(test.id) }, 'Duplicate'),
        h('button', { class: 'danger', onclick: () => deleteSavedTest(test) }, 'Delete'),
        h('button', { onclick: () => loadTestById(test.id) }, 'Load into editor'),
        h('button', { class: 'primary', onclick: () => openRun(test.id) }, 'Run')
      )
    );
    list.append(card);
  });
}

async function renameSavedTest(id) {
  errorText = '';
  const input = document.querySelector(`[data-rename="${CSS.escape(id)}"]`);
  try {
    await send({ type: 'tests:rename', id, name: input ? input.value : '' });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function duplicateSavedTest(id) {
  errorText = '';
  try {
    const response = await send({ type: 'tests:duplicate', id });
    selectedTestId = response.test.id;
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function deleteSavedTest(test) {
  if (!window.confirm(`Delete "${test.name}"? This does not remove past results.`)) return;
  errorText = '';
  try {
    await send({ type: 'tests:delete', id: test.id });
    if (selectedTestId === test.id) selectedTestId = '';
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function loadTestById(id) {
  errorText = '';
  try {
    await send({ type: 'session:load', id });
    selectedStep = 0;
    selectedTestId = id;
    await reload();
    view = 'steps';
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

function openRun(id) {
  selectedTestId = id;
  showView('run');
}

function renderRecorder() {
  const session = model.session;
  const reason = targetTab && targetTab.url ? ASG.unsupportedReason(targetTab.url) : 'Open an http or https page in a normal browser window.';
  const blocked = !!(reason && reason !== 'ignore');
  const box = h('section', {},
    h('h2', {}, 'Recorder'),
    h('p', { class: 'muted' }, 'Recording starts only when you press Start, and only in the browser tab shown above.'),
    blocked ? h('div', { class: 'card failed' }, reason) : h('div', { class: 'card' }, targetTab ? `Ready to record ${ASG.originOf(targetTab.url) || 'this page'}.` : 'Open a site in Chrome, then come back here.'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', id: 'startButton', disabled: !targetTab || blocked, onclick: startRecording }, 'Start'),
      h('button', { class: 'warn', disabled: !session || session.status !== 'recording', onclick: () => sessionCommand('session:pause') }, 'Pause'),
      h('button', { disabled: !session || session.status !== 'paused', onclick: () => sessionCommand('session:resume') }, 'Resume'),
      h('button', { class: 'danger', disabled: !session || (session.status !== 'recording' && session.status !== 'paused'), onclick: () => sessionCommand('session:stop') }, 'Stop'),
      h('button', { disabled: !session, onclick: discardSession }, 'Discard draft')
    ),
    h('label', { class: 'inline' },
      h('input', {
        type: 'checkbox',
        id: 'networkCapture',
        checked: !!(session && session.networkCapture && (session.status === 'recording' || session.status === 'paused')),
        disabled: session && (session.status === 'recording' || session.status === 'paused'),
      }),
      'Capture API calls for this site (off by default, redacted)'
    )
  );
  box.append(h('label', { class: 'inline' }, h('input', {
    type: 'checkbox', id: 'downloadCapture', checked: session && ['recording', 'paused'].includes(session.status) ? !!session.downloadCapture : downloadCaptureRequested,
    disabled: ASG.downloadsEnabled === false || session && ['recording', 'paused'].includes(session.status),
    onchange: async (event) => {
      downloadCaptureRequested = event.target.checked;
      if (event.target.checked) {
        try { downloadCaptureRequested = await chrome.permissions.request({ permissions: ['downloads'] }); event.target.checked = downloadCaptureRequested; }
        catch (_) { downloadCaptureRequested = false; event.target.checked = false; }
        if (!event.target.checked) { errorText = 'Download permission denied. No downloads will be monitored.'; updateChrome(); }
      }
    },
  }), ASG.downloadsEnabled === false ? 'Download validation is withheld from this store build (permission approval pending verification)' : 'Validate direct download links (opt-in; metadata only)'));
  box.append(h('p', { class: 'muted' }, 'Only direct same-origin links with a download attribute are supported. JS/blob, new-window and multiple-download triggers are unsupported. No global downloads are monitored.'));
  if (session) {
    box.append(h('div', { class: 'card' },
      h('strong', {}, `${session.steps.length} steps`),
      ` on ${session.origin || 'unknown origin'} · ${session.status}`,
      session.networkCapture ? ' · network capture on' : ' · network capture off'
    ));
    (session.warnings || []).forEach((warning) => box.append(h('div', { class: 'card' }, warning)));
  } else {
    box.append(h('div', { class: 'card muted' }, 'No draft yet. Nothing is being recorded.'));
  }
  return box;
}

function releaseStartButton() {
  const button = document.getElementById('startButton');
  if (!button) return;
  delete button.dataset.starting;
  const reason = targetTab && targetTab.url ? ASG.unsupportedReason(targetTab.url) : 'Open an http or https page in a normal browser window.';
  const blocked = reason && reason !== 'ignore';
  button.disabled = !targetTab || !!blocked;
}

async function startRecording() {
  errorText = '';
  const button = document.getElementById('startButton');
  if (button && button.dataset.starting === '1') return;
  if (button) {
    button.disabled = true;
    button.dataset.starting = '1';
  }
  if (!targetTab || !targetTab.url) {
    errorText = 'Open a normal browser tab before recording.';
    releaseStartButton();
    updateChrome();
    return;
  }
  const reason = ASG.unsupportedReason(targetTab.url);
  if (reason && reason !== 'ignore') {
    errorText = reason;
    releaseStartButton();
    updateChrome();
    return;
  }
  const pattern = ASG.originPattern(targetTab.url);
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: [pattern] });
  } catch (error) {
    errorText = error.message || 'Chrome did not show the site permission prompt.';
    releaseStartButton();
    updateChrome();
    return;
  }
  if (!granted) {
    errorText = `Site permission is required to record ${ASG.originOf(targetTab.url)}.`;
    releaseStartButton();
    updateChrome();
    return;
  }
  if (model.session && model.session.steps && model.session.steps.length && model.session.status !== 'recording') {
    const proceed = window.confirm('Starting a new recording replaces the current draft. Save it first if you still need it.');
    if (!proceed) {
      releaseStartButton();
      return;
    }
  }
  try {
    const networkBox = document.getElementById('networkCapture');
    const networkCapture = !!(networkBox && networkBox.checked);
    await send({ type: 'session:start', tabId: targetTab.id, networkCapture, downloadCapture: !!document.getElementById('downloadCapture')?.checked });
    await reload();
    view = 'recorder';
    render();
  } catch (error) {
    errorText = error.message;
    await reload().catch(() => {});
    render();
  }
}

async function sessionCommand(type) {
  errorText = '';
  try {
    await send({ type });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function discardSession() {
  if (!window.confirm('Discard the current draft? Saved tests stay.')) return;
  await sessionCommand('session:discard');
}

function renderSteps() {
  const session = model.session;
  const wrap = h('section', {}, h('h2', {}, 'Test steps'));
  if (!session || !session.steps || !session.steps.length) {
    wrap.append(h('div', { class: 'card muted' }, 'Record a workflow or load a saved test. Steps show up here for review.'));
    wrap.append(savedTestLoader());
    return wrap;
  }
  const blocked = ASG.blockingSteps ? ASG.blockingSteps(session.steps) : [];
  if (blocked.length) {
    wrap.append(h('div', { class: 'card step-warning' }, ASG.approvalBlock(session.steps, 'execution')));
  }
  const list = h('div', { class: 'list' });
  session.steps.forEach((step, index) => {
    const copy = h('span', { class: 'step-copy' }, h('span', { class: 'step-title' }, stepTitle(step)));
    const warning = step.warning || (step.selector && step.selector.warning);
    if (step.unresolved) copy.append(h('small', { class: 'step-warning' }, 'Unresolved'));
    if (warning) copy.append(h('small', { class: 'step-warning' }, warning));
    list.append(h('button', {
      class: `step${index === selectedStep ? ' selected' : ''}`,
      title: stepSummary(step),
      onclick: () => { selectedStep = index; render(); },
    },
      h('span', { class: 'step-icon', 'aria-hidden': 'true' }, stepIcon(step.type)),
      h('span', { class: 'step-index' }, String(index + 1).padStart(2, '0')),
      copy
    ));
  });
  const editor = renderStepEditor(session.steps[selectedStep], selectedStep);
  wrap.append(h('div', { class: 'panels' }, h('div', { class: 'pane' }, list), h('div', { class: 'pane' }, editor)));
  wrap.append(stepToolbar());
  wrap.append(h('div', { class: 'row' },
    h('input', { type: 'text', id: 'testName', placeholder: 'Test name', value: 'Recorded test' }),
    h('button', { class: 'primary', onclick: saveDraft }, 'Save test')
  ));
  wrap.append(savedTestLoader());
  return wrap;
}

function stepToolbar() {
  return h('div', { class: 'row' },
    h('button', { onclick: () => moveStep(-1) }, 'Move up'),
    h('button', { onclick: () => moveStep(1) }, 'Move down'),
    h('button', { class: 'danger', onclick: deleteStep }, 'Delete'),
    h('button', { onclick: () => addAssertion('assertVisible') }, 'Assert visible'),
    h('button', { onclick: () => addAssertion('assertText') }, 'Assert text'),
    h('button', { onclick: () => addAssertion('assertUrl') }, 'Assert URL'),
    h('button', { onclick: () => addAssertion('assertExists') }, 'Assert exists'),
    h('button', { onclick: () => addAssertion('wait') }, 'Wait for element')
  );
}

function candidateLabel(candidate) {
  const name = candidate.name ? ` "${candidate.name}"` : '';
  const ref = candidate.ref ? `${candidate.ref}: ` : '';
  return `${ref}${candidate.strategy} ${candidate.value}${name}`;
}

function applyCandidateToStep(step, candidate) {
  const all = (step.review && step.review.candidates) || [];
  const siblings = candidate.ref ? all.filter((item) => item.ref === candidate.ref) : all;
  const selector = ASG.selectorFromCandidate(candidate, siblings.length ? siblings : [candidate]);
  if (!selector) return null;
  const next = { ...step, selector, elementRef: candidate.ref || step.elementRef };
  ASG.refreshStep(next);
  return next;
}

function locatorChooser(step, apply, revalidate) {
  const review = step.review || {};
  const candidates = review.candidates || [];
  const box = h('div', { class: 'stack' });
  if (step.unresolved) box.append(h('div', { class: 'step-warning' }, 'Unresolved. This step will not run.'));
  if (review.target) box.append(h('div', {}, `Target: ${review.target}`));
  else if (step.elementRef) box.append(h('div', {}, `Target: ${step.elementRef}`));
  if (review.reason && step.unresolved) box.append(h('div', { class: 'muted' }, review.reason));
  if (Array.isArray(review.matches) && review.matches.length > 1) {
    review.matches.forEach((match) => box.append(h('div', {}, match.label || match.ref)));
  }
  if (candidates.length) {
    const select = h('select', {}, ...candidates.map((candidate, index) => h('option', { value: String(index) }, candidateLabel(candidate))));
    box.append(labeled('Verified candidates', select));
    box.append(h('button', { type: 'button', onclick: () => apply(candidates[Number(select.value)]) }, 'Use this locator'));
  }
  const strategies = ['testid', 'role', 'label', 'id', 'name', 'placeholder', 'css'];
  const strategySelect = h('select', {}, ...strategies.map((strategy) => h('option', { value: strategy }, strategy)));
  const valueInput = h('input', { type: 'text', value: '' });
  box.append(labeled('Locator strategy', strategySelect));
  box.append(labeled('Locator value', valueInput));
  box.append(h('button', { type: 'button', onclick: () => {
    const typed = candidates.find((candidate) => candidate.strategy === strategySelect.value && candidate.value === valueInput.value.trim());
    if (!typed) {
      errorText = 'That locator is not a verified candidate on the open page.';
      updateChrome();
      return;
    }
    apply(typed);
  } }, 'Check locator'));
  if (revalidate) box.append(h('button', { type: 'button', onclick: revalidate }, 'Revalidate'));
  return box;
}

function renderStepEditor(step) {
  if (!step) return h('div', { class: 'card muted' }, 'Select a step.');
  const fields = [h('strong', {}, step.type), step.proposed ? h('div', { class: 'card' }, 'Proposed. This step has not been executed.') : null];
  if (step.unresolved) fields.push(h('div', { class: 'step-warning' }, step.warning || 'Unresolved. This step will not run.'));
  if (step.type === 'navigate' || step.type === 'assertUrl') {
    fields.push(labeled('URL or expected text', h('input', {
      type: 'text', value: step.type === 'navigate' ? (step.url || '') : (step.expected || ''),
      onchange: (event) => updateSelected(step.type === 'navigate' ? { url: event.target.value } : { expected: event.target.value }),
    })));
  }
  if (step.type === 'assertUrl' || step.type === 'assertText') {
    fields.push(labeled('Match', h('select', {
      onchange: (event) => updateSelected({ match: event.target.value }),
    }, h('option', { value: 'exact', selected: step.match !== 'partial' }, 'Exact'), h('option', { value: 'partial', selected: step.match === 'partial' }, 'Partial'))));
  }
  if (step.type === 'assertText') {
    fields.push(labeled('Expected text', h('input', {
      type: 'text', value: step.expected || '',
      onchange: (event) => updateSelected({ expected: event.target.value }),
    })));
  }
  if ((step.type === 'input' || step.type === 'select') && !step.secret) {
    fields.push(labeled('Value', h('input', {
      type: 'text', value: step.value || '',
      onchange: (event) => updateSelected({ value: event.target.value }),
    })));
  }
  if (step.type === 'download') {
    const rules = step.download || ASG.sanitizeDownload({});
    const patch = (key, value) => updateSelected({ download: { ...rules, [key]: value } });
    fields.push(h('div', { class: 'card' }, 'Atomic linked download. Extension checks metadata, never file contents. Optional permission required. Duplicate on-disk names can change the actual filename.'));
    for (const [key, label] of [['filename', 'Expected filename'], ['extension', 'Filename extension'], ['mime', 'Expected MIME (extension only)']]) {
      fields.push(labeled(label, h('input', { value: rules[key] || '', onchange: e => patch(key, e.target.value) })));
    }
    for (const [key, label] of [['minBytes', 'Minimum bytes (1 = non-empty)'], ['maxBytes', 'Maximum bytes (blank = no limit)']]) {
      fields.push(labeled(label, h('input', { type: 'number', min: '0', value: rules[key] == null ? '' : String(rules[key]), onchange: e => patch(key, e.target.value === '' ? null : Number(e.target.value)) })));
    }
    fields.push(labeled('Download timeout (ms)', h('input', { type: 'number', min: '100', max: '120000', value: String(step.timeoutMs || 10000), onchange: e => updateSelected({timeoutMs:Number(e.target.value)}) })));
    fields.push(labeled('Expected terminal state', h('select', { onchange: e => patch('state', e.target.value) },
      ...['complete', 'interrupted'].map(v => h('option', { value: v, selected: rules.state === v }, v)))));
    fields.push(labeled('Content contains (TXT/CSV; Playwright only; blocks extension run)', h('input', { value: rules.contentIncludes || '', onchange: e => patch('contentIncludes', e.target.value) })));
  }
  if (step.secret) fields.push(h('div', { class: 'card' }, `Secret parameter {{${step.paramName}}}. The recorded value was not stored.`));
  if (step.type === 'checkbox') {
    fields.push(labeled('Checked', h('input', {
      type: 'checkbox', checked: !!step.checked,
      onchange: (event) => updateSelected({ checked: event.target.checked }),
    })));
  }
  fields.push(labeled('Locator', h('pre', { class: 'locator' }, locatorDetail(step.selector))));
  if (step.review && step.review.target) fields.push(h('div', {}, `Target: ${step.review.target}`));
  if (step.type !== 'navigate' && step.type !== 'assertUrl' && (step.unresolved || !step.selector)) {
    fields.push(locatorChooser(step, chooseDraftLocator, () => { revalidateCurrent().catch((error) => { errorText = error.message; updateChrome(); }); }));
  }
  if (step.selector && Array.isArray(step.selector.candidates) && step.selector.candidates.length) {
    const backups = h('div', { class: 'stack' }, h('strong', {}, 'Backup locators'));
    step.selector.candidates.forEach((candidate) => {
      const primary = sameCandidate(step.selector, candidate);
      const label = [
        primary ? 'Primary' : 'Backup',
        candidate.strategy,
        candidate.name ? `${candidate.value} "${candidate.name}"` : candidate.value,
        locatorStatus(candidate),
        candidate.verified || 'recorded',
        candidate.explanation || '',
      ].filter(Boolean).join(' · ');
      const row = h('div', { class: 'candidate' }, h('div', {}, label));
      if (!primary && candidate.unique && globalThis.ASG && ASG.applyCandidate) {
        row.append(h('button', {
          type: 'button',
          onclick: () => updateSelected({ selector: ASG.applyCandidate(step.selector, candidate) }),
        }, 'Use this locator'));
      }
      if (candidate.unique === false) row.append(h('div', {}, 'Not unique. Not applied.'));
      backups.append(row);
    });
    fields.push(backups);
  }
  if (step.selector && !step.review) {
    fields.push(labeled('CSS override', h('input', {
      type: 'text', value: step.selector.uniqueCss || '',
      onchange: (event) => updateSelected({ selector: { ...step.selector, uniqueCss: event.target.value } }),
    })));
    if (step.selector.ambiguous || step.selector.fragile) {
      fields.push(h('div', { class: 'card' }, step.selector.warning || 'This selector needs review.'));
    }
  }
  return h('div', { class: 'card stack' }, ...fields);
}

function labeled(text, field) {
  return h('label', { class: 'stack' }, text, field);
}

function savedTestLoader() {
  if (!model.tests.length) return h('div', { class: 'card muted' }, 'No saved tests yet.');
  return h('div', { class: 'card row' },
    h('select', { id: 'loadTest', onchange: (event) => { selectedTestId = event.target.value; } },
      ...model.tests.map((test) => h('option', { value: test.id, selected: test.id === selectedTestId }, test.name))),
    h('button', { onclick: loadSelectedTest }, 'Load into draft')
  );
}

async function mutateSteps(mutator) {
  const steps = (model.session.steps || []).map((step) => ({ ...step, selector: step.selector ? { ...step.selector } : undefined }));
  mutator(steps);
  await send({ type: 'steps:update', steps });
  await reload();
  render();
}

function chooseDraftLocator(candidate) {
  const step = model.session && model.session.steps[selectedStep];
  const next = step && applyCandidateToStep(step, candidate);
  if (!next) {
    errorText = 'That locator is not a verified candidate on the open page.';
    updateChrome();
    return;
  }
  updateSelected({
    selector: next.selector,
    elementRef: next.elementRef,
    unresolved: next.unresolved === true,
    warning: next.warning || '',
    review: next.review,
  });
}

async function revalidateSteps(steps) {
  return send({ type: 'ai:rebind', tabId: targetTab ? targetTab.id : null, steps });
}

async function revalidateCurrent() {
  errorText = '';
  const steps = model.session && model.session.steps;
  if (!steps || !steps.length) return;
  try {
    const response = await revalidateSteps(steps);
    await send({ type: 'steps:update', steps: response.steps });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

function updateSelected(patch) {
  return mutateSteps((steps) => {
    steps[selectedStep] = { ...steps[selectedStep], ...patch };
  }).catch((error) => { errorText = error.message; updateChrome(); });
}

function moveStep(direction) {
  const next = selectedStep + direction;
  if (!model.session || next < 0 || next >= model.session.steps.length) return;
  mutateSteps((steps) => {
    const [item] = steps.splice(selectedStep, 1);
    steps.splice(next, 0, item);
  }).then(() => { selectedStep = next; render(); }).catch((error) => { errorText = error.message; updateChrome(); });
}

function deleteStep() {
  if (!model.session || model.session.steps.length < 2) {
    errorText = 'A draft needs at least one step. Discard the draft to remove it.';
    updateChrome();
    return;
  }
  mutateSteps((steps) => { steps.splice(selectedStep, 1); })
    .then(() => { selectedStep = Math.max(0, selectedStep - 1); })
    .catch((error) => { errorText = error.message; updateChrome(); });
}

function addAssertion(type) {
  const current = model.session.steps[selectedStep];
  const step = {
    id: `assert-${Date.now()}`,
    type,
    selector: type === 'assertUrl' ? undefined : (current && current.selector ? { ...current.selector } : undefined),
    expected: type === 'assertText' ? ((current && current.textSnapshot) || '') : type === 'assertUrl' ? (model.session.origin || '') : undefined,
    match: type === 'assertText' || type === 'assertUrl' ? 'partial' : undefined,
  };
  const insertAt = selectedStep + 1;
  mutateSteps((steps) => { steps.splice(insertAt, 0, step); })
    .then(() => { selectedStep = insertAt; render(); })
    .catch((error) => { errorText = error.message; updateChrome(); });
}

async function saveDraft() {
  errorText = '';
  try {
    const name = document.getElementById('testName').value;
    const response = await send({ type: 'tests:save', name });
    selectedTestId = response.test.id;
    await reload();
    view = 'run';
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function loadSelectedTest() {
  const select = document.getElementById('loadTest');
  try {
    await send({ type: 'session:load', id: select.value });
    selectedStep = 0;
    await reload();
    view = 'steps';
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

function renderRun() {
  const wrap = h('section', {}, h('h2', {}, 'Run tests'), h('p', { class: 'muted' }, 'Runs use the browser tab shown above. A failed step stays failed.'));
  const options = [];
  if (model.session && model.session.steps && model.session.steps.length) options.push({ id: 'draft', name: 'Current draft' });
  model.tests.forEach((test) => options.push({ id: test.id, name: test.source === 'ai' ? `${test.name} (AI proposal)` : test.name }));
  if (!options.length) {
    wrap.append(h('div', { class: 'card muted' }, 'Save a test or keep a draft before running.'));
    return wrap;
  }
  if (!options.some((option) => option.id === selectedTestId)) selectedTestId = options[0].id;
  const chosen = selectedTestId === 'draft'
    ? { steps: model.session.steps, source: 'recorded', proposed: false }
    : model.tests.find((test) => test.id === selectedTestId) || { steps: [] };
  wrap.append(h('div', { class: 'row' },
    h('select', { id: 'runChoice', onchange: (event) => { selectedTestId = event.target.value; render(); } },
      ...options.map((option) => h('option', { value: option.id, selected: option.id === selectedTestId }, option.name))),
    h('button', { type: 'button', class: 'primary', id: 'runButton', onclick: runChosen }, 'Run'),
    h('button', { class: 'danger', id: 'stopRun', onclick: () => send({ type: 'run:stop' }) }, 'Stop execution')
  ));
  if (chosen.proposed || chosen.source === 'ai') {
    wrap.append(h('div', { class: 'card' }, 'This is an AI proposal. Running it checks the steps; it does not make the proposal a passing test by itself.'));
  }
  const fileParams = ASG.listFileParams(chosen.steps || []);
  if (fileParams.length) {
    wrap.append(h('div', { class: 'card stack' },
      h('strong', {}, 'Runtime files'),
      h('p', { class: 'muted' }, 'Choose the file again for this run. It stays in memory and is not written to extension storage. One file is set on the recorded input.'),
      ...fileParams.map((name) => {
        const chosenFile = runtimeFiles.get(name);
        return h('div', { class: 'stack' },
          labeled(name, h('input', {
            type: 'file',
            'data-file-param': name,
            onchange: (event) => rememberRuntimeFile(name, event.target.files && event.target.files[0]),
          })),
          h('p', { class: 'muted' }, chosenFile
            ? `Selected ${chosenFile.name}. Kept in memory for this run.`
            : 'No file selected for this run.')
        );
      })
    ));
  }
  const secrets = ASG.listSecretParams(chosen.steps || []);
  if (secrets.length) {
    wrap.append(h('div', { class: 'card stack' },
      h('strong', {}, 'Runtime secrets'),
      h('p', { class: 'muted' }, 'These values are sent only for this run and are not written to extension storage.'),
      ...secrets.map((name) => labeled(name, h('input', {
        type: 'password',
        'data-param': name,
        autocomplete: 'off',
        value: runtimeSecrets.get(name) || '',
        oninput: (event) => runtimeSecrets.set(name, event.target.value),
      })))
    ));
  }
  wrap.append(renderActiveRun());
  return wrap;
}

function appendScreenshot(line, result) {
  const image = result && result.screenshot;
  const captured = typeof image === 'string' && image.startsWith('data:image/jpeg;base64,/9j/') && image.length > 100;
  if (captured) {
    const node = new Image();
    node.alt = 'Failure screenshot';
    node.src = image;
    node.style.maxWidth = '100%';
    line.append(node);
    return;
  }
  if (result && result.screenshotError) {
    const reason = String(result.screenshotError).replace(/^Screenshot unavailable\.?\s*/i, '');
    line.append(h('div', { class: 'muted' }, `Screenshot unavailable. ${reason}`));
  }
}

function renderActiveRun() {
  const run = model.activeRun;
  if (!run) return h('div', { class: 'card muted' }, 'No run yet.');
  const box = h('div', { class: 'card' }, h('strong', {}, `${run.testName || 'Run'} · ${run.status}`));
  if (run.error) box.append(h('div', { class: 'failed' }, run.error));
  (run.results || []).forEach((result) => {
    const line = h('div', { class: result.status }, `${result.index + 1}. ${result.type} · ${result.status}`);
    if (result.message) line.append(document.createTextNode(` — ${result.message}`));
    if (result.expected != null) line.append(h('div', {}, `Expected: ${result.expected}`));
    if (result.actual != null) line.append(h('div', {}, `Actual: ${result.actual}`));
    appendRepairs(line, model.activeRun, result);
    appendScreenshot(line, result);
    box.append(line);
  });
  return box;
}

function appendRepairs(line, run, result) {
  if (!result || !Array.isArray(result.repairs) || !result.repairs.length) return;
  const box = h('div', { class: 'stack' }, h('strong', {}, 'Locator alternatives. This step stayed failed.'));
  result.repairs.forEach((repair) => {
    const status = repair.status === 'safe' ? 'Safe alternative' : 'Not safe';
    const row = h('div', { class: 'candidate' }, h('div', {}, `${status} · ${repair.strategy} · ${repair.value || ''} · ${repair.reason || ''}`));
    if (repair.status === 'safe') {
      row.append(h('button', { type: 'button', onclick: () => approveRepair(run, result, repair) }, 'Approve replacement'));
    } else {
      row.append(h('div', {}, 'Not approved. This will not be clicked.'));
    }
    box.append(row);
  });
  line.append(box);
}

async function approveRepair(run, result, repair) {
  if (!run || !repair || repair.status !== 'safe' || !globalThis.ASG || !ASG.applyCandidate) return;
  const apply = (step) => (step && step.selector ? { ...step, selector: ASG.applyCandidate(step.selector, repair) } : step);
  if (run.testId === 'draft') {
    if (!model.session) return;
    await mutateSteps((steps) => { steps[result.index] = apply(steps[result.index]); });
  } else {
    const test = model.tests.find((item) => item.id === run.testId);
    if (!test) return;
    const steps = (test.steps || []).map((step, index) => (index === result.index ? apply(step) : step));
    await send({ type: 'tests:update', id: run.testId, steps });
    await reload();
    render();
  }
  errorText = 'Locator updated. The failed run was not changed. Run the test again to retry.';
  updateChrome();
}

async function rememberRuntimeFile(name, file) {
  if (!file) return;
  if (file.size > MAX_UPLOAD_BYTES) {
    runtimeFiles.delete(name);
    errorText = `The file for "${name}" is larger than 2 MB. Choose a smaller file. Nothing was stored.`;
    updateChrome();
    if (view === 'run') render();
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) {
      runtimeFiles.delete(name);
      errorText = `The file for "${name}" was empty. Nothing was stored.`;
      if (view === 'run') render();
      else updateChrome();
      return;
    }
    runtimeFiles.set(name, { name: file.name, type: file.type || 'application/octet-stream', bytes });
    errorText = '';
  } catch (error) {
    runtimeFiles.delete(name);
    errorText = 'The selected file could not be read. Nothing was stored.';
  }
  if (view === 'run') render();
  else updateChrome();
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + chunk, bytes.length)));
  }
  return btoa(binary);
}

function filesForRun(steps) {
  const files = {};
  ASG.listFileParams(steps).forEach((name) => {
    const file = runtimeFiles.get(name);
    if (file && file.bytes && file.bytes.length) files[name] = { name: file.name, type: file.type, bytes: file.bytes };
  });
  return files;
}

function filesForMessage(files) {
  const payload = {};
  Object.entries(files).forEach(([name, file]) => {
    payload[name] = { name: file.name, type: file.type, data: bytesToBase64(file.bytes) };
  });
  return payload;
}

async function runChosen() {
  errorText = '';
  if (!targetTab) {
    errorText = 'Open the application tab you want to run against.';
    updateChrome();
    return;
  }
  rememberRuntimeSecrets();
  const selectedSteps = selectedTestId === 'draft'
    ? ((model.session && model.session.steps) || [])
    : (((model.tests.find((item) => item.id === selectedTestId) || {}).steps) || []);
  const params = {};
  ASG.listSecretParams(selectedSteps).forEach((name) => { params[name] = runtimeSecrets.get(name) || ''; });
  const missing = ASG.missingSecretParams(selectedSteps, params);
  if (missing.length) {
    errorText = ASG.missingSecretMessage(missing);
    updateChrome();
    return;
  }
  const files = filesForRun(selectedSteps);
  const missingFiles = ASG.missingFileParams(selectedSteps, files);
  if (missingFiles.length) {
    errorText = ASG.missingFileMessage(missingFiles);
    updateChrome();
    return;
  }
  const block = ASG.approvalBlock(selectedSteps, 'execution');
  if (block) {
    errorText = block;
    updateChrome();
    return;
  }
  try {
    await send({
      type: 'run:start',
      draft: selectedTestId === 'draft',
      testId: selectedTestId === 'draft' ? undefined : selectedTestId,
      tabId: targetTab.id,
      params,
      files: filesForMessage(files),
    });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

function renderResults() {
  const wrap = h('section', {}, h('h2', {}, 'Results'));
  if (model.activeRun && model.activeRun.status === 'running') {
    wrap.append(h('div', { class: 'card' }, 'A run is still in progress. Its result appears here when execution stops.'));
  }
  if (!model.runs.length) {
    wrap.append(h('div', { class: 'card muted' }, 'Execution history is empty. Runs appear here after you execute a test.'));
    return wrap;
  }
  const list = h('div', { class: 'list' });
  model.runs.forEach((run) => {
    const when = Number.isFinite(run.startedAt) ? new Date(run.startedAt).toLocaleString() : 'Date unavailable';
    list.append(h('button', {
      class: `run-row${run.id === selectedRunId ? ' selected' : ''}`,
      onclick: () => { selectedRunId = run.id; render(); },
    }, h('span', { class: `pill ${run.status || 'unknown'}` }, run.status || 'unknown'), h('span', { class: 'wrap' }, `${run.testName || 'Run'} · ${when}`)));
  });
  const run = model.runs.find((item) => item.id === selectedRunId) || model.runs[0];
  wrap.append(h('div', { class: 'split' }, list, runDetail(run)));
  return wrap;
}

function runDetail(run) {
  const report = ASG.buildReport(run, { includeEvidence: false, secrets: [...runtimeSecrets.values()] });
  const counts = report.counts;
  const box = h('div', { class: 'card stack report-summary' },
    h('div', { class: 'row' },
      h('strong', { class: 'wrap' }, report.testName),
      h('span', { class: `pill ${report.status}` }, report.status)
    ),
    h('div', { class: 'muted wrap' }, `${report.startedAt ? new Date(report.startedAt).toLocaleString() : 'Date unavailable'} · ${report.durationMs == null ? 'Duration unavailable' : `${(report.durationMs / 1000).toFixed(1)}s`}`),
    h('div', { class: 'counts' },
      h('span', { class: 'passed' }, `${counts.passed} passed`),
      h('span', { class: 'failed' }, `${counts.failed} failed`),
      h('span', { class: 'skipped' }, `${counts.skipped} skipped`)
    ),
    report.error ? h('div', { class: 'failed wrap' }, report.error) : null,
    h('label', { class: 'inline wrap' },
      h('input', {
        type: 'checkbox',
        id: 'includeEvidence',
        checked: includeEvidence,
        onchange: (event) => { includeEvidence = event.target.checked; },
      }),
      'Include available failure screenshots in the downloaded report'
    ),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => downloadReport(run, 'html') }, 'Download HTML Report'),
      h('button', { onclick: () => downloadReport(run, 'json') }, 'Export result JSON')
    )
  );
  (run.results || []).forEach((result, index) => {
    const step = report.steps[index] || { index, type: result.type || 'unknown', status: result.status || 'unknown', message: '', expected: null, actual: null, screenshot: 'none' };
    const line = h('div', { class: `result-step ${step.status}` },
      h('div', { class: 'row' },
        h('span', { class: `pill ${step.status}` }, step.status),
        h('span', { class: 'wrap' }, `${step.index + 1}. ${step.type}`)
      )
    );
    if (step.message) line.append(h('div', { class: 'wrap' }, step.message));
    if (step.expected != null) line.append(h('div', { class: 'wrap' }, `Expected: ${step.expected}`));
    if (step.actual != null) line.append(h('div', { class: 'wrap' }, `Actual: ${step.actual}`));
    if (step.screenshot === 'unavailable') {
      line.append(h('div', { class: 'muted wrap' }, step.screenshotDetail ? `Screenshot unavailable. ${step.screenshotDetail}` : 'Screenshot unavailable'));
    }
    appendRepairs(line, run, result);
    if (result.screenshot) appendScreenshot(line, result);
    box.append(line);
  });
  return box;
}

function renderExport() {
  const wrap = h('section', {}, h('h2', {}, 'Code export'));
  const sourceSteps = model.session && model.session.steps && model.session.steps.length
    ? model.session.steps
    : ((model.tests.find((test) => test.id === selectedTestId) || model.tests[0] || {}).steps || []);
  const apiCalls = (model.session && model.session.apiCalls) || [];
  if (!sourceSteps.length && exportFramework !== 'restassured') {
    wrap.append(h('div', { class: 'card muted' }, 'Record or load a test to generate code.'));
    return wrap;
  }
  const code = generated(exportFramework, sourceSteps, apiCalls);
  wrap.append(h('div', { class: 'row' },
    h('select', { id: 'framework', onchange: (event) => { exportFramework = event.target.value; render(); } },
      h('option', { value: 'playwright', selected: exportFramework === 'playwright' }, 'Playwright TypeScript'),
      h('option', { value: 'selenium', selected: exportFramework === 'selenium' }, 'Selenium Java'),
      h('option', { value: 'cypress', selected: exportFramework === 'cypress' }, 'Cypress JavaScript'),
      h('option', { value: 'restassured', selected: exportFramework === 'restassured' }, 'REST Assured Java')),
    h('button', { onclick: () => navigator.clipboard.writeText(code) }, 'Copy'),
    h('button', { class: 'primary', onclick: () => downloadFiles(exportFramework, code) }, 'Download')
  ));
  wrap.append(h('textarea', { class: 'code', readonly: 'readonly' }, code));
  wrap.append(h('p', { class: 'muted' }, 'Secrets are environment parameters, not literals. Playwright is the output aimed at a direct local run.'));
  return wrap;
}

function generated(framework, steps, apiCalls) {
  try { return generatedChecked(framework, steps, apiCalls); } catch (error) { return `UNSUPPORTED EXPORT: ${error.message}`; }
}

function generatedChecked(framework, steps, apiCalls) {
  if (framework === 'selenium') return CodeGen.renderSelenium(steps);
  if (framework === 'cypress') return CodeGen.renderCypress(steps);
  if (framework === 'restassured') return CodeGen.renderRestAssured(apiCalls);
  return CodeGen.renderPlaywright(steps);
}

function downloadFiles(framework, code) {
  const parts = code.split(/\/\/ ==== (.+?) ====\n/).filter(Boolean);
  if (parts.length < 2) {
    download(`${framework}.txt`, code);
    return;
  }
  for (let index = 0; index < parts.length; index += 2) {
    const name = parts[index].trim();
    const body = parts[index + 1] || '';
    if (name && body) download(name, body);
  }
}

function storeBuild() {
  return !!(globalThis.ASG && ASG.storeBuild === true);
}

function downloadReport(run, kind) {
  const report = ASG.buildReport(run, { includeEvidence, secrets: [...runtimeSecrets.values()] });
  const safeId = String((run && run.id) || 'run').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'run';
  if (kind === 'html') download(`report-${safeId}.html`, ASG.renderReportHtml(report), 'text/html');
  else download(`report-${safeId}.json`, JSON.stringify(ASG.publicReport(report), null, 2), 'application/json');
}

function download(filename, text, type) {
  const blob = new Blob([text], { type: type || 'text/plain' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function renderAi() {
  const settings = model.settings || {};
  const live = !storeBuild() && settings.aiMode === 'live' && !!settings.aiProxyUrl;
  const wrap = h('section', {},
    h('div', { class: 'row' },
      h('h2', {}, 'AI assistant'),
      h('span', { class: live ? 'pill running' : 'pill idle', id: 'aiModePill' }, live ? 'Live AI' : 'Mock AI')
    ),
    h('p', { class: 'muted wrap' }, storeBuild()
      ? 'Mock AI creates the proposal on this computer. Live AI is not included in this package.'
      : live
        ? `Live AI sends the prompt and page structure to ${settings.aiProxyUrl}. The plan is still a proposal until you approve it.`
        : 'Mock AI builds the plan on this machine. It does not call a provider.')
  );
  wrap.append(h('textarea', {
    class: 'prompt',
    id: 'aiPrompt',
    oninput: (event) => { aiPromptDraft = event.target.value; },
  }, aiPromptDraft == null ? defaultPrompt : aiPromptDraft));
  wrap.append(h('div', { class: 'row' }, h('button', { class: 'primary', id: 'aiGenerate', onclick: generatePlan }, 'Generate proposal')));
  if (!aiPlan) return wrap;
  wrap.append(h('p', { class: 'muted' }, `Proposed, not executed. ${aiPlan.summary || ''}`));
  wrap.append(h('p', { class: 'muted' }, usageText(aiPlan, live)));
  aiPlan.cases.forEach((testCase, caseIndex) => {
    const box = h('div', { class: 'card stack ai-case' }, h('strong', {}, testCase.name));
    const blocked = ASG.blockingSteps(testCase.steps);
    if (blocked.length) box.append(h('div', { class: 'step-warning' }, ASG.approvalBlock(testCase.steps, 'approval')));
    testCase.steps.forEach((step, stepIndex) => {
      const copy = h('span', { class: 'step-copy' }, h('span', { class: 'step-title' }, stepTitle(step)));
      if (step.unresolved) copy.append(h('small', { class: 'step-warning' }, 'Unresolved'));
      if (step.warning) copy.append(h('small', { class: 'step-warning' }, step.warning));
      box.append(h('div', { class: 'step' },
        h('span', { class: 'step-icon', 'aria-hidden': 'true' }, stepIcon(step.type)),
        h('span', { class: 'step-index' }, String(stepIndex + 1).padStart(2, '0')),
        copy
      ));
      box.append(h('input', {
        class: 'step-edit',
        type: 'text',
        value: stepSummary(step),
        'aria-label': `Edit step ${stepIndex + 1}`,
        onchange: (event) => editAiStep(caseIndex, stepIndex, event.target.value),
      }));
      if (step.type !== 'navigate' && step.type !== 'assertUrl' && (step.unresolved || !step.selector)) {
        box.append(locatorChooser(step, (candidate) => useAiCandidate(caseIndex, stepIndex, candidate), () => {
          revalidateAiCase(caseIndex).catch((error) => { errorText = error.message; updateChrome(); });
        }));
      }
      box.append(h('button', { type: 'button', onclick: () => removeAiStep(caseIndex, stepIndex) }, 'Remove step'));
    });
    box.append(h('div', { class: 'ai-actions' },
      h('button', { class: 'primary', disabled: blocked.length > 0, onclick: () => saveAiCase(caseIndex) }, 'Approve and save'),
      h('button', { type: 'button', onclick: () => { revalidateAiCase(caseIndex).catch((error) => { errorText = error.message; updateChrome(); }); } }, 'Revalidate'),
      h('button', { onclick: () => { view = 'run'; render(); } }, 'Run tests')
    ));
    wrap.append(box);
  });
  return wrap;
}

function usageText(plan, live) {
  const usage = plan && plan.usage;
  if (usage && Number.isFinite(usage.totalTokens)) {
    const cost = Number.isFinite(usage.cost) ? ` Reported cost: ${usage.cost}.` : '';
    return `Token usage from the provider: prompt ${usage.promptTokens}, completion ${usage.completionTokens}, total ${usage.totalTokens}.${cost}`;
  }
  if (plan && plan.reused) return 'Reused an approved plan. No provider call. Token usage was not reported.';
  if (!live) return 'Mock AI did not call a provider. Token usage was not reported.';
  return 'The provider did not report token usage.';
}

function editAiStep(caseIndex, stepIndex, summary) {
  ASG.applyStepEdit(aiPlan.cases[caseIndex].steps[stepIndex], summary);
  render();
}

function useAiCandidate(caseIndex, stepIndex, candidate) {
  const step = aiPlan.cases[caseIndex].steps[stepIndex];
  const next = applyCandidateToStep(step, candidate);
  if (!next) {
    errorText = 'That locator is not a verified candidate on the open page.';
    updateChrome();
    return;
  }
  aiPlan.cases[caseIndex].steps[stepIndex] = next;
  errorText = '';
  render();
}

function removeAiStep(caseIndex, stepIndex) {
  const steps = aiPlan.cases[caseIndex].steps;
  if (steps.length < 2) {
    errorText = 'A case needs at least one step.';
    updateChrome();
    return;
  }
  steps.splice(stepIndex, 1);
  errorText = '';
  render();
}

async function revalidateAiCase(caseIndex) {
  errorText = '';
  const response = await revalidateSteps(aiPlan.cases[caseIndex].steps);
  aiPlan.cases[caseIndex].steps = response.steps;
  render();
}

async function generatePlan() {
  errorText = '';
  try {
    const prompt = document.getElementById('aiPrompt').value;
    const origin = (targetTab && targetTab.url) || (model.session && model.session.origin) || '';
    const response = await send({
      type: 'ai:plan',
      prompt,
      origin,
      tabId: targetTab ? targetTab.id : null,
      mode: storeBuild() ? 'mock' : model.settings.aiMode,
    });
    aiPlan = response.plan;
    aiPlan.planKey = response.planKey || '';
    aiPlan.planner = response.mode === 'live' ? 'live' : 'mock';
    aiPlan.usage = response.usage || null;
    aiPlan.reused = !!response.reused;
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

async function saveAiCase(caseIndex) {
  const testCase = aiPlan.cases[caseIndex];
  const block = ASG.approvalBlock(testCase.steps, 'approval');
  if (block) {
    errorText = block;
    updateChrome();
    return;
  }
  try {
    const response = await send({
      type: 'tests:create',
      test: {
        name: testCase.name,
        source: 'ai',
        origin: (targetTab && ASG.originOf(targetTab.url)) || '',
        steps: testCase.steps,
        planKey: aiPlan.planKey || '',
        planner: aiPlan.planner === 'live' ? 'live' : 'mock',
      },
    });
    selectedTestId = response.test.id;
    await reload();
    view = 'steps';
    await send({ type: 'session:load', id: response.test.id });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

function renderSettings() {
  const settings = model.settings || defaultSettings();
  const section = h('section', {},
    h('h2', {}, 'Settings'),
    labeled('Step timeout (ms)', h('input', { id: 'stepTimeout', type: 'number', value: String(settings.stepTimeoutMs) })),
    labeled('Navigation timeout (ms)', h('input', { id: 'navTimeout', type: 'number', value: String(settings.navigationTimeoutMs) }))
  );
  if (storeBuild()) {
    section.append(h('p', { class: 'card wrap' }, 'Live AI is not included in this package. Proposals are created on this computer.'));
  } else {
    section.append(
      labeled('AI mode', h('select', { id: 'aiMode' },
        h('option', { value: 'mock', selected: settings.aiMode !== 'live' }, 'Mock AI (no network)'),
        h('option', { value: 'live', selected: settings.aiMode === 'live' }, 'Live AI (local proxy)'))),
      labeled('AI proxy URL', h('input', { id: 'aiProxyUrl', type: 'url', value: settings.aiProxyUrl || '', placeholder: 'http://127.0.0.1:8787' })),
      labeled('Proxy access token', h('input', { id: 'aiProxyToken', type: 'password', value: settings.aiProxyToken || '', autocomplete: 'off' })),
      h('p', { class: 'muted wrap' }, 'The token stays in extension storage and is sent only to the proxy URL you enter. This extension does not embed a provider key. The reference proxy listens on 127.0.0.1 and is not part of the extension.')
    );
  }
  section.append(h('div', { class: 'row' }, h('button', { class: 'primary', onclick: saveSettings }, 'Save settings')));
  return section;
}

async function saveSettings() {
  errorText = '';
  try {
    const settings = {
      stepTimeoutMs: Number(document.getElementById('stepTimeout').value),
      navigationTimeoutMs: Number(document.getElementById('navTimeout').value),
    };
    if (!storeBuild()) {
      settings.aiMode = document.getElementById('aiMode').value;
      settings.aiProxyUrl = document.getElementById('aiProxyUrl').value;
      settings.aiProxyToken = document.getElementById('aiProxyToken').value;
    }
    await send({ type: 'settings:set', settings });
    await reload();
    render();
  } catch (error) {
    errorText = error.message;
    updateChrome();
  }
}

document.getElementById('nav').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button || !button.dataset.view) return;
  showView(button.dataset.view);
});

document.addEventListener('focusin', (event) => {
  if (event.target.matches('input, textarea, select')) dirty = true;
});
document.addEventListener('focusout', () => {
  setTimeout(() => {
    const active = document.activeElement;
    if (!active || !active.matches || !active.matches('input, textarea, select')) dirty = false;
  }, 200);
});

chrome.storage.onChanged.addListener(() => {
  reload().then(() => {
    if (!dirty) render();
    else updateChrome();
  }).catch((error) => {
    errorText = error.message;
    updateChrome();
  });
});

reload().then(async () => {
  await refreshTarget();
  render();
}).catch((error) => {
  errorText = error.message;
  render();
});

setInterval(() => { refreshTarget().catch(() => {}); }, 1500);
