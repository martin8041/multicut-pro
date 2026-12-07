# MultiCut Cloud

Metered cloud transcription for MultiCut Pro. The panel side is
`js/cloud.js` + `js/asr.js` in the panel; this folder is the server.

```
panel ──(license key)──> API (Cloudflare Worker) ── D1: licenses, sessions, usage, jobs
  │  opus upload ───────>        │                └─ R2: audio (deleted when the job ends), results (7 days)
  │  poll <─────────────         │
  │                     GPU worker(s) ── claim → download → tools/transcribe.py or sounds.py → result
```

- **Local work is never metered.** Only cloud jobs count against a plan's hours.
- **Quota is reserved up front**: a job reserves its length when created and is
  refused if it doesn't fit (`402 quota`), so parallel jobs can't overshoot.
  When it finishes it is charged the length the *worker measured*, not what the
  panel claimed. Failed and cancelled jobs cost nothing.
- **Plans** live in `src/plans.js` (`cloud_hours` per calendar month,
  concurrency, max job length). The store variant → plan map is the
  `PLAN_VARIANTS` var. Sound detection is charged at 0.25× (`KIND_COST`).
- **Licensing** is through Lemon Squeezy license keys (activate per machine,
  re-validated daily, 7-day grace if the store is down). Only a hash of the key
  is stored. `POST /v1/admin/license` issues comp/test keys.
- **GPU workers** are plain polling processes (`gpu_worker.py`). Claims are
  atomic, so any number can run. A job whose worker goes quiet for 3 min is
  requeued (3 attempts). A worker can be this PC, a rented GPU box, anything with
  CUDA + faster-whisper (+ torch/transformers for coughs).

## Problem reports and usage stats (`src/feedback.js`, panel `js/feedback.js`)

**Reports** (Settings → Report a problem; also suggested after any error). The
panel bundles:
- Premiere's XML export of the sequence. This is the same file the Fast engine
  reads, so it's the last run's copy, or a fresh export.
- The run's exact engine options and plan, the panel log, settings and timeline
  structure.
- 25 ms loudness per track (on by default, ~90 KB per track-hour; speech can't
  be recovered from it).
- Optionally the transcript.

Folder names become `<D1>`, `<D2>` (consistent within a report), the user name
is removed, and file names can be hashed too. Preview writes the readable JSON
to `%APPDATA%\MultiCutPro\reports`. Typical size is tens to hundreds of KB. No
license is needed to send one.

```bash
node tools/report.cjs list
node tools/report.cjs get MC-XXXXXX          # -> reports/MC-XXXXXX/{report.json, src.xml, job.json, log.txt}
node tools/report.cjs replay reports/MC-XXXXXX   # the panel's XML engine on their exact inputs -> out.xml
```
A replayable report is a ready-made fixture: copy `src.xml` + `lastRun.xmlOpts`
into `test/fixtures/xmeml` to keep the bug fixed.

**Usage stats** are opt-in (a one-time question, then Settings → Privacy). Each
run sends only choice-control values (selects, checkboxes, sliders, segmented
buttons, never text fields), coarse context (length bucket, track counts, fps,
engine), the result, undo-within-10-min, and per filler kind how many
auto-ticked suggestions were unticked. A random per-install id is the only
identifier, and it isn't linked to the license.

```bash
node tools/report.cjs stats 30
```
This shows each setting's values ranked by installs (each install counted once,
by its latest value), with the undo rate per value. A value people pick that
also gets undone a lot points to a bad default. For filler kinds, a high untick
rate means the default is too eager.

## Local test (what was run)

```bash
wrangler d1 execute multicut --local --file schema.sql
wrangler dev --local --port 8787          # .dev.vars: WORKER_TOKEN, ADMIN_TOKEN
node test/e2e.cjs <16k.wav> <ffmpeg>       # spawns a real gpu_worker.py
node test/feedback_e2e.cjs                 # stats aggregation + report send/get/replay
```

The e2e test covers comp-key sign-in, a cloud transcript with the same shape
as local, charging the measured length, a second big job refused while the
first holds its reservation, cancelling releasing it, and cloud cough
detection.

## Deploy (not done yet)

1. `wrangler d1 create multicut` → put the id in `wrangler.toml`; `wrangler r2 bucket create multicut-audio`
2. `wrangler d1 execute multicut --remote --file schema.sql`
3. `wrangler secret put WORKER_TOKEN` and `ADMIN_TOKEN` (long random strings)
4. Lemon Squeezy: product with license keys on, activation limit (e.g. 2), keys
   expire with the subscription. Put variant ids in `PLAN_VARIANTS`.
5. `wrangler deploy`, point a domain at it, set `DEFAULT_API` in the panel's `js/cloud.js`.
6. Run `python gpu_worker.py --api https://… --token …` on a GPU machine.

## Running cost (Nov 2026)

| | per audio hour |
|---|---|
| Own GPU worker, rented RTX 4090 serverless (~$0.72–1.08/GPU-h, ~1–2 GPU-min per audio hour with large-v3 incl. model load) | ~$0.02–0.04 |
| Groq whisper-large-v3-turbo | $0.04 |
| OpenAI Whisper API | ~$0.36 |
| This PC's 5090 as the worker | electricity |

A base user who uses all 10 h costs about $0.20–0.40 a month either way. The
reasons to run our own worker aren't price. It runs the exact local engine
(verbatim-filler prompt, word probabilities), it can run the cough model (no
API offers it), and it has no per-file size limits. Don't rent an always-on GPU
early (~$250–500/month idle). Use this PC or a serverless/spot GPU until volume
justifies it.
