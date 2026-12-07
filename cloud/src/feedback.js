// Problem reports + anonymous usage stats (see the panel's js/feedback.js).
//
//   POST /v1/report     gzip body (<= 10 MB), headers X-MC-Version / X-MC-Summary -> { id }
//   POST /v1/telemetry  { tid, v, events: [{ t, ev, ... }] } (<= 64 KB)
//   GET  /v1/admin/reports              -> recent reports
//   GET  /v1/admin/reports/:id          -> the gzipped report
//   POST /v1/admin/reports/:id {status}
//   GET  /v1/admin/settings?days=30     -> what people actually use, per setting
//
// Neither public endpoint needs a license: reports must work for someone
// whose sign-in is what broke. Abuse is capped per (hashed) IP per day.

const REPORT_MAX = 10 * 1024 * 1024;
const TELEMETRY_MAX = 64 * 1024;
const LIMITS = { report: 20, telemetry: 300 };

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

// IP hashed with the day, so counters can't be joined across days or back to anyone
async function overLimit(req, env, kind) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const d = day();
  const k = kind + ':' + (await sha256(d + ip + (env.ADMIN_TOKEN || ''))).slice(0, 24);
  const r = await env.DB.prepare(`INSERT INTO rate (k, day, n) VALUES (?, ?, 1)
    ON CONFLICT(k) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n`).bind(k, d, LIMITS[kind]).first();
  return !r;
}

function reportId() {
  const A = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';      // no 0/O/1/I: read aloud over email
  const b = crypto.getRandomValues(new Uint8Array(6));
  return 'MC-' + [...b].map(x => A[x % A.length]).join('');
}

function checkLength(req, max, fail) {
  const raw = req.headers.get('content-length');
  if (raw !== null && (!/^\d+$/.test(raw) || Number(raw) > max))
    fail(413, 'Request body is too large.', 'size');
}

async function readBody(req, max, fail) {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        fail(413, 'Request body is too large.', 'size');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

const versionOk = v => typeof v === 'string' && /^(?:[a-z0-9][a-z0-9.+_-]{0,19}|\?|)$/i.test(v);

export async function postReport(req, env, json, fail) {
  checkLength(req, REPORT_MAX, fail);
  const version = req.headers.get('x-mc-version') || '';
  const rawSummary = req.headers.get('x-mc-summary') || '';
  if (!versionOk(version) || rawSummary.length > 2400) fail(400, 'Invalid report metadata.', 'metadata');
  let summary;
  try { summary = decodeURIComponent(rawSummary); }
  catch (e) { fail(400, 'Invalid report metadata.', 'metadata'); }
  if (summary.length > 200 || /[\u0000-\u001f\u007f]/.test(summary)) fail(400, 'Invalid report metadata.', 'metadata');
  if (await overLimit(req, env, 'report')) fail(429, 'Too many reports today from here.', 'rate');
  const buf = await readBody(req, REPORT_MAX, fail);
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) fail(400, 'Report must be gzipped JSON.', 'format');
  const id = reportId(), key = 'reports/' + id + '.json.gz';
  // Reserve the ID and the retention record before writing the object.
  const row = await env.DB.prepare('INSERT OR IGNORE INTO reports (id, created_at, version, summary, bytes) VALUES (?, ?, ?, ?, ?)')
    .bind(id, Date.now(), version, summary, buf.length).run();
  if (!row.meta.changes) fail(503, 'Please retry sending the report.', 'retry');
  try {
    await env.AUDIO.put(key, buf, { httpMetadata: { contentType: 'application/gzip' } });
  } catch (e) {
    try {
      await env.AUDIO.delete(key);
      await env.DB.prepare('DELETE FROM reports WHERE id = ?').bind(id).run();
    } catch (cleanup) { console.error('Report cleanup:', id, cleanup); }
    throw e;
  }
  return json({ id });
}

const TABS = new Set(['workflow', 'silence', 'multicam', 'fillers', 'captions', 'retake']);
const ERROR_CODES = new Set([
  'LICENSE_REQUIRED', 'NO_FFMPEG', 'NO_SEQUENCE', 'NOT_CONNECTED', 'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'ETIMEDOUT', 'RUN_FAILED',
  'no_api', 'bad_token', 'inactive', 'revalidate', 'decode_failed', 'decode_timeout', 'worker_failed', 'worker_timeout', 'upload_timeout',
  'too_long', 'quota', 'busy'
]);
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1e7;
const number = x => Number.isFinite(x) && Math.abs(x) <= 1e7;
const bool = x => typeof x === 'boolean';
const choice = x => typeof x === 'string' && /^[\w.+-]{0,64}$/.test(x);
const objectOf = (x, validKey, validValue, max) => record(x) && Object.keys(x).length <= max
  && Object.entries(x).every(([k, v]) => validKey(k) && validValue(v));
const shape = (x, fields) => objectOf(x, k => Object.hasOwn(fields, k), () => true, Object.keys(fields).length)
  && Object.entries(x).every(([k, v]) => fields[k](v));
const optional = (x, fn) => x === undefined || fn(x);
const nullable = fn => x => x === null || fn(x);
const settingId = k => /^[a-z][a-z0-9-]{0,39}$/i.test(k);
const setting = x => bool(x) || number(x) || choice(x);
const settingsShape = x => shape(x, {
  f: v => objectOf(v, settingId, setting, 150),
  s: v => objectOf(v, settingId, number, 150),
  g: v => objectOf(v, settingId, setting, 150),
  w: v => objectOf(v, settingId, bool, 20)
});
const run = { tab: x => TABS.has(x), set: settingsShape,
  steps: v => objectOf(v, settingId, bool, 20),
  ctx: v => shape(v, {
    dur: nullable(x => ['<10m', '10-30m', '30-60m', '1-2h', '2h+'].includes(x)),
    nv: count, na: count, fps: nullable(number), asr: nullable(choice), os: nullable(choice)
  })
};
const runResult = v => shape(v, { cuts: count, pct: number, shots: count, secs: count });
const fillerCounts = v => Array.isArray(v) && v.length === 4 && v.every(count)
  && v[2] <= v[1] && v[2] <= v[3] && v[1] <= v[0] && v[3] <= v[0];
const eventDataOk = (ev, d) => {
  if (!record(d)) return false;
  switch (ev) {
    case 'run_ok': return TABS.has(d.tab) && shape(d, { ...run, res: runResult });
    case 'run_err': return TABS.has(d.tab) && ERROR_CODES.has(d.err) && shape(d, { ...run, err: x => ERROR_CODES.has(x) });
    case 'undo': return count(d.after) && shape(d, { after: count });
    case 'fillers': return record(d.kinds) && shape(d, {
      kinds: v => objectOf(v, k => /^[a-z][a-z0-9_ -]{0,30}$/i.test(k), fillerCounts, 32),
      how: x => x === 'run' || x === 'cutnow'
    });
    default: return false;
  }
};

export async function postTelemetry(req, env, json, fail) {
  checkLength(req, TELEMETRY_MAX, fail);
  if (await overLimit(req, env, 'telemetry')) fail(429, 'rate', 'rate');
  const buf = await readBody(req, TELEMETRY_MAX, fail);
  let b;
  try { b = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)); }
  catch (e) { fail(400, 'bad json', 'format'); }
  if (!record(b) || typeof b.tid !== 'string' || !/^[0-9a-f]{24,32}$/i.test(b.tid)
      || !optional(b.v, versionOk) || !Array.isArray(b.events) || b.events.length > 100)
    fail(400, 'Invalid telemetry batch.', 'format');
  const now = Date.now(), rows = [];
  for (const e of b.events) {
    if (!record(e) || !Number.isSafeInteger(e.t) || e.t < 0) continue;
    const { ev, t, ...data } = e;
    if (!eventDataOk(ev, data)) continue;
    const d = JSON.stringify(data), timestamp = Math.min(now, t);
    if (d.length <= 4096) rows.push(env.DB.prepare('INSERT INTO events (t, day, tid, v, ev, data) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(timestamp, day(timestamp), b.tid, b.v || '', ev, d));
  }
  if (rows.length) await env.DB.batch(rows);
  return json({ ok: true, stored: rows.length });
}

// ── admin ──────────────────────────────────────────────────────────
export async function listReports(env, json) {
  const r = await env.DB.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 100').all();
  return json(r.results);
}
export async function getReport(env, id, fail) {
  const obj = await env.AUDIO.get('reports/' + id + '.json.gz');
  if (!obj) fail(404, 'no such report', 'no_report');
  await env.DB.prepare(`UPDATE reports SET status = 'seen' WHERE id = ? AND status = 'new'`).bind(id).run();
  return new Response(obj.body, { headers: { 'content-type': 'application/gzip' } });
}
export async function setReportStatus(req, env, id, json) {
  const b = await req.json().catch(() => ({}));
  await env.DB.prepare('UPDATE reports SET status = ? WHERE id = ?').bind(String(b.status || 'seen').slice(0, 10), id).run();
  return json({ ok: true });
}

// What do people run with? Each install counts once per setting (its most
// recent value), so one heavy user can't outvote everyone. For every value:
// how many installs use it, how many runs it saw, and how often a run with
// it was undone within 10 minutes -- a high undo rate marks a bad value.
// Fillers: per kind, how many auto-ticked suggestions people unticked.
export async function settingsStats(req, env, json) {
  const url = new URL(req.url);
  const days = Math.min(365, Math.max(1, +url.searchParams.get('days') || 30));
  const since = Date.now() - days * 86400e3;
  const limit = 5000;
  const recent = (await env.DB.prepare(`SELECT t, tid, ev, data FROM events WHERE t >= ? ORDER BY t DESC, id DESC LIMIT ?`)
    .bind(since, limit + 1).all()).results;
  const rows = recent.slice(0, limit).reverse().flatMap(r => {
    if (typeof r.tid !== 'string' || !/^[0-9a-f]{1,32}$/i.test(r.tid) || typeof r.data !== 'string' || r.data.length > 4096) return [];
    try {
      const d = JSON.parse(r.data);
      return eventDataOk(r.ev, d) ? [{ ...r, d }] : [];
    } catch (e) { return []; }
  }).sort((a, b) => a.tid.localeCompare(b.tid) || a.t - b.t);
  const latest = Object.create(null);          // key -> tid -> value
  const runs = Object.create(null);            // key -> value -> { runs, undone }
  const fillers = Object.create(null);         // kind -> { auto, kept, added, total }
  const errors = Object.create(null);
  let nRuns = 0, nUndo = 0;
  const installs = new Set();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], d = r.d;
    installs.add(r.tid);
    if (r.ev === 'run_ok') {
      nRuns++;
      let undone = false;
      for (let j = i + 1; j < rows.length && rows[j].tid === r.tid && rows[j].t - r.t < 600e3; j++) {
        if (rows[j].ev === 'undo') { undone = true; break; }
        if (rows[j].ev === 'run_ok') break;
      }
      if (undone) nUndo++;
      const flat = {};
      for (const [grp, o] of Object.entries(d.set || {})) for (const [k, v] of Object.entries(o || {})) flat[grp + ':' + k] = v;
      flat['tab'] = d.tab;
      for (const [k, v] of Object.entries(flat)) {
        const val = JSON.stringify(v);
        (latest[k] || (latest[k] = {}))[r.tid] = val;
        const a = (runs[k] || (runs[k] = {}));
        const c = a[val] || (a[val] = { runs: 0, undone: 0 });
        c.runs++; if (undone) c.undone++;
      }
    } else if (r.ev === 'fillers') {
      // per kind: [suggested, ticked by default, of those still ticked at cut, ticked at cut]
      for (const [kind, x] of Object.entries(d.kinds || {})) {
        const f = fillers[kind] || (fillers[kind] = { suggested: 0, auto_on: 0, kept_on: 0, final_on: 0 });
        f.suggested += x[0] || 0; f.auto_on += x[1] || 0; f.kept_on += x[2] || 0; f.final_on += x[3] || 0;
      }
    } else if (r.ev === 'run_err') {
      errors[d.err] = (errors[d.err] || 0) + 1;
    }
  }
  const settings = {};
  for (const [k, per] of Object.entries(latest)) {
    const counts = {};
    Object.values(per).forEach(v => { counts[v] = (counts[v] || 0) + 1; });
    settings[k] = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([val, n]) => ({
      value: JSON.parse(val), installs: n, runs: runs[k][val].runs,
      undo_rate: runs[k][val].runs ? Math.round(runs[k][val].undone / runs[k][val].runs * 1000) / 1000 : 0
    }));
  }
  for (const f of Object.values(fillers)) {
    f.unticked_rate = f.auto_on ? Math.round((f.auto_on - f.kept_on) / f.auto_on * 1000) / 1000 : 0;   // default was wrong: too eager
    f.added = f.final_on - f.kept_on;                                                                 // default was wrong: too shy
  }
  return json({ days, truncated: recent.length > limit, installs: installs.size, runs: nRuns, undone: nUndo, settings, fillers,
    errors: Object.entries(errors).sort((a, b) => b[1] - a[1]).slice(0, 30) });
}
