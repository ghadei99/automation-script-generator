(function () {
  const firstLoad = !globalThis.__asgContentLoaded;
  globalThis.__asgContentLoaded = true;
  if (!globalThis.__asgContentState) {
    globalThis.__asgContentState = { recording: false, network: false, origin: '' };
  }
  const state = globalThis.__asgContentState;
  if (!globalThis.__asgInputBuffer) globalThis.__asgInputBuffer = { pending: null, timer: null };
  const buffer = globalThis.__asgInputBuffer;

  function applyState(next) {
    state.downloads = !!(next && next.downloads);
    state.recording = !!(next && next.recording);
    state.network = !!(next && next.network);
    state.origin = (next && next.origin) || '';
    if (document.documentElement) {
      document.documentElement.setAttribute('data-asg-capture', state.recording && state.network ? '1' : '0');
    }
  }

  function refresh() {
    try {
      chrome.runtime.sendMessage({ type: 'recorder:hello' }, (response) => {
        if (chrome.runtime.lastError) return;
        applyState(response);
      });
    } catch (error) {
      state.recording = false;
    }
  }

  function emit(step) {
    if (!state.recording || !step) return;
    chrome.runtime.sendMessage({ type: 'recorder:event', step });
  }

  function flushInput() {
    if (!buffer.pending) return;
    const step = buffer.pending;
    buffer.pending = null;
    clearTimeout(buffer.timer);
    emit(step);
  }

  function queueInput(step) {
    buffer.pending = step;
    clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      const latest = buffer.pending;
      buffer.pending = null;
      emit(latest);
    }, 200);
  }

  function targetElement(event, kind) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    const elements = path.filter((node) => node && node.nodeType === 1);
    if (kind === 'input') return elements[0] || null;
    for (const candidate of elements) {
      if (candidate.hasAttribute && (candidate.hasAttribute('data-testid') || candidate.hasAttribute('data-test') || candidate.hasAttribute('data-cy') || candidate.hasAttribute('data-qa'))) {
        return candidate;
      }
    }
    const raw = elements[0];
    if (raw && typeof raw.closest === 'function') {
      const interactive = raw.closest('button, a, summary, [role="button"], [role="link"]');
      if (interactive) return interactive;
    }
    return raw || null;
  }

  function buildStep(el, type) {
    if (!el || !el.tagName || !globalThis.ASG) return null;
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body') return null;
    const inputType = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && inputType === 'hidden') return null;
    if (tag === 'input' && inputType === 'file' && type !== 'upload') return null;
    const selector = ASG.describeElement(el, document);
    const step = { type, selector };
    if (selector.warning) step.warning = selector.warning;
    if (type === 'upload') return fileStep(el, step);
    if ((type === 'click' || type === 'dblclick') && !ASG.isSensitiveField(el)) {
      const text = ASG.elementText(el);
      if (text && text.length <= 80) step.textSnapshot = text;
    }
    if (type === 'input' || type === 'select') {
      if (ASG.isSensitiveField(el)) {
        step.secret = true;
        step.paramName = ASG.paramNameFor(el);
      } else {
        step.value = el.value == null ? '' : String(el.value);
      }
    }
    if (type === 'checkbox') step.checked = !!el.checked;
    return step;
  }

  function bytesFromPayload(payload) {
    if (!payload) return null;
    if (typeof payload.data === 'string' && payload.data) {
      const binary = atob(payload.data);
      const out = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
      return out;
    }
    if (payload.bytes instanceof Uint8Array) return payload.bytes;
    if (Array.isArray(payload.bytes)) return Uint8Array.from(payload.bytes);
    return null;
  }

  function fileBaseName(value) {
    const base = String(value || '').replace(/\\/g, '/').split('/').pop() || '';
    const clean = base.replace(/[\u0000-\u001f]/g, '').slice(0, 180);
    if (!clean || clean === '.' || clean === '..') return '';
    return clean;
  }

  function fileParamFromElement(el) {
    const raw = el.getAttribute('name') || el.id || el.getAttribute('data-testid') || 'file';
    const parts = String(raw).split(/[^a-zA-Z0-9]+/).filter(Boolean);
    let name = parts.map((part, index) => {
      const lower = part.toLowerCase();
      return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
    }).join('').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
    if (!name || /^[0-9]/.test(name)) name = `file${name}`;
    return name || 'file';
  }

  function fileStep(el, step) {
    const chosen = el.files ? Array.from(el.files) : [];
    if (!chosen.length) return null;
    const fileName = fileBaseName(chosen[0].name);
    if (!fileName) return null;
    step.file = true;
    step.paramName = fileParamFromElement(el);
    step.fileName = fileName;
    if (chosen.length > 1) {
      step.warning = 'Only the first selected file is recorded. Choose it again when the test runs. The file is not stored.';
    }
    return step;
  }

  function onClick(event) {
    if (!event.isTrusted || !state.recording) return;
    flushInput();
    const el = targetElement(event, 'click');
    if (!el || !el.matches) return;
    if (el.matches('input[type="checkbox"], input[type="radio"], input[type="file"]')) return;
    if (state.downloads && el.matches('a[download]')) {
      event.preventDefault(); event.stopImmediatePropagation();
      const step = stamp(buildStep(el, 'download'), event);
      step.download = { minBytes: 0 };
      chrome.runtime.sendMessage({ type: 'recorder:download', step }, response => {
        if (chrome.runtime.lastError || !response || !response.ok) console.warn('Download validation did not complete. Check permission and link support.');
      });
      return;
    }
    emit(stamp(buildStep(el, 'click'), event));
  }

  function stamp(step, event) {
    if (step && event && Number.isFinite(event.timeStamp)) step.recordedAt = event.timeStamp;
    return step;
  }

  function onDblClick(event) {
    if (!event.isTrusted || !state.recording) return;
    emit(stamp(buildStep(targetElement(event, 'dblclick'), 'dblclick'), event));
  }

  function onInput(event) {
    if (!event.isTrusted || !state.recording) return;
    const el = event.target;
    if (!el || !el.tagName) return;
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return;
    const inputType = (el.getAttribute('type') || 'text').toLowerCase();
    if (['checkbox', 'radio', 'button', 'submit', 'file', 'hidden'].includes(inputType)) return;
    queueInput(buildStep(el, 'input'));
  }

  function onChange(event) {
    if (!event.isTrusted || !state.recording) return;
    const el = event.target;
    if (!el || !el.tagName) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'select') {
      flushInput();
      emit(buildStep(el, 'select'));
      return;
    }
    if (tag !== 'input') return;
    const inputType = (el.getAttribute('type') || '').toLowerCase();
    if (inputType === 'file') {
      emit(buildStep(el, 'upload'));
      return;
    }
    if (inputType === 'checkbox') emit(buildStep(el, 'checkbox'));
    if (inputType === 'radio') emit(buildStep(el, 'radio'));
  }

  function onSubmit(event) {
    if (!event.isTrusted || !state.recording) return;
    flushInput();
    const submitter = event.submitter;
    if (submitter) return;
    emit(buildStep(event.target, 'submit'));
  }

  function onApi(event) {
    if (!state.recording || !state.network) return;
    let call;
    try {
      call = JSON.parse(event.detail);
    } catch (error) {
      return;
    }
    const safe = ASG.redactApiCall ? ASG.redactApiCall(call) : call;
    chrome.runtime.sendMessage({ type: 'recorder:api', call: safe });
  }

  function selectorLabel(selector) {
    if (!selector) return 'selector';
    return selector.uniqueCss || selector.value || selector.strategy;
  }

  function resolveElements(selector) {
    if (!selector) return [];
    const candidates = Array.isArray(selector.candidates) ? selector.candidates : [];
    const legacyAmbiguous = selector.ambiguous
      && selector.uniqueCss
      && selector.strategy !== 'css'
      && (candidates.length === 0 || (candidates.length === 1 && candidates[0].verified === 'recorded'));
    if (legacyAmbiguous) {
      return ASG.queryAll(document, { strategy: 'css', value: selector.uniqueCss, uniqueCss: selector.uniqueCss });
    }
    return ASG.queryAll(document, selector);
  }

  function repairSuggestions(selector) {
    if (!selector || !ASG.suggestRepairs) return undefined;
    const report = ASG.suggestRepairs(selector, document);
    return report && report.suggestions && report.suggestions.length ? report.suggestions : undefined;
  }

  function waitForOne(selector, timeoutMs) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (globalThis.__asgStop) {
          reject(Object.assign(new Error('Execution stopped'), { actual: 'stopped' }));
          return;
        }
        let matches = [];
        try {
          matches = resolveElements(selector);
        } catch (error) {
          reject(Object.assign(new Error('Selector is invalid'), { expected: selectorLabel(selector), actual: error.message }));
          return;
        }
        if (matches.length > 1) {
          reject(Object.assign(new Error(`Selector matched ${matches.length} elements`), {
            expected: '1 element',
            actual: `${matches.length} elements`,
            repairs: repairSuggestions(selector),
          }));
          return;
        }
        if (matches.length === 1) {
          resolve(matches[0]);
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          reject(Object.assign(new Error('Element not found before timeout'), {
            expected: selectorLabel(selector),
            actual: 'not found',
            repairs: repairSuggestions(selector),
          }));
          return;
        }
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  function isVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    el.focus();
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function valueFor(step, params) {
    if (step.secret) {
      const name = step.paramName || 'secret';
      const value = params ? params[name] : undefined;
      if (value == null || value === '') {
        throw Object.assign(new Error(`Missing runtime value for secret "${name}". Enter it in Run Tests. It is not stored.`), {
          expected: `{{${name}}}`,
          actual: 'missing',
        });
      }
      return String(value);
    }
    return step.value == null ? '' : String(step.value);
  }

  async function executeStep(message) {
    const step = message.step || {};
    const timeoutMs = message.timeoutMs || 10000;
    const params = message.params || {};
    if (step.type === 'downloadLink') {
      const el = await waitForOne(step.selector, timeoutMs);
      if (!el.matches('a[download]') || el.target === '_blank') throw new Error('Unsupported download trigger. Use a direct same-origin link with a download attribute, not JavaScript, blob or multiple downloads.');
      return { ok: true, href: el.href };
    }
    if (step.type === 'click' || step.type === 'dblclick') {
      const el = await waitForOne(step.selector, timeoutMs);
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (step.type === 'dblclick') el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      else el.click();
      return { ok: true, actual: step.type === 'dblclick' ? 'double-clicked' : 'clicked' };
    }
    if (step.type === 'upload') return executeUpload(step, timeoutMs, message.file);
    if (step.type === 'input' || step.type === 'select') {
      const el = await waitForOne(step.selector, timeoutMs);
      const value = valueFor(step, params);
      setNativeValue(el, value);
      const actual = step.secret ? `filled {{${step.paramName || 'secret'}}}` : 'filled';
      if (!step.secret && el.value !== value && el.tagName !== 'SELECT') {
        return { ok: false, message: 'Field did not accept the value', expected: value, actual: el.value };
      }
      return { ok: true, actual };
    }
    if (step.type === 'checkbox') {
      const el = await waitForOne(step.selector, timeoutMs);
      const want = !!step.checked;
      if (!!el.checked !== want) el.click();
      if (!!el.checked !== want) {
        return { ok: false, message: 'Checkbox did not reach the requested state', expected: String(want), actual: String(!!el.checked) };
      }
      return { ok: true, actual: String(!!el.checked) };
    }
    if (step.type === 'radio') {
      const el = await waitForOne(step.selector, timeoutMs);
      el.click();
      if (!el.checked) return { ok: false, message: 'Radio did not become selected', expected: 'checked', actual: 'unchecked' };
      return { ok: true, actual: 'checked' };
    }
    if (step.type === 'submit') {
      const el = await waitForOne(step.selector, timeoutMs);
      if (el.tagName === 'FORM' && typeof el.requestSubmit === 'function') el.requestSubmit();
      else if (typeof el.click === 'function') el.click();
      else return { ok: false, message: 'This element cannot submit the form', actual: el.tagName || 'unknown' };
      return { ok: true, actual: 'submitted' };
    }
    if (step.type === 'wait' || step.type === 'assertExists') {
      await waitForOne(step.selector, timeoutMs);
      return { ok: true, actual: 'exists' };
    }
    if (step.type === 'assertVisible') {
      const el = await waitForOne(step.selector, timeoutMs);
      if (!isVisible(el)) return { ok: false, message: 'Element is not visible', expected: 'visible', actual: 'hidden' };
      return { ok: true, actual: 'visible' };
    }
    if (step.type === 'assertText') {
      const expected = step.expected || '';
      const el = await waitForOne(step.selector, timeoutMs);
      let actual = ASG.elementText(el);
      if (!expected) return { ok: false, message: 'Expected text was not set', expected: '', actual };
      const start = Date.now();
      while (Date.now() - start <= timeoutMs) {
        if (globalThis.__asgStop) return { ok: false, message: 'Execution stopped', actual: 'stopped' };
        actual = ASG.elementText(el);
        const ok = step.match === 'partial' ? actual.includes(expected) : actual === expected;
        if (ok) return { ok: true, actual };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { ok: false, message: 'Text did not match', expected, actual };
    }
    return { ok: false, message: `Unsupported step type "${step.type || ''}"`, actual: step.type || 'missing' };
  }

  async function executeUpload(step, timeoutMs, payload) {
    const el = await waitForOne(step.selector, timeoutMs);
    const inputType = el && el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
    if (!el || el.tagName !== 'INPUT' || inputType !== 'file') {
      return {
        ok: false,
        message: 'The target is not a file input. Browser replay does not open the system file dialog.',
        actual: el && el.tagName ? el.tagName : 'missing',
      };
    }
    const name = step.paramName || 'file';
    const bytes = bytesFromPayload(payload);
    if (!bytes || bytes.length < 1) {
      return {
        ok: false,
        message: `Choose the file for {{${name}}} in Run tests. It stays in memory for this run and is not stored.`,
        expected: step.fileName || '',
        actual: 'missing',
      };
    }
    const fileName = fileBaseName(payload.name || step.fileName || 'file');
    if (!fileName) {
      return { ok: false, message: 'The selected file has no name.', expected: step.fileName || '', actual: 'unnamed' };
    }
    let assigned = false;
    let reason = '';
    try {
      const file = new File([bytes], fileName, { type: payload.type || 'application/octet-stream' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      el.files = transfer.files;
      assigned = !!(el.files && el.files.length === 1 && el.files[0].name === fileName);
    } catch (error) {
      reason = error && error.message ? error.message : 'assignment failed';
    }
    if (!assigned) {
      return {
        ok: false,
        message: `The browser did not accept the file. Direct replay cannot open the system file dialog.${reason ? ` ${reason}` : ''}`,
        expected: fileName,
        actual: 'not set',
      };
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, actual: `selected ${fileName}` };
  }

  if (firstLoad) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || !message.type) return false;
      if (message.type === 'ping') {
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'recording-state') {
        applyState(message.state);
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'cancel-execution') {
        globalThis.__asgStop = true;
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'execute-step') {
        globalThis.__asgStop = false;
        executeStep(message).then(sendResponse).catch((error) => {
          sendResponse({
            ok: false,
            message: error.message || 'Step failed',
            expected: error.expected,
            actual: error.actual,
            repairs: error.repairs,
          });
        });
        return true;
      }
      return false;
    });
    document.addEventListener('click', onClick, true);
    document.addEventListener('dblclick', onDblClick, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('submit', onSubmit, true);
    window.addEventListener('pagehide', flushInput);
    window.addEventListener('__asgApiCall', onApi);
  }

  refresh();
})();
