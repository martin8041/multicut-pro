// End-to-end against an isolated `wrangler dev --local`.
//   node test/e2e.cjs                         # API with a simulated GPU worker
//   node test/e2e.cjs <16 kHz wav> [ffmpeg]    # also run the panel and real GPU worker
//   node test/e2e.cjs --provider-fixture      # local D1 and a mock license provider
'use strict';
const path = require('path'), fs = require('fs'), os = require('os'), cp = require('child_process');
const API = process.env.MC_API || 'http://127.0.0.1:8787';
const wav = process.argv[2], ffmpeg = process.argv[3] || 'ffmpeg';
const PANEL = path.join(os.homedir(), 'Downloads', 'com.multicutpro.panel');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

async function checkApi() {
  const { randomUUID } = require('crypto');
  const key = 'DEV-' + randomUUID();
  await admin(key, 'base');
  const { data: session } = await call('/v1/activate', { license_key: key, machine: 'test-install' });
  check(session.account.quota_s === 36000, 'comp key activates on the base plan');
  const panel = (p, b, method) => call('/v1' + p, b, { authorization: 'Bearer ' + session.token }, method);
  const gpu = (p, b, lease) => call('/v1/worker' + p, b, {
    authorization: 'Bearer dev-worker-token', ...(lease ? { 'x-job-lease': lease } : {})
  });
  const create = (seconds, opts = {}) => panel('/jobs', { kind: 'transcribe', seconds, ...opts });
  const cancel = id => panel('/jobs/' + id + '/cancel', {});
  const status = id => panel('/jobs/' + id);
  const me = async () => (await panel('/me')).data;
  const upload = (id, bytes) => panel('/jobs/' + id + '/audio', Buffer.from(bytes), 'PUT');
  const claim = async () => (await gpu('/claim', { kinds: ['transcribe'] })).data;
  const op = (id, name, b, lease) => gpu('/jobs/' + id + '/' + name, b, lease);

  const request = { request_id: randomUUID() };
  const same = await Promise.all([create(25, request), create(25, request)]);
  const first = same[0].data.id;
  check(first && same[1].data.id === first && (await me()).reserved_s === 25, 'concurrent create retries share one reservation');
  check((await create(30, request)).data.code === 'request_conflict', 'an idempotency key cannot change the job');
  await Promise.all([cancel(first), cancel(first)]);
  check((await me()).reserved_s === 0, 'concurrent cancellation releases once');

  const parallel = await Promise.all(Array.from({ length: 8 }, () => create(10)));
  const admitted = parallel.filter(r => r.status === 200);
  check(admitted.length === 6 && parallel.filter(r => r.data.code === 'busy').length === 2
    && (await me()).reserved_s === 60, 'parallel admissions respect the active-job cap and reserve exactly once');
  await Promise.all(admitted.map(r => cancel(r.data.id)));

  const quotaRace = await Promise.all([create(6 * 3600), create(6 * 3600)]);
  const admittedForQuota = quotaRace.filter(r => r.status === 200);
  check(admittedForQuota.length === 1 && quotaRace.some(r => r.status === 402) && (await me()).reserved_s === 6 * 3600,
    'parallel admissions cannot exceed the available quota');
  await Promise.all(admittedForQuota.map(r => cancel(r.data.id)));

  const id = (await create(10)).data.id;
  const uploads = await Promise.all([upload(id, 'upload one'), upload(id, 'upload two')]);
  const winner = uploads.findIndex(r => r.status === 200);
  check(winner >= 0 && uploads.filter(r => r.status === 409).length === 1, 'only one upload is accepted');
  const a = await claim();
  check(a.id === id && !!a.lease && a.attempt === 1, 'claim issues an attempt lease');
  const audio = await op(id, 'audio', undefined, a.lease);
  check(audio.data === ['upload one', 'upload two'][winner], 'worker reads the winning upload');
  check((await op(id, 'result', { result: {} }, a.lease)).data.code === 'unmeasured', 'results require prior duration approval');
  check((await op(id, 'progress', { progress: 0.2 })).data.code === 'stale_lease', 'missing lease is rejected');
  check((await op(id, 'fail', { retry: true }, a.lease)).status === 200, 'worker can requeue its own lease');
  const b = await claim();
  check(b.id === id && b.lease !== a.lease && b.attempt === 2, 'retry issues a fresh lease');
  for (const [name, payload] of [
    ['audio'], ['heartbeat', {}], ['progress', { progress: 1 }], ['measure', { seconds: 1 }],
    ['result', { result: { attempt: 1 } }], ['fail', {}]
  ]) check((await op(id, name, payload, a.lease)).data.code === 'stale_lease', 'previous lease cannot call ' + name);
  check((await op(id, 'heartbeat', {}, b.lease)).status === 200, 'current lease can heartbeat');
  const duration = 44;
  const measures = await Promise.all([op(id, 'measure', { seconds: duration }, b.lease), op(id, 'measure', { seconds: duration }, b.lease)]);
  check(measures.every(r => r.status === 200) && (await me()).reserved_s === duration, 'measurement adjusts the reservation once');
  const results = await Promise.all([1, 2].map(n => op(id, 'result', { seconds: 1000, result: { n } }, b.lease)));
  const winningResult = results.findIndex(r => r.status === 200) + 1;
  const done = (await status(id)).data, charged = await me();
  check(winningResult && results.filter(r => r.status === 409).length === 1 && done.result.n === winningResult
    && done.charged_s === duration && charged.used_s === duration && charged.reserved_s === 0, 'only the settling result is published and charged at approved duration');

  const hold = (await create(6 * 3600)).data.id;
  const under = (await create(10)).data.id;
  await upload(under, 'quota check');
  const over = await claim();
  const denied = await op(under, 'measure', { seconds: 5 * 3600 }, over.lease);
  const deniedJob = (await status(under)).data;
  check(denied.status === 402 && deniedJob.status === 'failed' && deniedJob.error === 'quota'
    && (await me()).reserved_s === 6 * 3600, 'decoded audio over remaining quota fails and releases its hold');
  await cancel(hold);

  const broken = (await create(10)).data.id;
  await upload(broken, 'broken audio');
  const f = await claim();
  await op(broken, 'fail', { error: 'private decoder path' }, f.lease);
  check((await status(broken)).data.error === 'worker_failed', 'failure exposes a stable code');
  const interrupted = (await create(10)).data.id;
  const raced = await Promise.all([upload(interrupted, 'cancelled audio'), cancel(interrupted)]);
  check([200, 409].includes(raced[0].status) && (await status(interrupted)).data.status === 'cancelled'
    && (await me()).reserved_s === 0 && await claim() === null, 'cancellation leaves no claimable audio or held quota');
}

async function call(p, payload, headers = {}, method = payload === undefined ? 'GET' : 'POST') {
  const binary = Buffer.isBuffer(payload);
  if (payload !== undefined) headers['content-type'] = binary ? 'audio/ogg' : 'application/json';
  const r = await fetch(API + p, { method, headers, body: binary ? payload : JSON.stringify(payload) });
  const raw = await r.text();
  return { status: r.status, data: !raw ? null : r.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw };
}

async function admin(key, plan) {
  const r = await fetch(API + '/v1/admin/license', { method: 'POST', headers: { authorization: 'Bearer dev-admin-token', 'content-type': 'application/json' }, body: JSON.stringify({ key, plan }) });
  if (!r.ok) throw new Error('admin: ' + r.status + ' ' + await r.text());
}

async function checkProvider() {
  const { Miniflare, convertV4MiniflareOptions } = require(process.env.MC_MINIFLARE || 'miniflare');
  const root = path.join(__dirname, '..', 'src');
  const rejects = new Set();
  const active = new Map();
  const allowed = { store_id: 11, product_id: 22, variant_id: 33 };
  let activations = 0, validationMeta = allowed, override = {}, validationOverride = {};
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root,
    modules: ['index', 'plans', 'license-provider', 'feedback'].map(name => ({ type: 'ESModule', path: path.join(root, name + '.js') })),
    compatibilityDate: '2026-09-01',
    bindings: { PLAN_PRODUCTS: '{"11":[22]}', PLAN_VARIANTS: '{"33":"base"}' },
    d1Databases: ['DB'], r2Buckets: ['AUDIO'],
    outboundService: async req => {
      const fields = new URLSearchParams(await req.text());
      const key = fields.get('license_key'), id = fields.get('instance_id');
      const meta = key === 'other-product' ? { ...allowed, product_id: 44 } : validationMeta;
      if (new URL(req.url).pathname.endsWith('/activate')) {
        const instance = { id: 'instance-' + ++activations };
        active.set(fields.get('instance_name'), instance.id);
        return Response.json({ activated: true, instance, license_key: { status: 'active' }, meta, ...override });
      }
      return Response.json({ valid: !rejects.has(id), instance: id ? { id } : null,
        license_key: { status: active.size ? 'active' : 'inactive' }, meta, ...validationOverride });
    }
  }));
  try {
    const db = await mf.getD1Database('DB');
    const sql = fs.readFileSync(path.join(root, '..', 'schema.sql'), 'utf8').replace(/--.*$/gm, '');
    await db.batch(sql.split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
    const activate = async (machine, license_key = 'fixture-key') => {
      const r = await mf.dispatchFetch('http://local.test/v1/activate', { method: 'POST', body: JSON.stringify({ machine, license_key }) });
      return { status: r.status, data: await r.json() };
    };
    const me = (token, withKey = true) => mf.dispatchFetch('http://local.test/v1/me', {
      headers: { authorization: 'Bearer ' + token, ...(withKey ? { 'x-license-key': 'fixture-key' } : {}) }
    });
    const expire = instance => db.prepare('UPDATE sessions SET checked_at = 1 WHERE instance_id = ?').bind(instance).run();
    for (const meta of [{ ...allowed, store_id: 99 }, { ...allowed, variant_id: 99 }, { store_id: 11, product_id: 22 }]) {
      validationMeta = meta;
      check((await activate('wrong-meta')).status === 403 && activations === 0, 'unknown or missing entitlement metadata denies before activation');
    }
    validationMeta = allowed;
    check((await activate('wrong-product', 'other-product')).status === 403 && activations === 0, 'another product cannot activate');
    override = { meta: { ...allowed, product_id: 99 } };
    check((await activate('wrong-activation-response')).status === 403, 'activation response itself must pass the allowlist');
    override = {};
    const before = activations;
    const concurrent = await Promise.all([activate('install-a'), activate('install-a')]);
    check(concurrent.some(r => r.status === 200) && activations === before + 1, 'concurrent first sign-ins consume one provider activation');
    const a = await activate('install-a'), b = await activate('install-b');
    check(a.status === 200 && b.status === 200 && activations === before + 2, 're-activation reuses the instance for the same install');
    await expire(active.get('install-a'));
    await expire(active.get('install-b'));
    rejects.add(active.get('install-a'));
    check((await me(b.data.token)).status === 200, 'second install revalidates');
    check((await me(a.data.token, false)).status === 403, 'expired session requires the license key');
    const rejected = await me(a.data.token);
    check(rejected.status === 403 && (await rejected.json()).code === 'inactive'
      && (await me(b.data.token)).status === 200, 'explicit rejection denies the instance even when the provider license is active');
    rejects.clear();
    check((await me(a.data.token)).status === 403, 'explicit rejection remains denied for existing tokens');
    const c = await activate('install-c');
    await expire(active.get('install-c'));
    validationOverride = { instance: { id: active.get('install-b') } };
    check((await me(c.data.token)).status === 403, 'a valid response for a different instance is denied');
    validationOverride = {};
    validationMeta = { ...allowed, product_id: 44 };
    await expire(active.get('install-b'));
    check((await me(b.data.token)).status === 403, 'revalidation checks the product allowlist');
  } finally { await mf.dispose(); }
}

async function checkGpu() {
  process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-e2e-'));
  fs.writeFileSync(path.join(process.env.APPDATA, '.debug'), '');
  global.window = { cep_node: { require }, MCHost: { extensionPath: () => process.env.APPDATA } };
  // The panel accepts HTTPS origins. Route the synthetic dev origin to the local Worker.
  const panelOrigin = 'https://multicut.test', realFetch = global.fetch;
  global.fetch = (url, opts) => realFetch(String(url).replace(panelOrigin, API), opts);
  require(path.join(PANEL, 'js', 'cloud.js'));
  const C = window.MCCloud;
  const key = 'DEV-' + Date.now();
  await admin(key, 'base');
  const a0 = await C.signIn(key, panelOrigin);
  check(C.signedIn() && a0.quota_s === 36000 && a0.used_s === 0, 'signed in with a comp key: ' + a0.plan_name + ', ' + a0.quota_s / 3600 + ' h/month');
  check(!JSON.stringify(JSON.parse(fs.readFileSync(C.file, 'utf8'))).includes(os.hostname()), 'account file holds no PC name');

  const worker = cp.spawn(process.env.MC_PYTHON || 'python', [path.join(__dirname, '..', 'gpu_worker.py'),
    '--api', API, '--token', 'dev-worker-token', '--ffmpeg', ffmpeg, '--tools', path.join(PANEL, 'tools')], { stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout.on('data', d => process.stdout.write('  [worker] ' + d));
  worker.stderr.on('data', d => process.stdout.write('  [worker!] ' + d));
  try {
    const t0 = Date.now();
    let lastP = 0;
    const res = await C.run('transcribe', wav, { ffmpeg }, { model: 'turbo', onStatus: s => console.log('  [panel] ' + s) }, p => { lastP = p; }, () => true);
    const secs = (fs.statSync(wav).size - 44) / 32000;
    check(res && res.words && res.words.length > 50, 'cloud transcript: ' + (res && res.words.length) + ' words for ' + (secs / 60).toFixed(1) + ' min in ' + ((Date.now() - t0) / 1000).toFixed(0) + ' s');
    check(res.words.every(w => 's' in w && 'e' in w && 'w' in w && 'p' in w && 'sp' in w), 'same word shape as local transcribe.py');
    const a1 = await C.me();
    check(Math.abs(a1.used_s - secs) < 2 && a1.reserved_s === 0, 'charged the measured length (' + a1.used_s + ' s), reservation released');

    // reservations: two 5.9 h jobs at once don't fit in 10 h -- the second
    // is refused before any upload, and cancelling the first frees its time
    const tok = JSON.parse(fs.readFileSync(C.file, 'utf8')).token;
    const post = (p, b) => fetch(API + p, { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(b || {}) });
    const j1 = await (await post('/v1/jobs', { kind: 'transcribe', seconds: 5.9 * 3600 })).json();
    const r2 = await post('/v1/jobs', { kind: 'transcribe', seconds: 5.9 * 3600 }); const j2 = await r2.json();
    check(j1.id && r2.status === 402 && j2.code === 'quota', 'second big job refused while the first holds its time: ' + j2.error);
    await post('/v1/jobs/' + j1.id + '/cancel');
    const a2 = await C.me();
    check(a2.reserved_s === 0 && Math.abs(a2.used_s - secs) < 2, 'cancelling released the reservation without charging');

    // sound detection: runs if the worker's Python has torch+transformers;
    // either way a failure must not be charged
    const before = (await C.me()).used_s;
    try {
      const s = await C.run('sounds', wav, { ffmpeg }, {}, null, () => true);
      check(Array.isArray(s.events), 'cloud cough detection: ' + s.events.length + ' events');
    } catch (e) {
      const after = (await C.me()).used_s;
      check(after === before, 'failed sounds job not charged (' + e.message.slice(0, 80) + ')');
    }
  } finally {
    worker.kill();
    global.fetch = realFetch;
  }
}

(async () => {
  if (wav === '--provider-fixture') await checkProvider();
  else {
    await checkApi();
    if (wav) await checkGpu();
  }
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
