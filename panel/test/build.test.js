'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const { transformSync } = require('esbuild');
const { checkStaged, serviceConfigured, artifactNames, devDefine, runOffline } = require('../build/checks.js');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multicut-stage-test-'));
try {
  const template = path.join(root, 'assets', 'multicut_assets.prproj');
  const project = path.join(dir, 'template.prproj');
  const xml = zlib.gunzipSync(fs.readFileSync(template)).toString('utf8');
  assert.match(xml, /<project.settings.lastknowngoodprojectpath>[^<]*MultiCutPro[^<]*multicut_assets\.prproj</);
  fs.copyFileSync(template, project);
  checkStaged(dir);
  for (const p of ['C:\\Users\\Example Editor\\project.prproj', '/Users/sample/Movie.prproj']) {
    fs.writeFileSync(project, zlib.gzipSync('<project>' + p + '</project>'));
    assert.throws(() => checkStaged(dir), /User-profile path.*template\.prproj/);
  }
  fs.copyFileSync(template, project);
  const packed = path.join(dir, 'panel.js');
  fs.writeFileSync(packed, 'window.MCTest={}');
  assert.throws(() => checkStaged(dir), /Test-only symbol/);
  fs.writeFileSync(packed, 'window.stepsLocked=true');
  assert.throws(() => checkStaged(dir), /Test-only symbol/);
  for (const file of ['app.js', 'cloud.js']) {
    const src = fs.readFileSync(path.join(root, 'js', file), 'utf8');
    for (const minify of [true, false]) {
      const out = transformSync(src, { minify, minifySyntax: true, treeShaking: true, define: devDefine, target: 'chrome90' }).code;
      fs.writeFileSync(packed, out);
      checkStaged(dir);
      assert.doesNotMatch(out, /MCTest|stepsLocked|\.debug|acct-api/);
    }
  }
  fs.writeFileSync(path.join(dir, '.debug'), '');
  assert.throws(() => checkStaged(dir), /\.debug must not ship/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('ok   staged project paths (gzip), dev markers and forbidden script symbols are checked');

assert.equal(serviceConfigured('  const DEFAULT_API = "https://api.example.test/";', 'DEFAULT_API', true), true);
for (const value of ['', '   ', 'http://example.test', 'https://api.example.test/path', 'https://user:pass@api.example.test']) {
  assert.equal(serviceConfigured('const DEFAULT_API = "' + value + '";', 'DEFAULT_API', true), false);
}
assert.equal(serviceConfigured("const BUY_URL = 'https://shop.example.test/checkout';", 'BUY_URL', false), true);
assert.deepEqual(artifactNames('1.0.0', false), {
  zxp: 'MultiCutPro-1.0.0-dev.zxp', ccx: 'MultiCutBridge-1.0.0-dev.ccx', exe: 'MultiCutPro-1.0.0-dev-Setup.exe'
});
assert.equal(artifactNames('1.0.0', true).zxp, 'MultiCutPro-1.0.0.zxp');
runOffline(root, (exe, args, opts) => {
  assert.equal(exe, 'python');
  assert.deepEqual(args, ['-u', path.join('test', 'run_all.py'), '--offline']);
  assert.equal(opts.cwd, root);
  return { status: 0 };
});
assert.throws(() => runOffline(root, () => ({ status: 1 })), /Offline tests failed/);
assert.throws(() => runOffline(root, () => ({ error: new Error('python missing') })), /python missing/);
console.log('ok   release checks validate HTTPS configuration and require a passing offline run');
