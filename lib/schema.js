(function (root) {
  const STEP_TYPES = [
    'navigate', 'click', 'dblclick', 'input', 'checkbox', 'radio', 'select', 'submit', 'upload', 'download',
    'wait', 'assertVisible', 'assertText', 'assertUrl', 'assertExists',
  ];
  const SELECTOR_STRATEGIES = ['testid', 'ariaLabel', 'role', 'text', 'id', 'name', 'placeholder', 'css', 'label'];
  const BANNED = ['script', 'code', 'eval', 'javascript', 'functionBody'];

  function assertNoExecutableFields(value, label) {
    if (!value || typeof value !== 'object') return;
    for (const key of BANNED) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        throw new Error(`${label} cannot include executable field "${key}"`);
      }
    }
  }

  const TIERS = ['verified-contract', 'verified-attribute', 'verified-scoped', 'structural'];
  const VERIFIED = ['dom', 'accessibility', 'recorded'];

  function looksSensitive(value) {
    const text = String(value || '');
    if (/bearer\s+\S+/i.test(text)) return true;
    if (/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/.test(text)) return true;
    return false;
  }

  function cleanText(value, limit) {
    const text = String(value || '').slice(0, limit);
    return text && !looksSensitive(text) ? text : '';
  }

  function sanitizeFingerprint(fingerprint) {
    if (!fingerprint || typeof fingerprint !== 'object' || Array.isArray(fingerprint)) return undefined;
    const out = {};
    const tag = cleanText(fingerprint.tag, 40);
    if (tag) out.tag = tag;
    const role = cleanText(fingerprint.role, 40);
    if (role) out.role = role;
    const name = cleanText(fingerprint.name, 80);
    if (name) out.name = name;
    const context = cleanText(fingerprint.context, 120);
    if (context) out.context = context;
    if (fingerprint.attrs && typeof fingerprint.attrs === 'object' && !Array.isArray(fingerprint.attrs)) {
      const attrs = {};
      ['testid', 'id', 'name', 'placeholder', 'label', 'ariaLabel'].forEach((key) => {
        const value = cleanText(fingerprint.attrs[key], 80);
        if (value) attrs[key] = value;
      });
      if (Object.keys(attrs).length) out.attrs = attrs;
    }
    return Object.keys(out).length ? out : undefined;
  }

  function sanitizeCandidate(candidate) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    assertNoExecutableFields(candidate, 'Locator candidate');
    const strategy = String(candidate.strategy || '');
    if (!SELECTOR_STRATEGIES.includes(strategy)) return null;
    const out = { strategy, value: cleanText(candidate.value, 500) };
    const attr = cleanText(candidate.attr, 40);
    if (attr) out.attr = attr;
    const name = cleanText(candidate.name, 80);
    if (name) out.name = name;
    const tag = cleanText(candidate.tag, 40);
    if (tag) out.tag = tag;
    if (typeof candidate.unique === 'boolean') out.unique = candidate.unique;
    if (Number.isFinite(candidate.matchCount)) out.matchCount = candidate.matchCount;
    if (VERIFIED.includes(candidate.verified)) out.verified = candidate.verified;
    if (TIERS.includes(candidate.tier)) out.tier = candidate.tier;
    if (Number.isFinite(candidate.rank)) out.rank = Math.max(1, Math.min(4, Number(candidate.rank)));
    const explanation = cleanText(candidate.explanation, 180);
    if (explanation) out.explanation = explanation;
    if (typeof candidate.ref === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(candidate.ref)) out.ref = candidate.ref;
    return out;
  }

  function sanitizeReview(review) {
    if (!review || typeof review !== 'object' || Array.isArray(review)) return undefined;
    assertNoExecutableFields(review, 'Step review');
    const candidates = Array.isArray(review.candidates)
      ? review.candidates.map(sanitizeCandidate).filter(Boolean).slice(0, 8)
      : [];
    const matches = Array.isArray(review.matches)
      ? review.matches.slice(0, 6).map((match) => {
        if (!match || typeof match !== 'object') return null;
        const ref = typeof match.ref === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(match.ref) ? match.ref : '';
        const label = cleanText(match.label, 120);
        if (!ref && !label) return null;
        return { ref, label };
      }).filter(Boolean)
      : [];
    return {
      status: review.status === 'resolved' ? 'resolved' : 'unresolved',
      reason: cleanText(review.reason, 300),
      target: cleanText(review.target, 120),
      matches,
      candidates,
    };
  }

  function selectorPermitted(selector, review) {
    if (!review || !Array.isArray(review.candidates) || !review.candidates.length) return true;
    return review.candidates.some((candidate) => candidate.strategy === selector.strategy
      && candidate.value === selector.value
      && String(candidate.name || '') === String(selector.name || ''));
  }

  function legacyCandidate(selector) {
    const tier = selector.fragile || selector.strategy === 'css'
      ? (selector.fragile ? 'structural' : 'verified-scoped')
      : (['id', 'name', 'placeholder', 'text'].includes(selector.strategy) ? 'verified-attribute' : 'verified-contract');
    const candidate = {
      strategy: selector.strategy,
      value: selector.value,
      verified: 'recorded',
      tier,
      rank: { 'verified-contract': 1, 'verified-attribute': 2, 'verified-scoped': 3, structural: 4 }[tier],
      explanation: 'Recorded before backup locators were stored. This locator is unchanged.',
    };
    if (selector.attr) candidate.attr = selector.attr;
    if (selector.name) candidate.name = selector.name;
    if (selector.tag) candidate.tag = selector.tag;
    if (selector.ambiguous) candidate.unique = false;
    else if (Number.isFinite(selector.matchCount)) candidate.unique = selector.matchCount === 1;
    if (Number.isFinite(selector.matchCount)) candidate.matchCount = selector.matchCount;
    return candidate;
  }

  function sanitizeSelector(selector) {
    if (!selector || typeof selector !== 'object') return undefined;
    assertNoExecutableFields(selector, 'Selector');
    const strategy = String(selector.strategy || 'css');
    if (!SELECTOR_STRATEGIES.includes(strategy)) throw new Error(`Unsupported selector strategy "${strategy}"`);
    const out = { strategy, value: String(selector.value || '') };
    if (selector.attr) out.attr = String(selector.attr).slice(0, 40);
    if (selector.name) out.name = String(selector.name).slice(0, 200);
    if (selector.tag) out.tag = String(selector.tag).slice(0, 40);
    if (selector.uniqueCss) out.uniqueCss = String(selector.uniqueCss).slice(0, 500);
    if (selector.explicit) out.explicit = true;
    if (selector.exact === false) out.exact = false;
    if (selector.ambiguous) out.ambiguous = true;
    if (selector.fragile) out.fragile = true;
    if (Number.isFinite(selector.matchCount)) out.matchCount = selector.matchCount;
    if (selector.warning) out.warning = String(selector.warning).slice(0, 300);
    if (VERIFIED.includes(selector.verified)) out.verified = selector.verified;
    if (TIERS.includes(selector.tier)) out.tier = selector.tier;
    if (Number.isFinite(selector.rank)) out.rank = Math.max(1, Math.min(4, Number(selector.rank)));
    const explanation = cleanText(selector.explanation, 180);
    if (explanation) out.explanation = explanation;
    if (selector.selected) out.selected = true;
    const fingerprint = sanitizeFingerprint(selector.fingerprint);
    if (fingerprint) out.fingerprint = fingerprint;
    const candidates = Array.isArray(selector.candidates)
      ? selector.candidates.map(sanitizeCandidate).filter(Boolean).slice(0, 8)
      : [];
    out.candidates = candidates.length ? candidates : [legacyCandidate(out)];
    return out;
  }

  function sanitizeDownload(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Download expectations must be an object');
    assertNoExecutableFields(value, 'Download');
    const filename = String(value.filename || '').trim();
    if (/[\\/\u0000-\u001f]/.test(filename) || filename.length > 180) throw new Error('Expected filename must be a basename, never a local path');
    const state = value.state === 'interrupted' ? 'interrupted' : 'complete';
    const extension = String(value.extension || '').replace(/^\./, '').slice(0, 16);
    if (extension && !/^[a-z0-9]+$/i.test(extension)) throw new Error('Invalid filename extension');
    const mime = String(value.mime || '').trim().slice(0, 100);
    if (mime && !/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new Error('Invalid MIME type');
    const minBytes = value.minBytes == null ? (state === 'complete' ? 1 : 0) : Number(value.minBytes);
    const maxBytes = value.maxBytes == null || value.maxBytes === '' ? null : Number(value.maxBytes);
    if (!Number.isSafeInteger(minBytes) || minBytes < 0 || (maxBytes != null && (!Number.isSafeInteger(maxBytes) || maxBytes < minBytes))) throw new Error('Invalid download byte limits');
    const out = { filename, extension, mime, state, minBytes, maxBytes };
    // Local Playwright exports only. Extension never reads file bytes.
    if (typeof value.contentIncludes === 'string' && value.contentIncludes) {
      if (!['txt', 'csv'].includes(extension.toLowerCase())) throw new Error('Content assertion requires TXT or CSV');
      out.contentIncludes = value.contentIncludes.slice(0, 1000);
    }
    return out;
  }

  function sanitizeStep(step, index) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`Step ${index + 1} is not an object`);
    assertNoExecutableFields(step, `Step ${index + 1}`);
    if (!STEP_TYPES.includes(step.type)) throw new Error(`Step ${index + 1} has unsupported type "${step.type}"`);
    const out = {
      id: String(step.id || `step-${index + 1}`).slice(0, 80),
      type: step.type,
    };
    if (step.type === 'download') out.download = sanitizeDownload(step.download);
    const selector = sanitizeSelector(step.selector);
    if (selector) out.selector = selector;
    if (typeof step.url === 'string') out.url = step.url.slice(0, 2000);
    if (out.type === 'upload') {
      out.file = true;
      out.paramName = fileParamName(step);
      const fileName = fileBaseName(step.fileName);
      if (fileName) out.fileName = fileName;
    } else if (step.secret) {
      out.secret = true;
      out.paramName = secretParamName(step);
    } else if (typeof step.value === 'string') {
      out.value = step.value.slice(0, 4000);
    }
    if (typeof step.checked === 'boolean') out.checked = step.checked;
    if (typeof step.expected === 'string') out.expected = step.expected.slice(0, 2000);
    if (step.match === 'partial' || step.match === 'exact') out.match = step.match;
    if (typeof step.warning === 'string' && step.warning) out.warning = step.warning.slice(0, 300);
    if (step.proposed) out.proposed = true;
    if (typeof step.textSnapshot === 'string' && step.textSnapshot) out.textSnapshot = step.textSnapshot.slice(0, 200);
    if (Number.isFinite(Number(step.timeoutMs))) out.timeoutMs = Math.max(0, Math.min(120000, Number(step.timeoutMs)));
    if (Number.isFinite(Number(step.recordedAt))) out.recordedAt = Number(step.recordedAt);
    if (typeof step.elementRef === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(step.elementRef)) out.elementRef = step.elementRef;
    const review = sanitizeReview(step.review);
    if (review) out.review = review;
    if (out.selector && out.review && !selectorPermitted(out.selector, out.review)) {
      delete out.selector;
      out.warning = out.warning || 'That locator is not a verified candidate on the open page.';
    }
    const needsTarget = !['navigate', 'assertUrl'].includes(out.type);
    const missingExpected = (out.type === 'assertText' || out.type === 'assertUrl') && !String(out.expected || '').trim();
    const managed = step.unresolved === true || !!out.elementRef || !!out.review;
    if (managed && ((needsTarget && !out.selector) || missingExpected)) out.unresolved = true;
    if (out.type === 'download' && step.unresolved === true) out.unresolved = true;
    return out;
  }

  function sanitizeSteps(steps) {
    if (!Array.isArray(steps)) throw new Error('Steps must be an array');
    if (steps.length > 500) throw new Error('A test can contain at most 500 steps');
    return steps.map(sanitizeStep);
  }

  function secretParamName(step) {
    const name = String((step && step.paramName) || 'secret').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
    return name || 'secret';
  }

  function fileBaseName(value) {
    const text = String(value || '').replace(/\\/g, '/');
    const base = text.split('/').pop() || '';
    const clean = base.replace(/[\u0000-\u001f]/g, '').slice(0, 180);
    if (!clean || clean === '.' || clean === '..') return '';
    return clean;
  }

  function fileParamName(step) {
    const name = String((step && step.paramName) || 'file').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
    return name || 'file';
  }

  function listFileParams(steps) {
    const names = [];
    for (const step of steps || []) {
      if (!step || step.type !== 'upload') continue;
      const name = fileParamName(step);
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  function missingFileParams(steps, files) {
    const supplied = files && typeof files === 'object' ? files : {};
    return listFileParams(steps).filter((name) => {
      const file = supplied[name];
      const bytes = file && file.bytes;
      const length = bytes && typeof bytes.length === 'number' ? bytes.length : 0;
      return length < 1;
    });
  }

  function missingFileMessage(names) {
    const label = (names || []).map((name) => `"${name}"`).join(', ');
    const noun = names && names.length === 1 ? 'file' : 'files';
    return `Choose the ${noun} ${label} in Run tests before starting. Nothing was run. The file stays in memory for this run and is not stored.`;
  }

  function listSecretParams(steps) {
    const names = [];
    for (const step of steps || []) {
      if (!step || !step.secret) continue;
      const name = secretParamName(step);
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  function missingSecretParams(steps, params) {
    const supplied = params && typeof params === 'object' ? params : {};
    return listSecretParams(steps).filter((name) => supplied[name] == null || String(supplied[name]) === '');
  }

  function missingSecretMessage(names) {
    const label = (names || []).map((name) => `"${name}"`).join(', ');
    const noun = names && names.length === 1 ? 'secret' : 'secrets';
    return `Enter the runtime ${noun} ${label} in Run tests before starting. Nothing was run. These values are not stored.`;
  }

  function validatePlan(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Plan must be an object');
    assertNoExecutableFields(input, 'Plan');
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('Plan title is required');
    if (!Array.isArray(input.cases) || input.cases.length === 0) throw new Error('Plan needs at least one case');
    if (input.cases.length > 8) throw new Error('Plan has too many cases');
    const cases = input.cases.map((testCase, index) => {
      if (!testCase || typeof testCase !== 'object') throw new Error(`Case ${index + 1} is not an object`);
      assertNoExecutableFields(testCase, `Case ${index + 1}`);
      if (typeof testCase.name !== 'string' || !testCase.name.trim()) throw new Error(`Case ${index + 1} needs a name`);
      const steps = sanitizeSteps(testCase.steps).map((step) => ({ ...step, proposed: true }));
      if (!steps.length) throw new Error(`Case ${index + 1} has no steps`);
      return { name: testCase.name.trim().slice(0, 120), steps };
    });
    return {
      title: input.title.trim().slice(0, 140),
      summary: typeof input.summary === 'string' ? input.summary.slice(0, 500) : '',
      source: input.source === 'live' ? 'live' : 'mock',
      proposed: true,
      cases,
    };
  }

  const api = {
    STEP_TYPES,
    sanitizeDownload,
    sanitizeSelector,
    sanitizeStep,
    sanitizeSteps,
    secretParamName,
    listSecretParams,
    missingSecretParams,
    missingSecretMessage,
    fileParamName,
    listFileParams,
    missingFileParams,
    missingFileMessage,
    validatePlan,
  };
  root.ASG = root.ASG || {};
  Object.assign(root.ASG, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
