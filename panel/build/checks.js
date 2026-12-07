'use strict';

const fs = require('fs'), path = require('path'), zlib = require('zlib');

const devDefine = { __MC_DEV__: 'false' };
const forbiddenScripts = /MCTest|stepsLocked/;
const profilePath = /[\\/]+Users[\\/]+ *[\p{L}\p{N}_.@+~#-]/iu;

function checkStaged(dir, root = dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const relative = path.relative(root, file);
    if (entry.isSymbolicLink()) throw new Error('Staged symlink: ' + relative);
    if (entry.name.toLowerCase() === '.debug') throw new Error('.debug must not ship: ' + relative);
    if (entry.isDirectory()) { checkStaged(file, root); continue; }
    let bytes = fs.readFileSync(file);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = zlib.gunzipSync(bytes);
    const source = bytes.toString('utf8');
    if (profilePath.test(source) || profilePath.test(bytes.toString('utf16le')) ||
        profilePath.test(bytes.subarray(1).toString('utf16le')))
      throw new Error('User-profile path in staged file: ' + relative);
    if (/\.js$/i.test(entry.name) && forbiddenScripts.test(source))
      throw new Error('Test-only symbol in staged script: ' + relative);
    if (/\.html$/i.test(entry.name) && /\bacct-api\b/.test(source))
      throw new Error('Development server control in staged HTML: ' + relative);
  }
}

function serviceConfigured(source, name, originOnly) {
  const m = new RegExp('^\\s*const ' + name + '\\s*=\\s*([\'"\x60])([^\'"\x60\\r\\n]*)\\1\\s*;', 'm').exec(source);
  if (!m || /[\\\s]/.test(m[2]) || m[2].includes('${')) return false;
  try {
    const url = new URL(m[2]);
    return url.protocol === 'https:' && !url.username && !url.password &&
      (!originOnly || (url.pathname === '/' && !url.search && !url.hash));
  } catch (e) { return false; }
}

const artifactNames = (version, release) => {
  const ver = version + (release ? '' : '-dev');
  return { zxp: 'MultiCutPro-' + ver + '.zxp', ccx: 'MultiCutBridge-' + ver + '.ccx', exe: 'MultiCutPro-' + ver + '-Setup.exe' };
};
function runOffline(root, spawn = require('child_process').spawnSync) {
  const result = spawn('python', ['-u', path.join('test', 'run_all.py'), '--offline'], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Offline tests failed. Refusing the release build.');
}

module.exports = { checkStaged, serviceConfigured, artifactNames, devDefine, runOffline };
