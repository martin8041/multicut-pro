// MultiCut Pro release build (Windows).
//   node build/build.js [--release]
// -> dist/MultiCutPro-<ver>.zxp            signed CEP panel
//    dist/MultiCutBridge-<ver>.ccx         UXP bridge (optional companion)
//    dist/MultiCutPro-<ver>-Setup.exe      one-click installer (both of the above inside)
// Development artifacts include -dev in each file name.
//
// Only what customers run is staged (no tests, no .debug -- that would turn
// the license check off -- no backups). Symlinks are refused: they break
// ZXP signature checks (Adobe's 2024 known issue). The self-signed cert is
// created once in build/cert/ (git-ignored): BACK IT UP, updates should be
// signed with the same one.
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const { checkStaged, serviceConfigured, artifactNames, devDefine, runOffline } = require('./checks');
const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist'), STAGE = path.join(DIST, 'stage', 'com.multicutpro.panel');
const SIGN = path.join(__dirname, 'bin', 'ZXPSignCmd.exe');
const CERT_DIR = path.join(__dirname, 'cert'), CERT = path.join(CERT_DIR, 'multicut.p12'), PASS = path.join(CERT_DIR, 'password.txt');
const TSA = 'http://timestamp.digicert.com';

const SHIP = ['CSXS', 'CSInterface.js', 'index.html', 'script.jsx', 'css', 'js', 'assets', 'engine', 'tools'];
const SKIP = [/\.before-/, /\.haiku-bak$/, /\.pyc$/, /__pycache__/, /(^|[\\/])\.DS_Store$/];
const version = /ExtensionBundleVersion="([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, 'CSXS', 'manifest.xml'), 'utf8'))[1];
const release = process.argv.includes('--release'), minify = !process.argv.includes('--no-minify');
const names = artifactNames(version, release);
const step = m => console.log('== ' + m);

function copy(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) throw new Error('Symlink in the package (breaks the ZXP signature): ' + src);
  if (SKIP.some(r => r.test(src))) return 0;
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    return fs.readdirSync(src).reduce((n, f) => n + copy(path.join(src, f), path.join(dst, f)), 0);
  }
  fs.copyFileSync(src, dst);
  return 1;
}
function run(exe, args, opts) {
  const r = cp.spawnSync(exe, args, Object.assign({ encoding: 'utf8' }, opts));
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(path.basename(exe) + ' ' + args[0] + ' failed (exit ' + r.status + '): ' + (r.stdout + r.stderr).trim());
  return (r.stdout + r.stderr).trim();
}
function zipDir(dir, out) {        // Windows' own zip (the .ccx is a plain zip)
  try { fs.unlinkSync(out); } catch (e) {}
  const tmp = out + '.zip';
  run('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${dir}\\*' -DestinationPath '${tmp}' -Force`]);
  fs.renameSync(tmp, out);
}

step('MultiCut Pro ' + version + (release ? ' release' : ' development'));
if (release) {
  step('offline tests (required for release)');
  runOffline(ROOT);
  if (!minify) throw new Error('Release builds require minification.');
}
const unset = [];
if (!serviceConfigured(fs.readFileSync(path.join(ROOT, 'js', 'cloud.js'), 'utf8'), 'DEFAULT_API', true)) unset.push('DEFAULT_API (js/cloud.js): set the Cloud HTTPS origin');
if (!serviceConfigured(fs.readFileSync(path.join(ROOT, 'js', 'license.js'), 'utf8'), 'BUY_URL', false)) unset.push('BUY_URL (js/license.js): set the HTTPS checkout link');
unset.forEach(u => console.log('   WARNING: ' + u));
if (unset.length && release) throw new Error('Refusing a --release build without valid HTTPS service addresses.');

fs.mkdirSync(DIST, { recursive: true });
const stageRoot = path.dirname(STAGE);
if (fs.existsSync(stageRoot)) {
  if (path.relative(fs.realpathSync.native(ROOT), fs.realpathSync.native(stageRoot)) !== path.join('dist', 'stage') ||
      fs.lstatSync(stageRoot).isSymbolicLink()) throw new Error('Refusing to replace stage outside the build directory.');
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
fs.mkdirSync(STAGE, { recursive: true });
let n = 0;
for (const s of SHIP) n += copy(path.join(ROOT, s), path.join(STAGE, s));
const panelHtml = path.join(STAGE, 'index.html');
fs.writeFileSync(panelHtml, fs.readFileSync(panelHtml, 'utf8').replace(/^ *<div [^>]*id="acct-server"[^\r\n]*\r?\n/m, ''));
const size = d => fs.readdirSync(d, { withFileTypes: true }).reduce((s, f) => s + (f.isDirectory() ? size(path.join(d, f.name)) : fs.statSync(path.join(d, f.name)).size), 0);
console.log('   staged ' + n + ' files, ' + (size(STAGE) / 1048576).toFixed(1) + ' MB');

// Minify the panel's own scripts (not script.jsx: ExtendScript is ES3, and
// not CSInterface.js: Adobe's). Not protection -- it only makes the shipped
// code less convenient to edit than readable source. --no-minify to skip.
{
  step(minify ? 'strip development code and minify' : 'strip development code');
  const esbuild = require('esbuild');
  const jsDir = path.join(STAGE, 'js');
  let before = 0, after = 0;
  for (const f of fs.readdirSync(jsDir).filter(f => f.endsWith('.js'))) {
    const p = path.join(jsDir, f), src = fs.readFileSync(p, 'utf8');
    const out = esbuild.transformSync(src, { minify, minifySyntax: true, treeShaking: true, define: devDefine,
      target: 'chrome90', legalComments: 'none', charset: 'utf8' }).code;
    fs.writeFileSync(p, out);
    before += src.length; after += out.length;
  }
  console.log('   js/: ' + (before / 1024).toFixed(0) + ' KB -> ' + (after / 1024).toFixed(0) + ' KB');
  checkStaged(STAGE);
  console.log('   staged files passed the user-profile path (including gzip assets), .debug and test-only symbol checks');
  // the minified engine must behave exactly like the source on a real fixture
  const { DOMParser, XMLSerializer } = require(path.join(ROOT, 'test', 'minidom.js'));
  global.DOMParser = DOMParser; global.XMLSerializer = XMLSerializer;
  const FX = path.join(ROOT, 'test', 'fixtures', 'xmeml', 'results');
  const fx = JSON.parse(fs.readFileSync(path.join(FX, 'fixtures.json'), 'utf8'));
  // (the engine makes ids from Math.random and the clock: both runs get the
  // same seeded generator and a frozen clock)
  const realRandom = Math.random, realNow = Date.now;
  const run = (mod, f) => {
    let seed = 12345;
    Math.random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
    Date.now = () => 1700000000000;
    try { return require(mod).MCXml.transform(fs.readFileSync(path.join(FX, f.srcXml), 'utf8'), f.xmlOpts); }
    finally { Math.random = realRandom; Date.now = realNow; }
  };
  for (const f of fx) {
    const a = run(path.join(ROOT, 'js', 'xmeml.js'), f), b = run(path.join(jsDir, 'xmeml.js'), f);
    if (a.xml !== b.xml) throw new Error('Minified XML engine differs from source on ' + f.id);
  }
  for (const m of ['detect.js', 'asr.js', 'feedback.js', 'license.js', 'subs.js', 'tlcheck.js']) require(path.join(jsDir, m));
  console.log('   staged XML engine output identical to source on ' + fx.length + ' fixtures; modules load');
}

const bridgeStage = path.join(stageRoot, 'uxp-bridge');
copy(path.join(ROOT, 'uxp-bridge'), bridgeStage);
checkStaged(bridgeStage);

step('certificate');
if (!fs.existsSync(CERT)) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const pw = crypto.randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  fs.writeFileSync(PASS, pw);
  run(SIGN, ['-selfSignedCert', 'US', 'NA', 'MultiCut', 'MultiCut Pro', pw, CERT, '-validityDays', '3650']);
  console.log('   created ' + CERT + ' (back up build/cert/ -- updates should use the same cert)');
} else console.log('   using ' + CERT);
const pw = fs.readFileSync(PASS, 'utf8').trim();

step('sign');
const zxp = path.join(stageRoot, names.zxp);
let tsa = true;
try { run(SIGN, ['-sign', STAGE, zxp, CERT, pw, '-tsa', TSA]); }
catch (e) {
  // ZXPSignCmd 4.1.103 on Windows crashes (0xC0000005) with any -tsa server
  // (tried DigiCert, Sectigo, SSL.com, 2026-11-11). Untimestamped signatures
  // stay valid while the cert is (10 years).
  tsa = false; console.log('   signing with a timestamp failed, signing without one');
  run(SIGN, ['-sign', STAGE, zxp, CERT, pw]);
}
console.log('   ' + run(SIGN, ['-verify', zxp, '-skipOnlineRevocationChecks']).split('\n')[0] + (tsa ? ' (timestamped)' : ' (untimestamped)'));

step('UXP bridge');
const ccx = path.join(stageRoot, names.ccx);
zipDir(bridgeStage, ccx);
console.log('   ' + path.basename(ccx));

step('installer');
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const exe = path.join(stageRoot, names.exe);
run(csc, ['/nologo', '/target:winexe', '/optimize+', '/out:' + exe,
  '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', '/r:System.Windows.Forms.dll',
  '/resource:' + zxp + ',panel.zxp', '/resource:' + ccx + ',bridge.ccx',
  '/define:VERSION_' + version.replace(/\./g, '_'), path.join(__dirname, 'installer.cs')]);
for (const file of [zxp, ccx, exe]) fs.renameSync(file, path.join(DIST, path.basename(file)));
console.log('   ' + path.basename(exe) + ' ' + (fs.statSync(path.join(DIST, names.exe)).size / 1048576).toFixed(1) + ' MB');
console.log('done -> ' + DIST);
