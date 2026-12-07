// MultiCut Cloud API (Cloudflare Worker + D1 + R2).
//
// Panel:   POST /v1/activate {license_key, machine}     -> {token, account}
//          GET  /v1/me                                  -> account (plan + usage)
//          POST /v1/jobs {kind, seconds, opts, request_id?} -> {id} (reserves quota)
//          PUT  /v1/jobs/:id/audio   <opus/ogg body>    -> queued
//          GET  /v1/jobs/:id                            -> status / progress / result
//          POST /v1/jobs/:id/cancel
// GPU:     POST /v1/worker/claim {worker, kinds}        -> job | 204
//          Jobs require X-Job-Lease from claim.
//          GET  /v1/worker/jobs/:id/audio
//          POST /v1/worker/jobs/:id/heartbeat
//          POST /v1/worker/jobs/:id/progress {progress}
//          POST /v1/worker/jobs/:id/measure {seconds}
//          POST /v1/worker/jobs/:id/result {result}
//          POST /v1/worker/jobs/:id/fail {code, retry}
// Public:  POST /v1/report (gzip) / POST /v1/telemetry  (src/feedback.js)
// Admin:   POST /v1/admin/license {key, plan}           (comp / test keys)
//          GET  /v1/admin/reports[/:id], GET /v1/admin/settings
//
// Job audio is deleted on settlement and results expire after RESULT_DAYS.
// The scheduled handler retries object cleanup.
import { PLANS, KIND_COST, planForVariant, period } from './plans.js';
import { activateLicense, validateLicense } from './license-provider.js';
import { postReport, postTelemetry, listReports, getReport, setReportStatus, settingsStats } from './feedback.js';

const RESULT_DAYS = 7;
const REVALIDATE_MS = 24 * 3600e3;     // re-check the license with the store daily
const GRACE_MS = 7 * 24 * 3600e3;      // store unreachable: keep the last answer this long
const HEARTBEAT_MS = 3 * 60e3;         // running job silent this long -> requeue
const UPLOAD_MS = 60 * 60e3;           // reservation dropped if the upload never lands
const MAX_ATTEMPTS = 3;
const WORKER_ERRORS = new Set(['worker_failed', 'decode_failed', 'decode_timeout', 'too_long']);
const JOB_ERRORS = new Set([...WORKER_ERRORS, 'worker_timeout', 'upload_timeout', 'quota']);
const MAX_UPLOAD = 100 * 1024 * 1024;  // Workers request body limit (Free/Pro)

// ── helpers ────────────────────────────────────────────────────────
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
});
class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }
const fail = (status, msg, code) => { throw new HttpError(status, msg, code); };

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomToken(bytes = 32) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function body(req) { try { return (await req.json()) || {}; } catch (e) { return {}; } }
function bearer(req) { const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || ''); return m ? m[1].trim() : ''; }
function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

// ── accounts ────────────────────────────────────────────────────────
async function usageRow(env, licenseId, per) {
  await env.DB.prepare('INSERT OR IGNORE INTO usage (license_id, period) VALUES (?, ?)').bind(licenseId, per).run();
  return env.DB.prepare('SELECT used_s, reserved_s FROM usage WHERE license_id = ? AND period = ?').bind(licenseId, per).first();
}
async function account(env, lic) {
  const plan = PLANS[lic.plan], per = period();
  const u = await usageRow(env, lic.id, per);
  const quota = plan.cloud_hours * 3600;
  return {
    plan: lic.plan, plan_name: plan.name, status: lic.status, period: per,
    quota_s: quota, used_s: Math.round(u.used_s), reserved_s: Math.round(u.reserved_s),
    left_s: Math.max(0, Math.round(quota - u.used_s - u.reserved_s)),
    max_job_s: plan.max_job_hours * 3600
  };
}

const inactive = () => fail(403, 'Your subscription isn’t active on this install.', 'inactive');
const revalidate = () => fail(403, 'Couldn’t confirm your subscription. Open Settings → Account and sign in again.', 'revalidate');
const entitlement = (env, v, id) => v?.ok && id && v.instanceId === id && v.status === 'active'
  ? planForVariant(env, v.meta) : null;
const providerIds = meta => [String(meta.store_id), String(meta.product_id), String(meta.variant_id)];

function denyInstance(env, licenseId, instanceId) {
  return env.DB.prepare('UPDATE sessions SET checked_at = -1 WHERE license_id = ? AND instance_id = ?')
    .bind(licenseId, instanceId).run();
}

// Session token -> license (re-validated with the store once a day).
async function auth(req, env) {
  const tok = bearer(req);
  if (!tok) fail(401, 'Sign in with your license key first.', 'no_token');
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.instance_id, s.checked_at AS session_checked_at, s.store_id, s.product_id, s.variant_id, l.*
     FROM sessions s JOIN licenses l ON l.id = s.license_id WHERE s.token_hash = ?`
  ).bind(await sha256(tok)).first();
  if (!row) fail(401, 'This sign-in has expired. Enter your license key again.', 'bad_token');
  const now = Date.now();
  if (row.source === 'ls') {
    if (row.session_checked_at < 0 || !row.instance_id) inactive();
    let plan = planForVariant(env, row);
    if (!plan || now - row.session_checked_at >= REVALIDATE_MS) {
      const key = req.headers.get('x-license-key')?.trim();
      if (!key || await sha256(key) !== row.key_hash) revalidate();
      const v = await validateLicense(key, row.instance_id);
      if (v) {
        plan = entitlement(env, v, row.instance_id);
        if (!plan) {
          await denyInstance(env, row.id, row.instance_id);
          inactive();
        }
        const [saved] = await env.DB.batch([
          env.DB.prepare(`UPDATE sessions SET checked_at = ?, store_id = ?, product_id = ?, variant_id = ?
                           WHERE token_hash = ? AND checked_at >= 0`)
            .bind(now, ...providerIds(v.meta), row.token_hash),
          env.DB.prepare(`UPDATE licenses SET plan = ?, status = 'active' WHERE id = ? AND source = 'ls'
                           AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = ? AND checked_at = ?)`)
            .bind(plan, row.id, row.token_hash, now)
        ]);
        if (!saved.meta.changes) inactive();
      } else if (!plan || !row.session_checked_at || now - row.session_checked_at >= GRACE_MS) {
        revalidate();
      }
    }
    row.plan = plan;
    row.status = 'active';
  }
  if (row.status !== 'active' || !Object.hasOwn(PLANS, row.plan)) inactive();
  await env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').bind(now, row.token_hash).run();
  return row;
}

async function providerInstance(env, key, keyHash, machine, lic) {
  const lookup = () => env.DB.prepare('SELECT instance_id FROM license_installs WHERE key_hash = ? AND machine = ?')
    .bind(keyHash, machine).first();
  let saved = await lookup();
  if (!saved) {
    // Check the product before making a call that can consume an activation.
    const v = await validateLicense(key);
    if (!v) fail(503, 'Couldn’t reach the license provider. Try again shortly.', 'provider_unavailable');
    if (!v.ok || !['active', 'inactive'].includes(v.status) || !planForVariant(env, v.meta)) inactive();
    const lock = await env.DB.prepare('INSERT OR IGNORE INTO license_installs (key_hash, machine) VALUES (?, ?)')
      .bind(keyHash, machine).run();
    if (lock.meta.changes) {
      const a = await activateLicense(key, machine);
      if (a?.rejected) {
        await env.DB.prepare('DELETE FROM license_installs WHERE key_hash = ? AND machine = ? AND instance_id IS NULL')
          .bind(keyHash, machine).run();
        fail(403, 'That license activation was declined.', 'ls_rejected');
      }
      if (!a?.ok || !a.instanceId) fail(503, 'Activation could not be confirmed. Contact support if it persists.', 'activation_pending');
      await env.DB.prepare('UPDATE license_installs SET instance_id = ? WHERE key_hash = ? AND machine = ?')
        .bind(a.instanceId, keyHash, machine).run();
      return a;
    }
    saved = await lookup();
  }
  if (!saved?.instance_id) fail(409, 'Activation is pending on this install. Try again shortly.', 'activation_pending');
  const v = await validateLicense(key, saved.instance_id);
  if (!v) fail(503, 'Couldn’t reach the license provider. Try again shortly.', 'provider_unavailable');
  if (!entitlement(env, v, saved.instance_id)) {
    if (lic) await denyInstance(env, lic.id, saved.instance_id);
    inactive();
  }
  return v;
}

async function activate(req, env) {
  const b = await body(req);
  const key = typeof b.license_key === 'string' ? b.license_key.trim() : '';
  const install = typeof b.machine === 'string' ? b.machine.trim() : '';
  const machine = install && install.length <= 80 && !/[\u0000-\u001f\u007f]/.test(install) ? install : null;
  if (!key) fail(400, 'Enter your license key.', 'no_key');
  const keyHash = await sha256(key);
  let lic = await env.DB.prepare('SELECT * FROM licenses WHERE key_hash = ?').bind(keyHash).first();
  let instanceId = null, ids = [null, null, null];
  if (!lic || lic.source === 'ls') {
    if (!machine) fail(400, 'An install ID is required.', 'bad_machine');
    const a = await providerInstance(env, key, keyHash, machine, lic);
    instanceId = a.instanceId;
    const plan = entitlement(env, a, instanceId);
    if (!plan) inactive();
    ids = providerIds(a.meta);
    lic = await env.DB.prepare(`INSERT INTO licenses (key_hash, plan, status, source, checked_at, created_at)
      VALUES (?, ?, 'active', 'ls', 0, ?)
      ON CONFLICT(key_hash) DO UPDATE SET plan = excluded.plan, status = 'active' WHERE licenses.source = 'ls'
      RETURNING *`).bind(keyHash, plan, Date.now()).first();
    if (!lic) lic = await env.DB.prepare('SELECT * FROM licenses WHERE key_hash = ?').bind(keyHash).first();
  }
  if (lic.status !== 'active' || !Object.hasOwn(PLANS, lic.plan)) inactive();
  const token = randomToken(), now = Date.now();
  await env.DB.prepare(`INSERT INTO sessions (token_hash, license_id, instance_id, machine, created_at, last_seen,
    checked_at, store_id, product_id, variant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await sha256(token), lic.id, instanceId, machine, now, now, instanceId ? now : 0, ...ids).run();
  return json({ token, account: await account(env, lic) });
}

// ── jobs (panel side) ──────────────────────────────────────────────
const MODELS = ['large-v3', 'turbo', 'medium', 'small'];
function cleanOpts(kind, o) {
  o = o || {};
  if (kind === 'sounds') return { threshold: Math.min(0.9, Math.max(0.05, +o.threshold || 0.3)) };
  return {
    model: MODELS.includes(o.model) ? o.model : 'large-v3',
    language: /^[a-z]{2,3}$|^auto$/.test(o.language || '') ? o.language : 'auto',
    verbatim: o.verbatim !== false,
    hotwords: String(o.hotwords || '').slice(0, 500)
  };
}

async function createJob(req, env, lic) {
  const b = await body(req);
  const kind = b.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(KIND_COST, kind)) fail(400, 'Unknown job kind.', 'bad_kind');
  const plan = PLANS[lic.plan];
  const est = Math.max(10, +b.seconds || 0);
  if (est > plan.max_job_hours * 3600) fail(400, 'That audio is longer than ' + plan.max_job_hours + ' h; split it up.', 'too_long');
  const requestId = b.request_id ?? null;
  if (requestId !== null && (typeof requestId !== 'string' || !/^[\w-]{1,80}$/.test(requestId)))
    fail(400, 'Invalid job request ID.', 'bad_request_id');
  const now = Date.now(), per = period(now), cost = est * KIND_COST[kind], quota = plan.cloud_hours * 3600;
  const id = crypto.randomUUID(), opts = JSON.stringify(cleanOpts(kind, b.opts));
  const [, inserted, , existing, active, usage] = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO usage (license_id, period) VALUES (?, ?)').bind(lic.id, per),
    env.DB.prepare(`INSERT INTO jobs (id, license_id, period, kind, status, opts, est_s, reserved_s, created_at, updated_at, request_id)
      SELECT ?, license_id, period, ?, 'uploading', ?, ?, ?, ?, ?, ? FROM usage
      WHERE license_id = ? AND period = ? AND used_s + reserved_s + ? <= ?
        AND (SELECT COUNT(*) FROM jobs WHERE license_id = ? AND status IN ('uploading','queued','running')) < ?
      ON CONFLICT DO NOTHING`).bind(id, kind, opts, est, cost, now, now, requestId, lic.id, per, cost, quota, lic.id, plan.max_active),
    env.DB.prepare(`UPDATE usage SET reserved_s = reserved_s + ?
      WHERE license_id = ? AND period = ? AND EXISTS (SELECT 1 FROM jobs WHERE id = ?)`).bind(cost, lic.id, per, id),
    env.DB.prepare('SELECT id, kind, est_s, opts FROM jobs WHERE license_id = ? AND request_id = ?').bind(lic.id, requestId),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE license_id = ? AND status IN ('uploading','queued','running')`).bind(lic.id),
    env.DB.prepare('SELECT used_s, reserved_s FROM usage WHERE license_id = ? AND period = ?').bind(lic.id, per)
  ]);
  if (inserted.meta.changes) return json({ id, account: await account(env, lic) });
  const prior = existing.results[0];
  if (prior) {
    if (prior.kind !== kind || prior.est_s !== est || prior.opts !== opts)
      fail(409, 'This job request ID was already used.', 'request_conflict');
    return json({ id: prior.id, account: await account(env, lic) });
  }
  if (active.results[0].n >= plan.max_active) fail(429, 'Too many cloud jobs at once; wait for one to finish.', 'busy');
  const u = usage.results[0];
  const left = Math.max(0, quota - u.used_s - u.reserved_s);
  fail(402, 'Not enough cloud time left this month (' + Math.round(left / 60) + ' min left, this needs ' + Math.ceil(cost / 60) + ').', 'quota');
}

async function ownJob(env, lic, id) {
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id = ? AND license_id = ?').bind(id, lic.id).first();
  if (!j) fail(404, 'No such job.', 'no_job');
  return j;
}

function stageObject(env, key) {
  // Unsettled writes expire even if the request disconnects.
  return env.DB.prepare('INSERT INTO job_objects (key, delete_at) VALUES (?, ?)').bind(key, Date.now() + 2 * UPLOAD_MS).run();
}

async function deleteObject(env, key) {
  if (!key) return;
  try {
    await env.AUDIO.delete(key);
    await env.DB.prepare('DELETE FROM job_objects WHERE key = ?').bind(key).run();
  } catch (e) { console.error('R2 cleanup:', key, e); }
}

async function uploadAudio(req, env, lic, id) {
  const j = await ownJob(env, lic, id);
  if (j.status !== 'uploading' || j.created_at <= Date.now() - UPLOAD_MS) fail(409, 'This job no longer accepts audio.', 'state');
  const len = Number(req.headers.get('content-length'));
  if (!req.body || !Number.isSafeInteger(len) || len <= 0 || len > MAX_UPLOAD)
    fail(413, 'Audio must be under 100 MB.', 'size');
  const key = 'audio/' + id + '/' + crypto.randomUUID();
  await stageObject(env, key);
  try {
    await env.AUDIO.put(key, req.body, { httpMetadata: { contentType: req.headers.get('content-type') || 'audio/ogg' } });
  } catch (e) {
    await deleteObject(env, key);
    throw e;
  }
  const now = Date.now();
  const [accepted] = await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET status = 'queued', audio_key = ?, bytes = ?, updated_at = ?
                     WHERE id = ? AND status = 'uploading' AND created_at > ?`).bind(key, len, now, id, now - UPLOAD_MS),
    env.DB.prepare(`UPDATE job_objects SET delete_at = NULL WHERE key = ? AND
                     EXISTS (SELECT 1 FROM jobs WHERE id = ? AND audio_key = ?)`).bind(key, id, key)
  ]);
  if (!accepted.meta.changes) {
    await deleteObject(env, key);
    fail(409, 'This job no longer accepts audio.', 'state');
  }
  return json({ id, status: 'queued' });
}

async function getJob(env, lic, id) {
  const j = await ownJob(env, lic, id);
  const out = { id, kind: j.kind, status: j.status, progress: j.progress };
  if (j.status === 'failed') out.error = JOB_ERRORS.has(j.error) ? j.error : 'worker_failed';
  if (j.status === 'queued') {
    const ahead = await env.DB.prepare(`SELECT COUNT(*) n FROM jobs WHERE status = 'queued' AND created_at < ?`).bind(j.created_at).first();
    out.queue_position = ahead.n + 1;
  }
  if (j.status === 'done') {
    const obj = j.result_key && await env.AUDIO.get(j.result_key);
    out.result = obj ? await obj.json() : null;
    out.charged_s = j.charged_s;
  }
  return json(out);
}

// Both writes use the same transition predicate inside one transaction.
async function settle(env, id, status, { error = null, resultKey = null, lease, staleBefore, uploadBefore, unmeasured = false } = {}) {
  const now = Date.now();
  let guard = "j.id = ? AND j.status IN ('uploading','queued','running')";
  const args = [id];
  if (lease !== undefined) {
    guard = `j.id = ? AND j.status = 'running' AND j.lease IS ? AND j.heartbeat_at ${staleBefore !== undefined ? '<=' : '>'} ?`;
    args.push(lease, staleBefore ?? now - HEARTBEAT_MS);
  } else if (uploadBefore !== undefined) {
    guard = "j.id = ? AND j.status = 'uploading' AND j.created_at <= ?";
    args.push(uploadBefore);
  }
  if (resultKey) {
    guard += ' AND j.measured_s IS NOT NULL AND EXISTS (SELECT 1 FROM job_objects WHERE key = ? AND delete_at > ?)';
    args.push(resultKey, now);
  }
  if (unmeasured) guard += ' AND j.measured_s IS NULL';
  const charge = status === 'done' ? 'j.reserved_s' : '0';
  const [, settled] = await env.DB.batch([
    env.DB.prepare(`UPDATE usage AS u SET reserved_s = MAX(0, u.reserved_s - j.reserved_s), used_s = u.used_s + ${charge}
      FROM jobs j WHERE u.license_id = j.license_id AND u.period = j.period AND ${guard}`).bind(...args),
    env.DB.prepare(`UPDATE jobs AS j SET status = ?, charged_s = ${charge}, error = ?, updated_at = ?,
      lease = NULL, result_key = ?, progress = CASE WHEN ? = 'done' THEN 1 ELSE progress END
      WHERE ${guard} RETURNING audio_key`).bind(status, error, now, resultKey, status, ...args),
    env.DB.prepare(`UPDATE job_objects SET delete_at = ? WHERE key =
      (SELECT audio_key FROM jobs WHERE id = ? AND status = ? AND updated_at = ?)`).bind(now, id, status, now),
    env.DB.prepare(`UPDATE job_objects SET delete_at = ? WHERE key = ? AND
      EXISTS (SELECT 1 FROM jobs WHERE id = ? AND result_key = ?)`).bind(now + RESULT_DAYS * 86400e3, resultKey, id, resultKey)
  ]);
  if (!settled.meta.changes) return false;
  if (staleBefore === undefined && uploadBefore === undefined) await deleteObject(env, settled.results[0].audio_key);
  return true;
}

async function cancelJob(env, lic, id) {
  await ownJob(env, lic, id);
  if (await settle(env, id, 'cancelled')) return json({ id, status: 'cancelled' });
  return json({ id, status: (await ownJob(env, lic, id)).status });
}

// ── GPU workers ────────────────────────────────────────────────────
const LEASE = "id = ? AND status = 'running' AND lease = ? AND heartbeat_at > ?";
const staleLease = () => fail(409, 'The job lease is no longer active.', 'stale_lease');

function workerAuth(req, env) {
  if (!sameSecret(bearer(req), env.WORKER_TOKEN || '')) fail(401, 'bad worker token', 'worker');
}

async function claim(req, env) {
  const b = await body(req);
  const kinds = [...new Set((Array.isArray(b.kinds) ? b.kinds : Object.keys(KIND_COST))
    .filter(k => typeof k === 'string' && Object.hasOwn(KIND_COST, k)))];
  if (!kinds.length) return new Response(null, { status: 204 });
  const now = Date.now(), worker = String(b.worker || 'gpu').slice(0, 60), lease = randomToken();
  const ph = kinds.map(() => '?').join(',');
  const j = await env.DB.prepare(
    `UPDATE jobs SET status = 'running', worker = ?, lease = ?, attempts = attempts + 1, measured_s = NULL,
                     progress = 0, heartbeat_at = ?, updated_at = ?
     WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND kind IN (${ph}) ORDER BY created_at LIMIT 1)
     RETURNING id, kind, opts, est_s, attempts`
  ).bind(worker, lease, now, now, ...kinds).first();
  if (!j) return new Response(null, { status: 204 });
  return json({ id: j.id, kind: j.kind, opts: JSON.parse(j.opts), est_s: j.est_s, attempt: j.attempts, lease });
}

async function workerJob(env, id, lease) {
  if (!lease) staleLease();
  const j = await env.DB.prepare(`SELECT * FROM jobs WHERE ${LEASE}`).bind(id, lease, Date.now() - HEARTBEAT_MS).first();
  if (!j) staleLease();
  return j;
}

async function measure(env, j, lease, seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
    fail(400, 'A positive decoded duration is required.', 'bad_duration');
  if (j.measured_s !== null) {
    if (j.measured_s !== seconds) fail(409, 'Duration was already measured.', 'state');
    return json({ ok: true });
  }
  const lic = await env.DB.prepare('SELECT plan FROM licenses WHERE id = ?').bind(j.license_id).first();
  const plan = lic && Object.hasOwn(PLANS, lic.plan) ? PLANS[lic.plan] : null;
  const cost = Math.max(1, seconds) * KIND_COST[j.kind];
  let error = 'too_long';
  if (plan && seconds <= plan.max_job_hours * 3600) {
    const cutoff = Date.now() - HEARTBEAT_MS;
    const [, measured] = await env.DB.batch([
      env.DB.prepare(`UPDATE usage AS u SET reserved_s = u.reserved_s + ? - j.reserved_s
        FROM (SELECT * FROM jobs WHERE ${LEASE} AND measured_s IS NULL) AS j
        WHERE u.license_id = j.license_id AND u.period = j.period
          AND u.used_s + u.reserved_s + ? - j.reserved_s <= ?`)
        .bind(cost, j.id, lease, cutoff, cost, plan.cloud_hours * 3600),
      env.DB.prepare(`UPDATE jobs SET reserved_s = ?, measured_s = ? WHERE id = ? AND changes() = 1`)
        .bind(cost, seconds, j.id)
    ]);
    if (measured.meta.changes) return json({ ok: true });
    error = 'quota';
  }
  if (!await settle(env, j.id, 'failed', { lease, error, unmeasured: true })) {
    const active = await workerJob(env, j.id, lease);
    if (active.measured_s === seconds) return json({ ok: true });
    fail(409, 'Duration was already measured.', 'state');
  }
  fail(error === 'quota' ? 402 : 400, 'Decoded audio exceeds the job limit.', error);
}

async function workerOperation(req, env, id, operation) {
  const lease = req.headers.get('x-job-lease');
  if (!lease) staleLease();
  const b = operation === 'audio' || operation === 'heartbeat' ? {} : await body(req);
  const j = await workerJob(env, id, lease);
  if (operation === 'audio') {
    const obj = j.audio_key && await env.AUDIO.get(j.audio_key);
    if (!obj) fail(404, 'no audio', 'no_audio');
    return new Response(obj.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size) } });
  }
  const now = Date.now(), args = [id, lease, now - HEARTBEAT_MS];
  if (operation === 'measure') return measure(env, j, lease, b.seconds);
  if (operation === 'heartbeat' || operation === 'progress') {
    const progress = operation === 'progress' ? Math.min(1, Math.max(0, +b.progress || 0)) : null;
    const r = await env.DB.prepare(`UPDATE jobs SET progress = COALESCE(?, progress), heartbeat_at = ?, updated_at = ? WHERE ${LEASE}`)
      .bind(progress, now, now, ...args).run();
    if (!r.meta.changes) staleLease();
    return json({ status: 'running' });
  }
  if (operation === 'result') {
    if (!b.result) fail(400, 'no result', 'no_result');
    if (j.measured_s === null) fail(409, 'Measure decoded audio before submitting a result.', 'unmeasured');
    const key = 'result/' + id + '/' + j.attempts + '-' + crypto.randomUUID();
    await stageObject(env, key);
    try {
      await env.AUDIO.put(key, JSON.stringify(b.result), { httpMetadata: { contentType: 'application/json' } });
    } catch (e) {
      await deleteObject(env, key);
      throw e;
    }
    if (!await settle(env, id, 'done', { lease, resultKey: key })) {
      await deleteObject(env, key);
      staleLease();
    }
  } else if (b.retry === true && j.attempts < MAX_ATTEMPTS) {
    const r = await env.DB.prepare(`UPDATE jobs SET status = 'queued', worker = NULL, lease = NULL, updated_at = ? WHERE ${LEASE}`)
      .bind(now, ...args).run();
    if (!r.meta.changes) staleLease();
  } else {
    const error = WORKER_ERRORS.has(b.code) ? b.code : 'worker_failed';
    if (!await settle(env, id, 'failed', { lease, error })) staleLease();
  }
  return json({ ok: true });
}

// ── scheduled cleanup ───────────────────────────────────────────────
async function sweep(env) {
  // Keep the worst case within the free Worker subrequest budget.
  const now = Date.now(), heartbeatCutoff = now - HEARTBEAT_MS, uploadCutoff = now - UPLOAD_MS;
  const stale = await env.DB.prepare(`SELECT id, lease, attempts FROM jobs WHERE status = 'running' AND heartbeat_at <= ?
                                     ORDER BY heartbeat_at LIMIT 6`).bind(heartbeatCutoff).all();
  for (const j of stale.results) {
    if (j.attempts >= MAX_ATTEMPTS) await settle(env, j.id, 'failed', { lease: j.lease, staleBefore: heartbeatCutoff, error: 'worker_timeout' });
    else await env.DB.prepare(`UPDATE jobs SET status = 'queued', worker = NULL, lease = NULL, updated_at = ?
                              WHERE id = ? AND status = 'running' AND lease IS ? AND heartbeat_at <= ?`)
      .bind(now, j.id, j.lease, heartbeatCutoff).run();
  }
  const lost = await env.DB.prepare(`SELECT id FROM jobs WHERE status = 'uploading' AND created_at <= ?
                                    ORDER BY created_at LIMIT 6`).bind(uploadCutoff).all();
  for (const j of lost.results) await settle(env, j.id, 'failed', { uploadBefore: uploadCutoff, error: 'upload_timeout' });

  const objects = await env.DB.prepare('SELECT key FROM job_objects WHERE delete_at <= ? ORDER BY delete_at LIMIT 8').bind(Date.now()).all();
  for (const obj of objects.results) await deleteObject(env, obj.key);
  const reports = await env.DB.prepare('SELECT id FROM reports WHERE created_at < ? ORDER BY created_at LIMIT 8').bind(now - 90 * 86400e3).all();
  for (const r of reports.results) {
    try {
      await env.AUDIO.delete('reports/' + r.id + '.json.gz');
      await env.DB.prepare('DELETE FROM reports WHERE id = ?').bind(r.id).run();
    } catch (e) { console.error('Report cleanup:', r.id, e); }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE t < ? ORDER BY t LIMIT 500)').bind(now - 395 * 86400e3),
    env.DB.prepare('DELETE FROM rate WHERE k IN (SELECT k FROM rate WHERE day < ? ORDER BY day LIMIT 500)')
      .bind(new Date(now - 2 * 86400e3).toISOString().slice(0, 10))
  ]);
}

async function route(req, env) {
  const url = new URL(req.url), p = url.pathname, m = req.method;
  let mm;
  if (m === 'OPTIONS') return new Response(null, { headers: {
    'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PUT',
    'access-control-allow-headers': 'authorization,content-type,x-license-key,x-mc-version,x-mc-summary' } });
  if (p === '/v1/health') return json({ ok: true });
  // what the panel compares itself against (set the vars when releasing)
  if (p === '/v1/version' && m === 'GET') return json({ latest: env.LATEST_VERSION || null, url: env.LATEST_URL || null, notes: env.LATEST_NOTES || null });

  if (p === '/v1/activate' && m === 'POST') return activate(req, env);
  if (p === '/v1/report' && m === 'POST') return postReport(req, env, json, fail);
  if (p === '/v1/telemetry' && m === 'POST') return postTelemetry(req, env, json, fail);
  if (p === '/v1/me' && m === 'GET') { const lic = await auth(req, env); return json(await account(env, lic)); }
  if (p === '/v1/jobs' && m === 'POST') { const lic = await auth(req, env); return createJob(req, env, lic); }
  if ((mm = /^\/v1\/jobs\/([\w-]+)\/audio$/.exec(p)) && m === 'PUT') { const lic = await auth(req, env); return uploadAudio(req, env, lic, mm[1]); }
  if ((mm = /^\/v1\/jobs\/([\w-]+)\/cancel$/.exec(p)) && m === 'POST') { const lic = await auth(req, env); return cancelJob(env, lic, mm[1]); }
  if ((mm = /^\/v1\/jobs\/([\w-]+)$/.exec(p)) && m === 'GET') { const lic = await auth(req, env); return getJob(env, lic, mm[1]); }

  if (p.startsWith('/v1/worker/')) {
    workerAuth(req, env);
    if (p === '/v1/worker/claim' && m === 'POST') return claim(req, env);
    mm = /^\/v1\/worker\/jobs\/([\w-]+)\/(audio|progress|heartbeat|measure|result|fail)$/.exec(p);
    if (mm && m === (mm[2] === 'audio' ? 'GET' : 'POST')) return workerOperation(req, env, mm[1], mm[2]);
  }

  if (p.startsWith('/v1/admin/') && !sameSecret(bearer(req), env.ADMIN_TOKEN || '')) fail(401, 'bad admin token', 'admin');
  if (p === '/v1/admin/reports' && m === 'GET') return listReports(env, json);
  if ((mm = /^\/v1\/admin\/reports\/(MC-[A-Z0-9]+)$/.exec(p)) && m === 'GET') return getReport(env, mm[1], fail);
  if ((mm = /^\/v1\/admin\/reports\/(MC-[A-Z0-9]+)$/.exec(p)) && m === 'POST') return setReportStatus(req, env, mm[1], json);
  if (p === '/v1/admin/settings' && m === 'GET') return settingsStats(req, env, json);
  if (p === '/v1/admin/license' && m === 'POST') {
    const b = await body(req);
    if (typeof b.key !== 'string' || !b.key || typeof b.plan !== 'string' || !Object.hasOwn(PLANS, b.plan)) fail(400, 'key and a known plan required', 'bad');
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO licenses (key_hash, plan, status, source, checked_at, created_at) VALUES (?, ?, 'active', 'admin', ?, ?)
      ON CONFLICT(key_hash) DO UPDATE SET plan = excluded.plan, status = 'active', source = 'admin'`).bind(await sha256(b.key), b.plan, now, now).run();
    return json({ ok: true });
  }
  fail(404, 'not found', 'route');
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      console.error(e && e.stack || e);
      return json({ error: 'Server error.', code: 'server' }, 500);
    }
  },
  async scheduled(_ev, env) { await sweep(env); }
};
