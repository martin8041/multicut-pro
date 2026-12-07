// MultiCut Pro -- MultiCut Cloud client (server: multicut-cloud/).
//
// Sign-in: license key -> session token, kept in
// %APPDATA%\MultiCutPro\account.json with an install id (a random id, never
// the PC's name). A job: the WAV is squeezed to Opus (~11 MB per hour),
// uploaded, transcribed on our GPU with the same transcribe.py the panel
// runs locally, and the words come back in the usual shape.
(function (root) {
  'use strict';
  const req = root.cep_node ? root.cep_node.require : null;
  if (!req) { root.MCCloud = { signedIn: () => false }; return; }
  const fs = req('fs'), path = req('path'), os = req('os'), cp = req('child_process'), crypto = req('crypto');
  // not window globals after a CEP page reload
  const process = req('process'), Buffer = req('buffer').Buffer;

  // Empty until the service has a real address: then nothing is sent anywhere
  // (a made-up domain could be registered by someone else). Set before release;
  // build/build.js warns while it is empty.
  const DEFAULT_API = '';
  const appdata = process.platform === 'win32'
    ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : path.join(os.homedir(), 'Library', 'Application Support');
  const FILE = path.join(appdata, 'MultiCutPro', 'account.json');

  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = v => typeof v === 'string' && v.trim().length > 0;
  const amount = v => Number.isFinite(v) && v >= 0;
  const accountStatus = new Set(['active', 'inactive', 'expired', 'lapsed', 'suspended', 'paused',
    'canceled', 'cancelled', 'past_due', 'trialing', 'unpaid']);
  const validAccount = a => record(a) && accountStatus.has(a.status) &&
    (a.plan_name === undefined || text(a.plan_name)) &&
    (a.left_s === undefined || amount(a.left_s)) && (a.quota_s === undefined || amount(a.quota_s));
  function origin(value) {
    if (!value) return '';
    let url;
    try { url = new URL(value); } catch (e) {}
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      throw new Error('MultiCut Cloud requires an HTTPS origin.');
    return url.origin;
  }
  function devOverride() {
    if (typeof __MC_DEV__ === 'undefined' || __MC_DEV__) {
      const dir = root.MCHost && root.MCHost.extensionPath();
      return !!(dir && fs.existsSync(path.join(dir, '.debug')));
    }
    return false;
  }
  let acct = {};
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (record(saved)) acct = saved;
  } catch (e) {}
  if (!text(acct.install)) acct.install = crypto.randomBytes(8).toString('hex');
  if (!Number.isFinite(acct.trialStart) || acct.trialStart <= 0) {
    acct.trialStart = Date.now();
    if (!save()) acct.trialStart = null;
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(acct, null, 1));
      return true;
    } catch (e) { return false; }
  }
  const api = () => origin(devOverride() && acct.api ? acct.api : DEFAULT_API);
  function sameOrigin() {
    try { return api() === origin(acct.api || DEFAULT_API); } catch (e) { return false; }
  }
  let session = 0;

  function requireConsent(consent) {
    if (typeof consent !== 'function' || consent() !== true)
      throw new Error('Choose MultiCut Cloud as the transcription engine to allow audio uploads.');
  }

  // ── HTTP ────────────────────────────────────────────────────────────
  // The browser side's fetch, not Node's http(s): after a panel reload CEP's
  // Node stops delivering network events (requests hang forever), while
  // fetch keeps working. CEP pages aren't subject to CORS.
  async function request(method, p, opts) {
    opts = opts || {};
    const base = opts.base === undefined ? api() : opts.base;
    if (!base) throw Object.assign(new Error('MultiCut Cloud isn’t set up in this build yet.'), { code: 'no_api' });
    const current = session;
    const authenticated = !opts.anon && signedIn();
    const headers = Object.assign({ accept: 'application/json' }, opts.headers || {});
    // anon: stats and problem reports never carry the account
    if (authenticated) headers.authorization = 'Bearer ' + acct.token;
    if (authenticated && acct.key) headers['x-license-key'] = acct.key;     // lets the server re-check the subscription
    let body;
    if (opts.json !== undefined) { body = JSON.stringify(opts.json); headers['content-type'] = 'application/json'; }
    const ab = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);     // plain ArrayBuffer for fetch
    if (opts.body) { body = ab(opts.body); headers['content-type'] = opts.type || 'application/octet-stream'; }
    if (opts.file) {
      requireConsent(opts.consent);
      body = ab(fs.readFileSync(opts.file));
      headers['content-type'] = opts.type || 'application/octet-stream';
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.file ? 30 * 60e3 : 60e3);
    // a job's transfers stop on Cancel (an upload can otherwise run for minutes)
    if (opts.job) inflight.add(ctl);
    let res, txt;
    try {
      res = await fetch(base + p, { method, headers, body, signal: ctl.signal, redirect: 'error' });
      txt = await res.text();
    } catch (e) {
      if (ctl.signal.aborted && opts.job && cancelled) throw new Error('Cancelled.');
      throw new Error(ctl.signal.aborted ? 'MultiCut Cloud didn’t answer (timeout).' : 'Can’t reach MultiCut Cloud: ' + ((e.cause && e.cause.message) || e.message));
    } finally { clearTimeout(timer); inflight.delete(ctl); }
    let j = null;
    if (/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(res.headers.get('content-type') || '')) {
      try { j = JSON.parse(txt); } catch (e) {}
    }
    if (res.status >= 400) {
      const validError = record(j) && text(j.error) && (j.code === undefined || text(j.code));
      const err = new Error(validError ? j.error : 'MultiCut Cloud: HTTP ' + res.status);
      err.code = validError ? j.code : undefined;
      err.status = res.status;
      if (authenticated && current === session && err.code === 'bad_token') signOut();
      if (authenticated && current === session && err.code === 'inactive') { acct.lapsed = true; save(); }
      throw err;
    }
    const noContent = opts.empty && res.status === 204 && !txt;
    if (res.status < 200 || res.status >= 300 || (!noContent && !(opts.validate || record)(j)))
      throw new Error('MultiCut Cloud returned an invalid response.');
    if (opts.onProgress) opts.onProgress(1);
    return j;
  }

  // ── account ─────────────────────────────────────────────────────────
  function signedIn() { return text(acct.token) && sameOrigin(); }
  async function signIn(key, apiOverride) {
    const override = devOverride() ? origin(apiOverride === undefined ? acct.api : apiOverride) : '';
    const current = ++session;
    const r = await request('POST', '/v1/activate', {
      base: override || origin(DEFAULT_API), anon: true,
      json: { license_key: String(key).trim(), machine: 'install-' + acct.install },
      validate: v => record(v) && text(v.token) && validAccount(v.account)
    });
    if (current !== session) throw new Error('MultiCut Cloud sign-in was superseded.');
    acct.api = override || undefined;
    acct.token = r.token; acct.key = String(key).trim(); acct.account = r.account;
    acct.lastOk = Date.now(); acct.lapsed = false; save();
    return r.account;
  }
  function signOut() { session++; acct.token = null; acct.key = null; acct.account = null; acct.lastOk = null; acct.lapsed = false; save(); }
  async function me() {
    if (!signedIn()) throw new Error('Sign in to MultiCut Cloud first (Settings → Account).');
    const current = session;
    const a = await request('GET', '/v1/me', { validate: validAccount });
    if (current !== session) throw new Error('MultiCut Cloud account changed during refresh.');
    acct.account = a; acct.lastOk = Date.now(); acct.lapsed = false; save();
    return a;
  }
  // inputs for MCLicense.evaluate
  function licenseState() {
    return { signedIn: signedIn(), account: cached(), lastOk: acct.lastOk || 0, lapsed: !!acct.lapsed, trialStart: acct.trialStart };
  }
  function noteTrialStart(t) {
    if (t && (!acct.trialStart || t < acct.trialStart)) { acct.trialStart = t; save(); }
    return acct.trialStart;
  }
  function cached() { return signedIn() && validAccount(acct.account) ? acct.account : null; }

  // ── jobs ────────────────────────────────────────────────────────────
  let cancelled = false;
  const inflight = new Set();       // AbortControllers of the running job's requests
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function validJobStatus(j, kind) {
    if (!record(j) || !['queued', 'running', 'processing', 'done', 'failed', 'cancelled'].includes(j.status)) return false;
    if (j.status !== 'done') return j.progress === undefined || (amount(j.progress) && j.progress <= 1);
    if (!record(j.result)) return false;
    const events = j.result[kind === 'sounds' ? 'events' : 'words'];
    return Array.isArray(events) && events.every(e => record(e) && amount(e.s) && amount(e.e) && e.e >= e.s &&
      text(kind === 'sounds' ? e.label : e.w));
  }

  function wavSeconds(wav) {
    const st = fs.statSync(wav);
    return Math.max(0, (st.size - 44) / 2 / 16000);       // our WAVs: 16 kHz mono 16-bit
  }
  // Opus at 24 kb/s is ~11 MB per hour and transcribes like the WAV;
  // FLAC (~4x bigger) if this ffmpeg has no libopus.
  async function squeeze(wav, tools) {
    const base = wav.replace(/\.wav$/i, '');
    const tries = [['-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', base + '.cloud.ogg', 'audio/ogg'],
                   ['-c:a', 'flac', base + '.cloud.flac', 'audio/flac']];
    for (const t of tries) {
      const out = t[t.length - 2], type = t[t.length - 1];
      try {
        // 'exit', not a callback: inside CEP those can wait forever
        await new Promise((res, rej) => {
          const p = cp.spawn(tools.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', wav, '-ac', '1', '-ar', '16000', ...t.slice(0, -2), out], { windowsHide: true, stdio: 'ignore' });
          p.on('error', rej);
          p.on('exit', code => setTimeout(() => code === 0 ? res() : rej(new Error('ffmpeg exited ' + code)), 100));
        });
        return { file: out, type };
      } catch (e) {}
    }
    throw new Error('Couldn’t compress the audio for upload (ffmpeg).');
  }

  // kind: 'transcribe' | 'sounds'. onProgress(0-1). Resolves to the result.
  async function run(kind, wav, tools, opts, onProgress, consent) {
    requireConsent(consent);
    if (kind !== 'transcribe' && kind !== 'sounds') throw new Error('Unknown MultiCut Cloud job type.');
    if (!signedIn()) throw new Error('Sign in to MultiCut Cloud first (Settings → Account).');
    const current = session;
    cancelled = false;
    opts = opts || {};
    const say = s => { if (opts.onStatus) opts.onStatus(s); };
    const seconds = wavSeconds(wav);
    const job = await request('POST', '/v1/jobs', {
      json: { kind, seconds, opts: { model: opts.model, language: opts.language, verbatim: opts.verbatim,
        hotwords: opts.hotwords, threshold: opts.threshold } },
      validate: v => record(v) && typeof v.id === 'string' && /^[\w-]+$/.test(v.id) &&
        (v.account === undefined || validAccount(v.account))
    });
    if (current !== session) throw new Error('MultiCut Cloud account changed during the job.');
    if (job.account) { acct.account = job.account; save(); }
    const id = job.id;
    let up = null;
    try {
      say('compressing audio for upload');
      up = await squeeze(wav, tools);
      if (cancelled || current !== session) throw new Error('Cancelled.');
      say('uploading ' + (fs.statSync(up.file).size / 1048576).toFixed(1) + ' MB');
      await request('PUT', '/v1/jobs/' + id + '/audio', { file: up.file, type: up.type, consent, empty: true, job: true,
        onProgress: f => onProgress && onProgress(f * 0.1) });
      let lastState = '';
      for (;;) {
        if (current !== session) throw new Error('Cancelled.');
        if (cancelled) throw new Error('Cancelled.');
        const j = await request('GET', '/v1/jobs/' + id, { job: true, validate: v => validJobStatus(v, kind) });
        if (j.status === 'done') { if (onProgress) onProgress(1); return j.result; }
        if (j.status === 'failed' || j.status === 'cancelled') throw new Error(j.error || 'Cloud job ' + j.status + '.');
        const state = j.status === 'queued' ? 'waiting for a GPU' + (j.queue_position > 1 ? ' (' + j.queue_position + ' in line)' : '') : 'transcribing in the cloud';
        if (state !== lastState) { say(state); lastState = state; }
        if (onProgress) onProgress(0.1 + 0.9 * (j.progress || 0));
        await sleep(2000);
      }
    } catch (e) {
      // every way out after the job exists (failure or Cancel, before, during or
      // after the upload) cancels it on the server, so nothing is left queued
      if (current === session) await request('POST', '/v1/jobs/' + id + '/cancel', { empty: true }).catch(() => {});
      throw e;
    } finally {
      if (up) { try { fs.unlinkSync(up.file); } catch (e) {} }
    }
  }
  function cancel() { cancelled = true; inflight.forEach(c => { try { c.abort(); } catch (e) {} }); }

  // Problem report (gzipped JSON Buffer) -> { id }. Works signed out.
  function sendReport(gz, version, summary) {
    return request('POST', '/v1/report', { anon: true, body: gz, type: 'application/gzip',
      headers: { 'x-mc-version': version || '', 'x-mc-summary': encodeURIComponent(Array.from(String(summary || '')).slice(0, 200).join('')) },
      validate: v => record(v) && text(v.id) });
  }
  function sendTelemetry(payload) { return request('POST', '/v1/telemetry', { anon: true, json: payload, empty: true }); }

  // Newest released panel version (GET /v1/version) -> { latest, url, notes }
  function latestVersion() { return request('GET', '/v1/version', { anon: true }); }

  root.MCCloud = { signedIn, signIn, signOut, me, cached, run, cancel, sendReport, sendTelemetry, licenseState, noteTrialStart, latestVersion, file: FILE, api };
})(typeof window !== 'undefined' ? window : this);
