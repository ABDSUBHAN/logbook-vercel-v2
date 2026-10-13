# Logbook Digitizer — Vercel version

A standalone website (no claude.ai account needed) for reading handwritten Fuel Consumption Book pages and FQ
meter photos with Claude, reviewing exceptions, and filling the Gas and Furnace FQ Excel sheet.

**How it fits Vercel's 4.5 MB request and response limits:** photos and PDFs never travel to the server whole.
The browser renders each PDF page and shrinks each photo to a page image of at most 3.8 MB before uploading.
Each Claude reading request is kept under 4.0 MB including Base64 encoding (normal book pages use about
0.2–1 MB). Record lists are paged (400 per response). People can still pick 10–20 MB phone photos; the
untouched original photo is not stored on this host.

**Security defaults (fail closed):**
* `APP_PASSWORD` (8+ characters) and `SECRET_KEY` (32+ characters) are **required**. If either is missing
  or too short, sign-in is refused and every data route answers `503 server_not_configured`.
* Page images are stored **only in a private Vercel Blob store**. If private storage is unavailable the
  upload fails with `503 storage_unavailable`; there is no fallback to public storage.
* Images are served only to signed-in users. Changing `APP_PASSWORD` or `SECRET_KEY` signs everybody out.
* The Anthropic API key stays on the server; it is never sent to browsers.

## What you need (all free to start)
* A **Vercel** account — <https://vercel.com> (Hobby plan).
* An **Anthropic API key** — <https://console.anthropic.com> → API keys (pay per page read; new accounts get
  a small free credit).

## Deploy — option 1: with the Vercel CLI (no GitHub needed)
1. Install Node.js 20+ (<https://nodejs.org>). Unzip this folder and open a terminal in it.
2. Run `npx vercel` → log in → accept the defaults ("Link to existing project?" No; project name e.g.
   `logbook-digitizer`; directory `./`). It prints a preview link.
3. In the Vercel dashboard, open the project:
   1. **Storage → Create → Blob** → name it → access **Private** → *Connect* to this project (adds
      `BLOB_READ_WRITE_TOKEN`). A public store will not work: uploads are refused by design.
   2. **Storage → Create → Upstash (Redis)** from the Marketplace → free plan → *Connect* to this project
      (adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
   3. **Settings → Environment Variables**, add for Production:
      * `ANTHROPIC_API_KEY` = your `sk-ant-...` key
      * `APP_PASSWORD` = the team password you will share (at least 8 characters)
      * `SECRET_KEY` = at least 32 random characters, e.g. the output of
        `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
4. Back in the terminal: `npx vercel --prod`. The printed `https://logbook-digitizer-....vercel.app`
   link is the one to share.
5. Open `<your link>/api/health`: it must show `"ok": true` (`security`, `database`, `images` and `claude`
   all `true`, `problems` empty). It lists the names of missing settings, never their values. Then open the
   link, sign in, and press **Try the sample book**.

## Deploy — option 2: from GitHub (no terminal)
Put this folder in a GitHub repository → on vercel.com *Add New → Project → Import* the repo → Deploy.
Then do step 3 above and click **Redeploy** (Deployments → ⋯ → Redeploy).

## Settings
| Variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY` | Turns on handwriting reading (kept on the server; never sent to browsers) |
| `APP_PASSWORD` | **Required.** Shared team password, 8+ characters |
| `SECRET_KEY` | **Required.** Signs login cookies, 32+ characters |
| `CLAUDE_MODEL` | Default `claude-sonnet-5-5` (listed as a current model ID in Anthropic's models overview) |
| `BLOB_READ_WRITE_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Added automatically when you connect the stores |

## Good to know
* Records live in Upstash Redis, page images in Vercel Blob. Both free tiers are plenty for a prototype.
  Download your Records (CSV/JSON) from the Records tab now and then.
* Page images are sent to Anthropic's API to be read. Use the Railway/own-server version if documents must
  stay on site.
* Each person signs in with their name + the team password; the name is saved with every review.
* Automated tests (not deployed; `.vercelignore`) run everything locally against fakes of Vercel, Upstash
  Redis, Vercel Blob and the Anthropic API. No real API is called.
  ```
  npm install                                   (installs @vercel/blob, used by the tests too)
  pip install pytest httpx fastapi uvicorn playwright openpyxl && playwright install chromium
  python -m pytest -q tests/test_api.py         (API: security settings, storage, limits, routes)
  python tests/e2e.py                           (browser: sign-in → sample book → review → Excel)
  ```
