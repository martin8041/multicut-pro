# MultiCut Pro launch checklist

Do these in order: each step needs something from the one before. Commands run in
PowerShell from `Y:\claude\multicut-cloud` unless noted.

## 1. Check the name (before buying anything)
1. USPTO: <https://tmsearch.uspto.gov>. Search `MULTICUT` and `MULTI CUT`, filtered to
   classes 9 (downloadable software) and 42 (online software/services). Look for
   live marks.
2. EU/UK: <https://www.tmdn.org/tmview>, same search.
3. Search Adobe Exchange, aescripts.com and Google for "MultiCut" video tools.
4. If anything close is live in class 9/42 for video software, rename now. Renaming
   later means a new domain, site, store and panel id.

## 2. Domain and support email
1. Cloudflare dashboard → Domain Registration → Register: buy the domain
   (e.g. `multicut.pro`). It's sold at cost and the DNS lands in the same account the
   Worker deploys to.
2. Email → Email Routing → enable → add `support@<domain>` forwarding to your own
   inbox. Verify the forward.

## 3. Deploy the API (Cloudflare Worker + D1 + R2)
```
npm install
.\wr.cmd login
.\wr.cmd d1 create multicut
```
Copy the printed `database_id` into `wrangler.toml` (replacing the zeros).
```
.\wr.cmd r2 bucket create multicut-audio
.\wr.cmd d1 execute multicut --remote --file schema.sql
```
For an existing database initialized with the original schema, apply
`migrations/001_prelaunch.sql` once in place of the new schema. Pause submissions
and drain in-flight uploads and GPU jobs before the upgrade. Start the updated
GPU worker with the updated API.
Make two long random secrets (run this twice and keep both, e.g. in your password manager):
```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
```
.\wr.cmd secret put WORKER_TOKEN
.\wr.cmd secret put ADMIN_TOKEN
```
Add the API's own address to `wrangler.toml` (top level, under `main`):
```toml
routes = [{ pattern = "api.<domain>", custom_domain = true }]
```
Deploy and check it answers:
```
.\wr.cmd deploy
```
```
curl.exe https://api.<domain>/v1/health
```
Generate a unique random comp license and keep it in your password manager:
```powershell
$compKey = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
Invoke-RestMethod -Method Post -Uri 'https://api.<domain>/v1/admin/license' `
  -Headers @{ Authorization = 'Bearer <ADMIN_TOKEN>' } -ContentType 'application/json' `
  -Body (@{ key = $compKey; plan = 'dev' } | ConvertTo-Json -Compress)
```

## 4. Choose a payment provider and license fulfillment
Lemon Squeezy stopped accepting new store sign-ups on November 16, 2026.
It stops processing transactions, including subscription renewals, on March 31,
2027. Choose a replacement provider before the paid launch.
[Lemon Squeezy migration notice](https://docs.lemonsqueezy.com/migration)

For verification against an existing Lemon Squeezy store:
1. Use the store in test mode, with a separate Worker environment and allowlist.
2. Products → New product "MultiCut Pro":
   - Pricing: **Subscription**, $9.50, monthly.
   - Turn on **Generate license keys**, **activation limit 2**, length **unlimited**
     (for subscriptions the key follows the subscription; confirm in step 4.5).
   - Description and image from the landing page.
3. Copy the **store ID**, **product ID**, and **variant ID**. In `wrangler.toml`:
   `PLAN_PRODUCTS = '{"<store id>":["<product id>"]}'` and
   `PLAN_VARIANTS = '{"<variant id>":"base"}'` → `.\wr.cmd deploy`.
4. Copy the product's **checkout link** (Share → checkout URL). It becomes the Buy URL.
5. Test mode on → buy it with Lemon Squeezy's test card → you get a license key by
   email. Sign in with it in the panel (step 5) and check Settings → Account shows
   "MultiCut Pro — licensed". Then cancel that test subscription and confirm that once
   it ends, the key's status turns expired/disabled in Lemon Squeezy and the panel shows
   "subscription isn't active" on the first refresh that revalidates, or on
   sign-in. For an activation stuck as pending, reconcile the install's saved
   row with the provider's instance list before clearing or updating it.

## 5. Point the panel at the real services and rebuild
In the panel repo (`C:\Users\you\Downloads\com.multicutpro.panel`):
- `js/cloud.js`: `DEFAULT_API = 'https://api.<domain>'`
- `js/license.js`: `BUY_URL = '<checkout link from step 4>'`

Then build (`--release` refuses to build if either address is still empty):
```
node build/build.js --release
```
Commit, then test the new `dist\MultiCutPro-<ver>-Setup.exe` on a second PC or a
Windows VM without Python. It should install, the trial should start, a test key should
sign in, and a filler transcription should download the model and run.

## 6. GPU worker (cloud transcription)
Start with this PC; jobs wait in line ("waiting for a GPU") while it's off.
1. In `worker\`, copy `worker.example.cmd` to `worker.cmd` (git-ignored: it holds the token)
   and fill in `MC_API` and `MC_WORKER_TOKEN`.
2. Start it hidden at every logon (no admin needed):
   ```
   powershell -ExecutionPolicy Bypass -File worker\install-task.ps1
   ```
   It restarts itself if it crashes and logs to `worker\logs\worker.log`.
   `install-task.ps1 -Remove` stops and removes it.
3. Later, when volume justifies it: rent a GPU (RunPod/Vast serverless or spot). Install
   faster-whisper (+ torch/transformers for coughs) and run the same `gpu_worker.py` with
   the same env vars. Any number of workers can run at once.

## 7. Website live
1. In `Y:\claude\multicut-site`, fill every `[bracket]` (name, address, support email,
   date, activation count, refund days) to match Lemon Squeezy.
2. Point the buttons to real targets: `href="download"` → the Setup.exe (copy it into
   `multicut-site\download\`), `href="buy"` → the checkout link.
3. Deploy:
   ```
   .\wr.cmd pages deploy ..\multicut-site --project-name multicut-site
   ```
   Pages project → Custom domains → add `<domain>`.
4. Set `LATEST_URL` in `wrangler.toml` to the download URL → `.\wr.cmd deploy`.

## 8. Legal review
- Have someone read `privacy.html` and `terms.html` before the store goes live.
  Options: a lawyer's flat-fee review of both pages (~$200–500), or compare against a
  generator such as Termly/iubenda and keep the specifics.
- Things to confirm: the processors you name (Cloudflare, Lemon Squeezy) are listed; the
  refund window matches Lemon Squeezy's setting; contact address; governing law.
- Lemon Squeezy is merchant of record: it charges and remits sales tax/VAT, so you don't
  register for those yourself.

## 9. Activate the store and launch
1. Complete verification and configure payouts with the provider chosen in step 4.
   Check that the live site has pricing, terms, privacy, and refund pages.
2. Test mode off. Buy it yourself once for real, then refund it.
3. Beta: give 5–10 editors comp keys (step 3's admin call, plan `base`). Watch
   `node tools/report.cjs list` and `node tools/report.cjs stats`.
4. Launch.

## Before launch: mirror the downloads
The panel downloads the NVIDIA engine and (if missing) ffmpeg from GitHub release URLs,
pinned by checksum in the panel's `js/asr.js`. Those URLs aren't yours and FFmpeg's builds
are deleted after two years. Upload both zips to your own R2 bucket and point
`GPU_ENGINE.url` and `FFMPEG.url` at them (the checksums stay the same).

## Optional
- Code-sign `Setup.exe` (removes the SmartScreen "unknown publisher" warning): an OV
  code-signing certificate, ~$200–400/yr, then `signtool sign` in `build/build.js`.
