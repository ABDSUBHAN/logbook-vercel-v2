# Deployment-blocker review: Vercel build

Scope: the existing `vercel-app` project. Fixes were made in place; the project structure is unchanged
(no files removed; two test files added).

## Results by requirement

| # | Requirement | Result |
|---|---|---|
| 1 | Confirmed model ID | `claude-sonnet-5-5` is listed as a current Claude API model ID in Anthropic's models overview (platform.claude.com/docs/en/about-claude/models/overview, checked 2026-10-13). It stays the default and can be overridden with `CLAUDE_MODEL`. A test asserts that requests use it. |
| 2 | No public Blob fallback | Removed. Uploads use `access: "private"` only; any failure returns `503 storage_unavailable` and nothing is stored. The test-only in-memory store (`LOCAL_BLOB`), which could have been switched on in production, is removed. Images are streamed only to signed-in users. |
| 3 | Required security variables | `APP_PASSWORD` (8+ characters) and `SECRET_KEY` (32+ characters) are required. If either is missing or too short, sign-in is refused and every data, image and Claude route returns `503 server_not_configured`. The old fallback that derived a signing key from other settings is removed. Sessions are bound to both values. |
| 4 | Request size with Base64 | **Bug found:** three images at the old 1.3 MB per-image cap become about 5.2 MB as Base64, over Vercel's 4.5 MB request limit. The adapter now gives each request a shared 2.85 MB raw budget (about 3.8 MB as Base64) and checks the final body (at most 4.0 MB) before sending. The server refuses bodies over 4.4 MB and images over 3.8 MB. Record lists are paged (400 per response) so responses also stay under 4.5 MB. |
| 5 | Components working together | Verified by the browser test: adapter, record routes, image routes, sign-in and sign-out, sample book, review and Excel. |
| 6 | Existing tests run, failures repaired, new tests added | `tests/e2e.py` was run and repaired. `tests/test_api.py` (new) adds tests for missing settings, failed private uploads and oversized requests, among others. |
| 7 | No real Anthropic calls in tests | All tests use `tests/mock_anthropic.py`; the key used is a fake string. |
| 8 | No keys in source | Scanned: no real keys. The only token-like string is the fake Blob test token in `tests/`. `/api/health` and `/api/me` never return secret values (tested). |

## Other problems found and fixed
* **Stale sync overwrote fresh results:** a background refresh could fetch records while saves were still in progress and overwrite newer statuses on screen. It showed "6 confirmed / 26 to review" instead of 16/16. The saved data was correct, but the screen could mislead. Snapshots fetched during saves are now discarded and fetched again.
* **No browser security headers:** added a Content-Security-Policy (no `eval`; framing blocked), `X-Frame-Options: DENY` and a Permissions-Policy. The browser test confirms the app runs under them with no violations.
* **Input validation on the Claude route:** at most 5 images; each must be valid Base64 JPEG/PNG/WebP/GIF and at most 5 MB decoded.

## Changed files
| File | Change |
|---|---|
| `api/index.mjs` | Required-settings check (fail closed); signing key from `SECRET_KEY` and `APP_PASSWORD`; private-only Blob with no fallback; `LOCAL_BLOB` removed; Content-Length checked before reading; request and image limits; paged collection route (`offset`, `next`, `total`); Claude route input validation; `/api/health` reports `security` and the names of missing settings. |
| `public/static/shim.js` | Shared Base64 budget for Claude requests plus a final size check; page images capped at 3.7 MB; reads paged collections; drops stale snapshots fetched during saves; sends the user to the sign-in page when the server is not configured; exposes `__lbdBuildSampleBody` for the size test. |
| `public/login.html` | Message when sign-in is disabled by missing settings; password field required. |
| `vercel.json` | Security headers (CSP, X-Frame-Options, Permissions-Policy). |
| `README.md` | Required settings, private-only Blob, size limits, health check, how to run the tests. |
| `tests/dev-server.mjs` | Applies `vercel.json` headers; enforces the 4.5 MB request and response limits; Redis fake gains `HKEYS` and `HMGET`; `NO_REDIS` option. |
| `tests/e2e.py` | Uses the private Blob fake instead of `LOCAL_BLOB`; avoids `eval` (CSP-safe); measures every Claude request size; worst-case Base64 check; checks for console and CSP errors; retries clicks on the live-updating review list. |
| `tests/mock-blob.mjs` | **New.** Local fake of the Vercel Blob HTTP API, driven by the real `@vercel/blob` SDK through `VERCEL_BLOB_API_URL`. It can simulate a store that only accepts public uploads and a suspended store, and it logs every upload's access level. |
| `tests/test_api.py` | **New.** 16 API tests (listed below). |
| `REVIEW_REPORT.md` | **New.** This report. |

## Tests that PASSED (run 2026-10-13 from a clean unzipped copy, after `npm install`)
API (`python -m pytest -v tests/test_api.py`): **16 passed**
* missing `APP_PASSWORD` → sign-in refused, data routes 503 (passed)
* missing `SECRET_KEY` → same (passed)
* too-short `SECRET_KEY` or `APP_PASSWORD` rejected (passed)
* forged, tampered and old-password sessions rejected; wrong password refused (passed)
* secrets never returned by `/api/health`, `/api/me` or static files (passed)
* security headers on static pages (passed)
* record routes: set, merge-update, get, delete, bad paths, 400 KB document refused, 450 records served in 2 pages (passed)
* database not connected reported as 503 (passed)
* private upload then signed-in read returns identical bytes; signed-out read refused (passed)
* failed private upload (public-only store) → 503, only private attempts, no public upload (passed)
* failed private upload (suspended store) → 503, no public upload (passed)
* no Blob store configured → upload refused (passed)
* wrong image type refused; image over 3.8 MB refused (passed)
* oversized Claude request: 4.4 MB body → JSON 413; 4.7 MB body → refused at the platform limit (passed)
* Claude route validation: 6 images, wrong type, invalid Base64 refused (passed)
* Claude call uses the server-side key and `claude-sonnet-5-5`; without a key → 503 (passed)

Browser (`python tests/e2e.py`): **18 of 18 checks passed** (and 3 more consecutive full runs passed)
* sign-in redirect, wrong password, sign-in, sign-out (passed)
* sample book: 8 pages, 32 values, 16 confirmed by cross-check, 16 to review (passed)
* largest real Claude request 0.93 MB; worst case 22 MB of images → 2.3 MB request (passed)
* all 8 page images stored privately; 17 review images load (passed)
* 13 MB photo accepted under the 4.5 MB limit (passed)
* arithmetic suggestion 9234419.404 offered; correction saved with the reviewer's name; machine value kept (passed)
* second user sees the shared records (passed)
* Excel: all 282 formulas kept, cells D32 and D34 correct (passed)
* no page, console or CSP errors (passed)

## Tests NOT run
* **Real Vercel deployment**: not possible from this environment (no route to Vercel and no account access). Rewrites, `maxDuration`, the real 4.5 MB limits and header behaviour were tested only through the local stand-in (`tests/dev-server.mjs`).
* **Real Vercel Blob and Upstash Redis**: tested only against local fakes that implement their HTTP protocols. The real `@vercel/blob` SDK code ran against the fake.
* **Real Anthropic API**: deliberately not called. Real handwriting accuracy, latency (`maxDuration` is 90 s) and cost are unmeasured.
* **HEIC photos, real phone browsers, low-bandwidth networks**: not tested.

## Deployment readiness
All automated tests pass. The code is ready for a **first deployment to a Vercel preview**, but not yet
confirmed production-ready. Before sharing the link, verify on the deployed preview:
1. `/api/health` shows `"ok": true`.
2. **Try the sample book** completes with one real Claude reading per page.
3. A phone photo uploads.
4. The Excel file downloads.
