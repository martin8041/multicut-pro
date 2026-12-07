// End-to-end for usage stats + problem reports against `wrangler dev --local`.
//   node test/feedback_e2e.cjs
'use strict';
const path = require('path'), fs = require('fs'), os = require('os'), zlib = require('zlib'), cp = require('child_process');
const API = process.env.MC_API || 'http://127.0.0.1:8787';
const PANEL = path.join(os.homedir(), 'Downloads', 'com.multicutpro.panel');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-fb-'));
const F = require(path.join(PANEL, 'js', 'feedback.js'));
const { DOMParser, XMLSerializer } = require(path.join(PANEL, 'test', 'minidom.js'));
global.DOMParser = DOMParser; global.XMLSerializer = XMLSerializer;
const MCXml = require(path.join(PANEL, 'js', 'xmeml.js')).MCXml;

const set = th => ({ f: { 'tr-model': 'turbo', 'set-engine': 'xml' }, s: { 'sr-thresh': th, 'sr-pad': 0.15 }, g: { 'sr-action': 'ripple' }, w: { silence: true } });
async function install(name, script) {
  let on = true;
  const t = F.makeTelemetry({ file: path.join(process.env.APPDATA, name + '.json'), enabled: () => on, send: async p => {
    const r = await fetch(API + '/v1/telemetry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p) });
    if (!r.ok || (await r.json()).stored !== p.events.length) throw new Error('telemetry was not accepted');
  }, version: 'test' });
  for (const [ev, data] of script) t.add(ev, data);
  check(await t.flush(), name + ': ' + script.length + ' events sent');
  on = false; t.add('run_ok', {}); check(t.queued() === 0, name + ': nothing queued while turned off');
  return t;
}

(async () => {
  const telemetry = (body, options = {}) => fetch(API + '/v1/telemetry', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, ...options
  });
  const invalid = await telemetry(JSON.stringify({ tid: 'a'.repeat(24), v: 'test', events: [
    { ev: 'fillers', t: Date.now(), kinds: { like: null }, how: 'run' },
    { ev: 'run_err', t: Date.now(), tab: 'silence', err: 'example-media.wav' },
    { ev: 'run_ok', t: Date.now(), tab: 'silence', set: { s: { 'sr-thresh': {} } } },
    { ev: 'undo', t: 'yesterday', after: 2 },
    { ev: 'unknown', t: Date.now() },
    { ev: 'run_ok', t: Date.now(), tab: 'silence', ctx: { fps: 'invalid' } },
    { ev: 'undo', t: Date.now(), after: 30 }
  ] }));
  check(invalid.status === 200 && (await invalid.json()).stored === 1, 'only a well-formed event is stored from a mixed batch');
  check((await telemetry(' '.repeat(65537))).status === 413, 'oversized telemetry Content-Length is rejected');
  const chunked = new ReadableStream({ start(controller) {
    for (let i = 0; i < 3; i++) controller.enqueue(Buffer.alloc(32768, 32));
    controller.close();
  } });
  check((await telemetry(chunked, { duplex: 'half' })).status === 413, 'oversized chunked telemetry is rejected while streaming');

  // ── stats ──
  const tag = 'e2e' + Date.now();
  await install('A-' + tag, [['run_ok', { tab: 'silence', set: set(-40) }], ['undo', { after: 30 }]]);
  await install('B-' + tag, [['run_ok', { tab: 'silence', set: set(-45) }],
    ['fillers', { kinds: { um: [10, 10, 9, 9], like: [8, 6, 1, 2] }, how: 'run' }]]);
  await install('C-' + tag, [['run_ok', { tab: 'silence', set: set(-38) }], ['run_ok', { tab: 'silence', set: set(-45) }],
    ['run_err', { tab: 'silence', err: 'NO_SEQUENCE' }]]);
  const s = await (await fetch(API + '/v1/admin/settings?days=1', { headers: { authorization: 'Bearer dev-admin-token' } })).json();
  const th = s.settings['s:sr-thresh'] || [];
  const v45 = th.find(v => v.value === -45), v40 = th.find(v => v.value === -40);
  check(v45 && v45.installs >= 2, 'stats: -45 dB is the most common threshold (each install counted once, by its latest value)');
  check(v40 && v40.undo_rate === 1, 'stats: the -40 dB run was undone -> undo rate 100% for that value');
  check(s.fillers.like && s.fillers.like.unticked_rate > 0.5 && s.fillers.um.unticked_rate < 0.2,
    'stats: "like" suggestions mostly unticked (' + Math.round(s.fillers.like.unticked_rate * 100) + '%), "um" kept (' + Math.round(s.fillers.um.unticked_rate * 100) + '%)');
  check(s.errors.some(([e]) => e === 'NO_SEQUENCE'), 'stats: errors grouped');

  const { settingsStats } = await import('../src/feedback.js');
  const historic = [
    { t: Date.now(), tid: 'a1', ev: 'run_ok', data: '{"tab":"silence"}' },
    { t: Date.now(), tid: 'a2', ev: 'fillers', data: '{"kinds":{"like":null}}' },
    { t: Date.now(), tid: 'a3', ev: 'run_ok', data: '{"tab":"silence","set":{"s":{"db":[]}}}' },
    { t: Date.now(), tid: 'a4', ev: 'undo', data: '{invalid' }
  ];
  const legacy = await settingsStats(new Request(API), {
    DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: historic }) }) }) }
  }, x => x);
  check(legacy.runs === 1 && legacy.installs === 1, 'malformed historical rows do not break aggregation');

  // ── report from a real fixture, as the panel builds it ──
  const FX = path.join(PANEL, 'test', 'fixtures', 'xmeml', 'results');
  const fx = JSON.parse(fs.readFileSync(path.join(FX, 'fixtures.json'), 'utf8')).find(f => f.id === 'S22');
  const src = fs.readFileSync(path.join(FX, fx.srcXml), 'utf8');
  const red = F.makeRedactor({});
  const env = new Float32Array(3600 * 40).map((_, i) => -60 + 40 * Math.abs(Math.sin(i / 37)));   // an hour of loudness
  const rep = red.deep({ schema: 1, panel: 'test', premiere: '26.5', description: 'cut S22 went out of sync at the end',
    error: null, log: 'ffmpeg: ' + path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe') + '\nRun: Silence',
    lastRun: { srcId: 'x', plan: fx.plan, xmlOpts: fx.xmlOpts }, srcXml: src, xmlNote: 'the XML the last run read',
    envelopes: { hop: 0.025, db: { 0: F.packEnvelope(env), 1: F.packEnvelope(env) } } });
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(rep)), { level: 9 });
  check(gz.length < 400 * 1024, 'report with XML + two 1-hour loudness tracks: ' + (gz.length / 1024).toFixed(0) + ' KB gzipped');
  const submit = (headers, body = gz) => fetch(API + '/v1/report', { method: 'POST', headers, body });
  for (const headers of [{ 'x-mc-summary': '%broken' }, { 'x-mc-summary': '%0A' }, { 'x-mc-version': 'x'.repeat(21) }]) {
    const bad = await submit(headers);
    check(bad.status === 400 && (await bad.json()).code === 'metadata', 'malformed report metadata is rejected');
  }
  check((await submit({}, Buffer.alloc(10 * 1024 * 1024 + 1))).status === 413, 'oversized report Content-Length is rejected');
  const response = await submit({ 'x-mc-version': 'test', 'x-mc-summary': encodeURIComponent('cut S22 went out of sync'),
    'content-type': 'application/gzip' });
  if (!response.ok) throw new Error('report: ' + response.status + ' ' + await response.text());
  const r = await response.json();
  check(/^MC-[A-Z0-9]{6}$/.test(r.id), 'report accepted signed-out: ' + r.id);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-rep-'));
  const tool = (...a) => cp.spawnSync('node', [path.join(__dirname, '..', 'tools', 'report.cjs'), ...a], { encoding: 'utf8', env: Object.assign({}, process.env, { MC_API: API }) });
  const g = tool('get', r.id, dir);
  check(g.status === 0 && /replayable/.test(g.stdout), 'support tool downloaded it: ' + (g.stdout.split('\n').find(l => /sequence XML/.test(l)) || g.stderr).trim());
  const got = fs.readFileSync(path.join(dir, 'report.json'), 'utf8');
  check(!new RegExp(path.basename(os.homedir()), 'i').test(got), 'downloaded report has no user name in it');
  const rp = tool('replay', dir);
  const stats = JSON.parse(rp.stdout.split('\n')[0]).stats;
  check(rp.status === 0 && JSON.stringify(stats) === JSON.stringify(MCXml.transform(src, fx.xmlOpts).stats), 'replay reproduces the original run exactly (' + JSON.stringify(stats).slice(0, 70) + ')');
  const l = tool('list');
  check(l.stdout.includes(r.id), 'listed: ' + l.stdout.split('\n').find(x => x.includes(r.id)));

  console.log(failed ? failed + ' failed' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
