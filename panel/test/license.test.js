// Who may cut: node test/license.test.js
'use strict';
const L = require('../js/license.js');
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { transformSync } = require('esbuild');
const { devDefine } = require('../build/checks.js');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const D = 86400e3, now = Date.UTC(2026, 10, 11);
const ev = s => L.evaluate(Object.assign({ now }, s));

const t = ev({ signedIn: false, trialStart: now - 3 * D });
check(t.mode === 'trial' && t.allowed && t.daysLeft === 11, 'day 4 of the trial: 11 days left');
check(ev({ signedIn: false, trialStart: now }).daysLeft === L.TRIAL_DAYS, 'first launch: full trial');
const x = ev({ signedIn: false, trialStart: now - 14 * D - 1 });
check(x.mode === 'expired' && !x.allowed, 'after 14 days: expired, cutting blocked');
check(ev({ signedIn: true, account: { status: 'active', plan_name: 'MultiCut Pro' }, lastOk: now - 2 * D }).mode === 'licensed', 'licensed, checked 2 days ago');
check(ev({ signedIn: true, account: { status: 'active' }, lastOk: now - 2 * D, trialStart: now - 90 * D }).allowed, 'a license beats an expired trial');
const r = ev({ signedIn: true, account: { status: 'active' }, lastOk: now - 8 * D });
check(r.mode === 'recheck' && !r.allowed, 'offline for 8 days: blocked until one check');
check(ev({ signedIn: true, account: { status: 'active' }, lastOk: now, lapsed: true }).mode === 'lapsed', 'server said inactive: lapsed');
check(ev({ signedIn: true, account: { status: 'expired' }, lastOk: now }).mode === 'lapsed', 'expired subscription: lapsed');
check(!ev({ signedIn: false }).allowed && !ev({ signedIn: true, lastOk: now }).allowed, 'missing trial or entitlement state fails closed');
check(!ev({ signedIn: true, account: { status: 'active' }, lastOk: now + D }).allowed, 'a future verification time fails closed');

const available = trialStart => ({
  signedIn: () => false, noteTrialStart() {}, licenseState: () => ({ signedIn: false, trialStart })
});
const actions = ['runPipeline', 'cutNow', 'undoLastCut', 'addCaptions', 'saveSubtitleFiles',
  'rtGenerate', 'rtUse', 'rtUndo', 'removeBlock', 'putBack', 'cleanupCopies'];
const app = fs.readFileSync(require.resolve('../js/app.js'), 'utf8').replace('  boot();',
  '  window.probe = { S, licenseNow, ' + actions.join(', ') + ' };');
const PAID = Object.assign({}, L, { FREE: false });   // the paid rules, for the checks below
function panel({ cloud, license = PAID, debug = false, packaged = false } = {}) {
  const hostCalls = [];
  const element = () => ({ style: {}, dataset: {}, addEventListener() {} });
  const document = { getElementById: element, querySelector: element, querySelectorAll: () => [] };
  const window = {
    document, MCCloud: cloud, MCLicense: license, addEventListener() {},
    MCMedia: { path: require('node:path'), exists: p => debug && p.endsWith('.debug') },
    MCHost: { extensionPath: () => '/extension', available: true, call: name => { hostCalls.push(name); } }
  };
  const code = packaged ? transformSync(app, { minify: true, define: devDefine }).code : app;
  vm.runInNewContext(code, { window, document, Audio: function () {}, setTimeout() {}, setInterval() {},
    console: { error() {} }, localStorage: { getItem: () => null, setItem() {} } });
  return { ...window.probe, hostCalls, hook: window.MCTest };
}

(async () => {
  const exp = available(Date.now() - 20 * D);
  for (const p of [panel(), panel({ cloud: exp }), panel({ cloud: { ...exp, licenseState: () => { throw Error('cache unavailable'); } } }),
    panel({ debug: true, packaged: true, cloud: exp }), panel({ cloud: exp, license: null })]) {
    p.S.stepsLocked = true;
    for (const action of actions)
      await assert.rejects(async () => p[action](), { code: 'LICENSE_REQUIRED' }, action);
    assert.deepEqual(p.hostCalls, []);
  }
  assert.equal(panel({ debug: true, cloud: exp }).licenseNow().mode, 'dev');
  assert.equal(panel({ debug: true }).licenseNow().mode, 'dev');
  assert.equal(panel({ cloud: available(Date.now() - D) }).licenseNow().mode, 'trial');
  assert.equal(panel({ debug: true, packaged: true }).hook, undefined);
  if (L.FREE) {
    for (const p of [panel({ cloud: exp, license: L }), panel({ license: L, packaged: true })]) {
      const lic = p.licenseNow();
      assert.ok(lic.mode === 'free' && lic.allowed, 'free build: ' + lic.mode);
    }
    console.log('ok   free build: cutting is allowed with an expired trial and without any licence state');
  }
  console.log('ok   paid entry points, including timeline repair, reject missing or expired state with zero host calls');
  console.log('ok   only a source developer copy with .debug allows a licence bypass');
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
