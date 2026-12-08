# File automation 1.0.3

Download validation is optional and off until the user selects “Validate direct download links” in Recorder and grants `downloads`. It scopes a managed download to a direct same-origin `<a download>` in the selected tab/session. A `download` canonical step combines the locator/trigger with expected basename, extension, MIME (when available), terminal state, min/max bytes and timeout. No wait-after-click step is used.

## Why managed links

Chrome DownloadItem has no tabId. Guessing association using a global download event, URL/referrer or timing cannot reliably separate another tab downloading the same file. This implementation intercepts the default behaviour of the selected trusted link during opt-in recording and deliberately hands that one URL to chrome.downloads.download. Replay resolves the unique direct link and performs that same native download operation. It does not invoke arbitrary page click handlers or simulate their side effects. The returned ID is the correlation authority. Only that ID is polled; completion before the first poll is not missed. No global onCreated listener or download-history enumeration is installed. Other browser downloads are never monitored.

Supported: standard same-origin HTTP(S) links with download attribute, no query, hash, credentials or new-window target. JS handlers, blob/data URLs, cross-origin links, POST exports and multiple-download triggers are unsupported. A script-driven button must not be converted to a download and silently treated as equivalent. Ambiguous locators fail before initiation. The owned ID remains correlated during navigation. Duplicate disk filenames follow Chrome uniquify behaviour and can fail an exact basename expectation. A timeout/stop cancels only the owned ID; a late initiation ID is cancelled. Interrupted states never count as completed; users may explicitly expect interruption. No download ID yields a clear failure. Missing/revoked permission fails closed.

A recording step remains unresolved while observing its download, so service-worker death cannot turn pending metadata into an approved test. Active replay becomes interrupted on worker restart using existing runner recovery; it is not resumed or labelled passed. Existing controller keepalive and Chrome API polling reduce suspension risk. A file may continue as Chrome-owned after a crash; no filesystem cleanup is claimed.

## Data and export

Extension validation checks metadata only, not content correctness. Native Chrome MIME is compared only when configured; absent MIME fails that expectation explicitly. Stored/reported metadata contains basename, MIME, state, byte count and an enumerated error. Never absolute filename paths, URLs, headers or file bytes. Native Chrome saves to its normal configured download folder; the extension does not choose or inspect arbitrary filesystem locations.

Playwright registers waitForEvent('download') before the click, checks suggestedFilename and download.failure, awaits the actual file path privately for fs.stat, and optionally checks configured TXT/CSV contentIncludes. SAVE_DOWNLOADS=1 saves to the test-specific output directory. These local exported assertions are separate from extension metadata verification. A content expectation blocks extension execution rather than silently omitting the check. Playwright download events do not expose reliable MIME; export rejects configured MIME checks. Selenium/Cypress explicitly reject tests containing download actions; their other existing capabilities and REST Assured are retained.

## Policy and testing boundary

Reviewed 8 December 2026 against:
- https://developer.chrome.com/docs/extensions/reference/api/downloads
- https://developer.chrome.com/docs/extensions/reference/api/permissions
- https://developer.chrome.com/docs/webstore/program-policies/user-data-faq

Minimum new permission is optional downloads; no downloads.open, debugger, webRequest, filesystem or broad host permission is added. All observations stay local. Store-safe Mock AI remains unchanged; live AI stays disabled in store packages. Headless Chrome cannot approve the optional-permission dialog here. Real API tests provision downloads in a temporary test-only manifest and separately check production permission denial. The positive user-approval prompt needs a headed manual check before store distribution of downloads; the default store package therefore excludes this feature pending that check. A separate private package can include it with Mock AI only. No submission or approval is claimed.
