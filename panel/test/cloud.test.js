'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');
const { devDefine } = require('../build/checks.js');
const src = fs.readFileSync(require.resolve('../js/cloud.js'), 'utf8')
  .replace("const DEFAULT_API = '';", "const DEFAULT_API = 'https://api.example.test';");
const active = { status: 'active', plan_name: 'Pro', left_s: 900, quota_s: 1800 };
const existing = { install: 'fake', token: 'old-token', key: 'old-test-key', account: active, lastOk: 1234, trialStart: 1000 };

function client({ packaged = false, saved = existing } = {}) {
  const seen = [];
  let disk = JSON.stringify(saved), reply, compressed = 0, audioReads = 0;
  const memory = {
    existsSync: () => true,
    readFileSync(p) { if (p.endsWith('account.json')) return disk; audioReads++; return Buffer.from('test audio'); },
    mkdirSync() {},
    writeFileSync(_p, value) { disk = value; },
    statSync() { return { size: 64044 }; },
    unlinkSync() {}
  };
  const childProcess = {
    spawn() {
      compressed++;
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0));
      return child;
    }
  };
  const window = { MCHost: { extensionPath: () => '/dev' }, cep_node: {
    require: id => id === 'fs' ? memory : id === 'child_process' ? childProcess : require(id)
  } };
  const code = packaged ? transformSync(src, { define: devDefine, minify: true }).code : src;
  vm.runInNewContext(code, { window, URL, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      seen.push({ url, ...options });
      const r = typeof reply === 'function' ? reply(url) : reply;
      return { status: r.status ?? 200, headers: new Headers(r.type === null ? {} : { 'content-type': r.type || 'application/json' }),
        text: async () => r.body ?? JSON.stringify(r.json ?? {}) };
    }
  });
  return { C: window.MCCloud, seen, read: () => JSON.parse(disk), compressed: () => compressed, audioReads: () => audioReads,
    respond: r => { reply = r; } };
}

(async () => {
  const dev = client();
  for (const bad of ['http://server.example.test', 'https://user:pass@server.example.test', 'https://server.example.test/path']) {
    await assert.rejects(dev.C.signIn('test-key', bad), /HTTPS origin/);
  }
  assert.equal(dev.seen.length, 0);
  dev.respond({ json: { token: 'new-token', account: active } });
  await dev.C.signIn('test-key', 'https://dev.example.test/');
  assert.equal(dev.seen[0].url, 'https://dev.example.test/v1/activate');
  assert.equal(dev.seen[0].headers.authorization, undefined);
  assert.equal(dev.seen[0].headers['x-license-key'], undefined);
  assert.equal(dev.seen[0].redirect, 'error');

  const release = client({ packaged: true, saved: { ...existing, api: 'https://foreign.example.test' } });
  assert.equal(release.C.signedIn(), false);
  await assert.rejects(release.C.me(), /Sign in/);
  release.respond({ json: { token: 'new-token', account: active } });
  await release.C.signIn('test-key', 'https://foreign.example.test');
  assert.equal(release.seen[0].url, 'https://api.example.test/v1/activate');
  assert.equal(release.read().api, undefined);
  assert.equal(release.C.setApi, undefined);
  console.log('ok   activation uses HTTPS, ignores packaged overrides, and rejects redirects with credentials');

  const check = client({ packaged: true });
  for (const response of [
    { type: 'text/html', body: '<html>Maintenance</html>' },
    { type: 'text/html', json: active },
    { body: 'broken json' },
    { json: {} },
    { json: { status: 'unknown' } },
    { json: { ...active, left_s: '900' } },
    { status: 302, json: active }
  ]) {
    check.respond(response);
    await assert.rejects(check.C.me(), /invalid response/);
    assert.deepEqual(check.read(), existing);
  }
  check.respond({ json: { token: 'replacement', account: { status: 1 } } });
  await assert.rejects(check.C.signIn('test-key'), /invalid response/);
  assert.deepEqual(check.read(), existing);
  check.respond({ json: active, type: 'application/json; charset=utf-8' });
  await check.C.me();
  assert.ok(check.read().lastOk > existing.lastOk);
  assert.equal(check.seen.at(-1).redirect, 'error');
  assert.equal(check.seen.at(-1).headers.authorization, 'Bearer old-token');
  console.log('ok   HTML, malformed JSON and invalid entitlement schemas cannot renew or replace cached licensing');

  const audio = client({ packaged: true });
  for (const kind of ['transcribe', 'sounds']) {
    await assert.rejects(audio.C.run(kind, 'sample.wav', { ffmpeg: 'test' }), /allow audio uploads/);
    await assert.rejects(audio.C.run(kind, 'sample.wav', { ffmpeg: 'test' }, {}, null, () => false), /allow audio uploads/);
  }
  assert.equal(audio.seen.length, 0);
  assert.equal(audio.compressed(), 0);
  audio.respond({ json: { id: 'job', account: { status: 'active', left_s: 'invalid' } } });
  await assert.rejects(audio.C.run('transcribe', 'sample.wav', { ffmpeg: 'test' }, {}, null, () => true), /invalid response/);
  assert.deepEqual(audio.read(), existing);
  audio.respond(url => url.endsWith('/v1/jobs') ? { json: { id: 'job' } }
    : url.endsWith('/cancel') || url.endsWith('/audio') ? { status: 204, body: '', type: null }
      : { json: { status: 'done', result: { events: [] } } });
  let consent = true;
  await assert.rejects(audio.C.run('sounds', 'sample.wav', { ffmpeg: 'test' }, {
    onStatus: state => { if (state.startsWith('uploading')) consent = false; }
  }, null, () => consent), /allow audio uploads/);
  assert.equal(audio.audioReads(), 0);
  assert.equal(audio.seen.some(r => r.method === 'PUT'), false);
  await audio.C.run('sounds', 'sample.wav', { ffmpeg: 'test' }, {}, null, () => true);
  assert.equal(audio.audioReads(), 1);
  assert.equal(audio.seen.find(r => r.method === 'PUT').redirect, 'error');
  console.log('ok   speech and sound uploads require consent, including when consent is revoked after compression');
})().catch(e => { console.error(e); process.exitCode = 1; });
