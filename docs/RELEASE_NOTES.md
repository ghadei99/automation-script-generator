# Release notes

## 1.0.2 — 2 December 2026

- A file input records one file parameter and the file name. The local path and the file contents are not stored.
- Run tests asks for the file again. The bytes stay in memory for that run.
- Browser replay sets the file on the input. If the browser refuses, the step fails and says that the system file dialog was not opened.
- Playwright export uses `setInputFiles` with a path from the environment. Selenium uses `sendKeys` and Cypress uses `selectFile`, each with its own runtime path.
- The store package still disables remote AI planning. `dist/browser-test-recorder-1.0.0.zip` and `dist/browser-test-recorder-1.0.1.zip` are unchanged. `npm run package` writes `dist/browser-test-recorder-1.0.2.zip`.

## 1.0.1 — 26 November 2026

- Home shows saved-test and execution counts from extension storage, plus the latest run and whether recording is on.
- Test library searches by name, filters recorded and AI-created tests, and can rename, duplicate, delete, load, or open a saved test.
- A duplicate receives a new id. Deleting a test asks first and leaves past results in place.
- The store package still disables remote AI planning. `dist/browser-test-recorder-1.0.0.zip` is unchanged. `npm run package` writes `dist/browser-test-recorder-1.0.1.zip`.

## 1.0.0 — 26 November 2026

First public-release candidate. Not submitted to the Chrome Web Store.

- Results show the test name, date, duration, passed, failed, and skipped counts, and the run status.
- Download HTML Report writes a single file with its styles included. It opens locally and does not load a script or stylesheet from the network.
- Export result JSON writes a versioned report. Runtime passwords, tokens, request bodies, and failure screenshots are left out unless the user includes available screenshots.
- The store package disables Live AI and says so in the controller. The development tree still has Live AI.
- Icons at 16, 32, 48, and 128 pixels are included. `npm run package` builds `dist/browser-test-recorder-1.0.0.zip`.

A failed step is still a failed step. The report does not change that.
