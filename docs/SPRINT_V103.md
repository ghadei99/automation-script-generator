# Test results — 8 December 2026

Implementation milestone: 79e0a657b9590e291728bdde40c08ca301aef8f1. Chrome/158.0.8127.108 on macOS.

- `npm test`: 61 total, 60 passed, 0 failed, 1 skipped (real-provider test; credentials not configured for this run).
- `node test/download-browser.mjs`: 17/17 passed using real Chrome. The capture/test manifest grants downloads at installation; the production manifest remains optional. Production permission denial was exercised separately. Positive optional approval UI is NOT verified in headless Chrome.
- `node scripts/capture-v103-demo.mjs`: 5/5 captured workflow checks passed: start, upload/download recording, full replay, actual wrong-filename failure, and full exported Playwright workflow with local TXT content verification.
- Standalone generated download Playwright test passed; the full generated business-workflow Playwright test also passed (1.1 seconds reported by runner). Existing exported login, shop and file-upload specs ran through their existing regression suites.

## Existing regressions

| Command | Actual result |
|---|---|
| `node test/acceptance.mjs` | 16 checks passed; 0 failed |
| `node test/ai-login.mjs` | 6 checks passed; 0 failed |
| `node test/ai-flow.mjs` | 4 checks passed; 0 failed |
| `node test/file-upload.mjs` | 6 checks passed; 0 failed |
| `node test/playwright-export.mjs` | 3 checks passed; 0 failed |
| `node test/shop.mjs` | 5 checks passed; 0 failed |
| `node test/persistence.mjs` | 3 checks passed; 1 failed |
| `node test/recorder-start.mjs` | 18 checks passed; 0 failed |
| `node test/screenshot.mjs` | 5 checks passed; 0 failed |
| `node test/library-ui.mjs` | 10 checks passed; 0 failed |
| `node test/runtime-secrets.mjs` | 5 checks passed; 0 failed |

AI-flow initially timed out. Diagnostic showed its edit removed the assertion target, so no runnable test had been saved; an unconditional message incorrectly claimed it had. The fixture now keeps `on data-testid=error` and positively checks saved storage before proceeding. No pass/fail expectation was removed. The final run passed 4/4; earlier failure logs remain in test-results/v103.

Persistence reports 3 passed and 1 failed extension-reload check even though the harness exits 0. It is the existing DevTools reload limitation: Chrome restart persistence passed, in-session extension reload did not. This is not reported as 4/4 or a clean all-green regression. Mid-download worker crash-resume is not supported; the existing runner marks active execution interrupted, and pending recordings remain unresolved.

## Dedicated download checks

- Chrome downloads permission provisioned in test-only manifest (optional prompt NOT verified): PASS
- Selected-tab download recording starts: PASS
- Direct link records atomic download with real filename: PASS
- Immediate TXT download replay completes: PASS
- CSV and reliable Chrome MIME metadata: PASS
- Filename mismatch is a real failure: PASS
- HTML JSON retain actual failure without paths: PASS
- Duplicate filename is detected: PASS
- Zero-byte real download fails nonempty rule: PASS
- Real slow download times out: PASS
- Actual Chrome interruption verified: PASS
- Unrelated tab download is never recorded: PASS
- Ambiguous multiple matching download links fail before initiation: PASS
- Blob and scripted download triggers explicitly unsupported: PASS
- Owned download ID survives navigation: PASS
- Production optional permission denial blocks actual run: PASS
- Generated Playwright TXT event, completion, size and content test executes: PASS

## Evidence boundaries

No provider call, external adoption, store approval or automatic file-content verification by the extension is claimed. Extension reports contain sanitized basenames, MIME, state, byte count and expected/actual values, with no downloaded bytes or absolute downloaded paths. Ambiguous targets, unsupported blob/JS triggers, permission denial, duplicate names, zero bytes and wrong names fail honestly. Native Chrome interruption was USER_CANCELED. Deterministic unit adapters additionally cover no download, revoked permission, stop, timeout, late-ID cancellation and metadata privacy.

A Playwright output-directory collision during initial harness development cleared the report working tree. Archived pre-existing report files were recovered from the separate evidence snapshot; subsequent tests used a dedicated nested output directory. This did not touch application source or older release ZIPs. The first business-video attempt failed because the running demo server and updated client were inconsistent; it is retained in artifacts/linkedin-demo-v103-attempt1. The final consistent capture passed.

## Release artifacts

Store-safe package: dist/browser-test-recorder-1.0.3.zip — downloads withheld, Live AI disabled.

Private package: dist/browser-test-recorder-1.0.3-private-downloads.zip — optional downloads enabled, Live AI disabled. Both were built, inspected and loaded in Chrome. Existing 1.0.0/1.0.1/1.0.2 ZIP checksums remained unchanged. No Web Store submission.

Video: artifacts/linkedin-demo-v103/advanced-demo.mp4; SHA-256 5afb0dba585346d3c1df5ac63fb8ec97e93d67dba27398b3222cc1627b04f618. All requested adjacent caption, thumbnail, review and test-summary files are present. Generated media and report trees are intentionally local ignored artifacts; reproducible capture/render scripts are committed.

Remaining release gate: verify the production optional downloads grant/denial dialog in headed Chrome. JS/blob/cross-origin/multiple-download triggers are unsupported; Selenium/Cypress download validation is explicitly unsupported; Playwright MIME checks are rejected rather than invented. Full extension reload inside the DevTools session remains unverified. No crash-resume of downloads is claimed.

## Artifact checksums

- Private downloads ZIP SHA-256: `cc4eb567a6115c92ab0209e8305e2f806e1a7699724a2171fb23c28cee5f3291`
- Store-safe ZIP SHA-256: `b4165c9c7e7b7b4f30db93e7dc44b138d1cdc66c06a3129b6029f24950301973`
- Both package feature gates were checked after loading in Chrome: the store package has no optional downloads permission and a disabled Recorder download control; the private package has optional downloads and an enabled control. Both have storeBuild=true and omit Live AI.

The video is captioned and intentionally silent. Capture tooling targets this macOS setup (installed Google Chrome, `/opt/homebrew/bin/ffmpeg`, `/opt/homebrew/bin/ffprobe`, Python with Pillow). Run `npm run video:capture`, then `npm run video:render`; the capture uses an isolated test-only permission-provisioned manifest and writes only local artifacts. Do not present that as exercising a production optional-permission approval dialog.
