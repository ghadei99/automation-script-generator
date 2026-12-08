(function (root) {
  // Only IDs returned by our explicit download() call are ever queried. No global observer.
  function downloadMetadata(item) {
    const filename = String(item.filename || '').replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f]/g, '').slice(0, 180);
    return { filename, mime: /^[\w.+-]+\/[\w.+-]+$/.test(item.mime || '') ? item.mime : '',
      state: ['in_progress', 'complete', 'interrupted'].includes(item.state) ? item.state : 'unknown',
      bytes: Number.isFinite(item.fileSize) && item.fileSize >= 0 ? item.fileSize : Number(item.bytesReceived ?? item.bytes) || 0,
      error: /^[A-Z_]+$/.test(item.error || '') ? item.error : '' };
  }
  function checkDownload(actual, spec) {
    const errors = [];
    if (actual.state !== spec.state) errors.push(`state expected ${spec.state}, actual ${actual.state}`);
    if (spec.filename && actual.filename !== spec.filename) errors.push(`filename expected ${spec.filename}, actual ${actual.filename}`);
    if (spec.extension && !actual.filename.toLowerCase().endsWith('.' + spec.extension.toLowerCase())) errors.push(`extension expected .${spec.extension}`);
    if (spec.mime && actual.mime !== spec.mime) errors.push(`MIME expected ${spec.mime}, actual ${actual.mime || 'unavailable'}`);
    if (actual.bytes < spec.minBytes) errors.push(`size expected at least ${spec.minBytes} bytes, actual ${actual.bytes}`);
    if (spec.maxBytes != null && actual.bytes > spec.maxBytes) errors.push(`size expected at most ${spec.maxBytes} bytes, actual ${actual.bytes}`);
    return errors;
  }
  async function downloadFile(api, url, spec, options = {}) {
    if (!await api.permitted()) throw new Error('Download permission denied. Enable download validation in Recorder first.');
    const timeout = options.timeoutMs || 10000;
    const now = options.now || Date.now;
    const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    // Arm operation before initiating; polling by returned ID also catches immediate completion.
    const start = now();
    let id;
    let timer, expired = false;
    const initiation = Promise.resolve().then(() => api.start(url));
    initiation.then(lateId => { if (expired && Number.isInteger(lateId)) api.cancel(lateId).catch(() => {}); }, () => {});
    try {
      id = await Promise.race([initiation, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('timeout')); }, timeout); })]);
    } catch (_) {
      throw new Error(expired ? 'Download timed out before Chrome returned an ID; a late download will be cancelled' : 'Chrome could not start the linked download. No completion was verified.');
    } finally { clearTimeout(timer); }
    if (!Number.isInteger(id)) throw new Error('Chrome did not return a download ID.');
    while (now() - start < timeout) {
      if (options.shouldStop && options.shouldStop()) { await api.cancel(id).catch(() => {}); throw new Error('Download validation stopped'); }
      let items;
      try { items = await api.search(id); } catch (_) { throw new Error('Download permission revoked or metadata unavailable'); }
      const item = items.find((i) => i.id === id);
      if (item) {
        const actual = downloadMetadata(item);
        if (actual.state === 'complete' || actual.state === 'interrupted') {
          const errors = checkDownload(actual, spec);
          if (errors.length) throw Object.assign(new Error('Download validation failed: ' + errors.join('; ')), { expected: JSON.stringify(spec), actual: JSON.stringify(actual), download: actual });
          return { actual: JSON.stringify(actual), expected: JSON.stringify(spec), download: actual };
        }
      }
      await sleep(100);
    }
    await api.cancel(id).catch(() => {});
    throw Object.assign(new Error('Download timed out; no terminal completion was verified'), { expected: JSON.stringify(spec), actual: 'timeout' });
  }
  const api = { downloadMetadata, checkDownload, downloadFile };
  root.ASG = root.ASG || {}; Object.assign(root.ASG, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
