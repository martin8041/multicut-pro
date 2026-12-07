// Downloads and cache validation with an isolated cache and a stub curl subprocess.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const vm = require('node:vm'), { EventEmitter } = require('node:events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-download-test-'));
const source = fs.readFileSync(require.resolve('../js/asr.js'), 'utf8');
const data = Buffer.alloc(5000, 47), sha = crypto.createHash('sha256').update(data).digest('hex');
const want = { size: data.length, sha256: sha };
const url = 'https://models.example.test/model.bin';
const calls = [];
let mode = 'flaky';
const cp = {
  spawn(exe, args) {
    assert.equal(path.basename(exe), 'curl.exe');
    assert.equal(args[0], '--disable');
    assert.equal(args[args.indexOf('--proto') + 1], '=https');
    assert.equal(args[args.indexOf('--proto-redir') + 1], '=https');
    assert.equal(args[args.indexOf('--max-redirs') + 1], '10');
    assert.ok(args.includes('--location'));
    const requested = args[args.indexOf('--url') + 1];
    assert.equal(new URL(requested).protocol, 'https:');
    const out = args[args.indexOf('--output') + 1];
    const resume = args.includes('--continue-at');
    const have = resume ? fs.statSync(out).size : 0;
    calls.push({ have, url: requested });
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    setImmediate(() => {
      if (mode === 'downgrade') {
        p.stderr.emit('data', 'Protocol "http" disabled (in redirect)');
        return p.emit('exit', 1);
      }
      if (mode === 'norange' && resume) return p.emit('exit', 33);
      if (mode === 'flaky' && calls.length < 3) {
        fs.appendFileSync(out, data.subarray(have, have + 1000));
        return p.emit('exit', 18);
      }
      if (resume) fs.appendFileSync(out, data.subarray(have));
      else fs.writeFileSync(out, data);
      p.emit('exit', 0);
    });
    return p;
  }
};
const window = { document: {}, cep_node: { require: name => {
  if (name === 'process') return { platform: 'win32', env: { APPDATA: dir } };
  if (name === 'child_process') return cp;
  return require(name);
} } };
vm.runInNewContext(source, { window, console, URL, setTimeout, setInterval, clearInterval });
const A = window.ASR;

(async () => {
  let dest = path.join(dir, 'a.bin'), progress = 0;
  await A.download(url, dest, f => { progress = f; }, want);
  assert.deepEqual(calls.map(c => c.have), [0, 1000, 2000]);
  assert.deepEqual(fs.readFileSync(dest), data);
  assert.equal(fs.existsSync(dest + '.part'), false);
  assert.equal(progress, 1);

  mode = 'ok'; dest = path.join(dir, 'b.bin');
  await assert.rejects(A.download(url, dest, null, { ...want, sha256: 'ab'.repeat(32) }), /damaged/);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(dest + '.part'), false);

  mode = 'norange'; dest = path.join(dir, 'c.bin');
  fs.writeFileSync(dest + '.part', Buffer.alloc(500, 1));
  await A.download(url, dest, null, want);
  assert.deepEqual(calls.slice(-2).map(c => c.have), [500, 0]);
  assert.deepEqual(fs.readFileSync(dest), data);

  mode = 'ok'; dest = path.join(dir, 'd.bin');
  fs.writeFileSync(dest + '.part', data);
  const count = calls.length;
  await A.download(url, dest, null, want);
  assert.equal(calls.length, count);
  assert.deepEqual(fs.readFileSync(dest), data);
  console.log('ok   interrupted transfers resume, ignored ranges restart, and files publish only after integrity checks');

  mode = 'downgrade'; dest = path.join(dir, 'e.bin');
  await assert.rejects(A.download(url.replace('https:', 'http:'), dest, null, want), /require HTTPS/);
  assert.equal(calls.length, count);
  await assert.rejects(A.download(url, dest, null, want), /disabled \(in redirect\)/);
  assert.equal(calls.length, count + 1);
  assert.equal(fs.existsSync(dest), false);
  console.log('ok   HTTP inputs and HTTPS-to-HTTP redirects are refused before publishing files');

  mode = 'ok';
  Object.assign(A.CPP_MODELS.small, want);
  const model = path.join(A.MODEL_DIR, A.CPP_MODELS.small.file);
  fs.mkdirSync(A.MODEL_DIR, { recursive: true });
  fs.writeFileSync(model, data.subarray(0, 100));
  assert.equal(await A.ensureCppModel('small'), model);
  assert.deepEqual(fs.readFileSync(model), data);
  fs.writeFileSync(model, Buffer.alloc(data.length, 42));
  assert.equal(await A.ensureCppModel('small'), model);
  assert.deepEqual(fs.readFileSync(model), data);
  const recovered = calls.length;
  assert.equal(await A.ensureCppModel('small'), model);
  assert.equal(calls.length, recovered);
  console.log('ok   truncated and same-size corrupt cached models are replaced, valid models are reused');

  const ff = path.join(A.HOME, 'ffmpeg');
  const gpu = path.join(A.HOME, 'engine', 'win-x64-cuda');
  const cpu = A.cpuEngineDir(dir);
  for (const [where, entry] of [[ff, 'ffmpeg.exe'], [gpu, 'whisper-cli.exe'], [cpu, 'whisper-cli.exe']]) {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, entry), data);
  }
  fs.writeFileSync(path.join(gpu, 'ggml-cuda.dll'), data);
  assert.equal(A.bundledFfmpeg(), null);
  assert.equal(A.gpuEngineInstalled(), false);
  const cpuFiles = fs.readdirSync(path.join(__dirname, '..', 'engine', 'win-x64')).filter(f => f.endsWith('.dll'));
  assert.ok(cpuFiles.length > 0);
  assert.equal(A.sysCheck(dir).cpu_engine, false);
  for (const name of cpuFiles) {
    fs.writeFileSync(path.join(cpu, name), data);
    fs.writeFileSync(path.join(gpu, name), data);
  }
  for (const name of ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll', 'nvrtc64_120_0.dll', 'nvrtc-builtins64_124.dll'])
    fs.writeFileSync(path.join(gpu, name), data);
  for (const name of ['ffprobe.exe', 'avcodec-62.dll', 'avdevice-62.dll', 'avfilter-11.dll', 'avformat-62.dll',
    'avutil-60.dll', 'swresample-6.dll', 'swscale-9.dll', 'LICENSE.txt']) fs.writeFileSync(path.join(ff, name), data);
  assert.equal(A.bundledFfmpeg(), path.join(ff, 'ffmpeg.exe'));
  assert.equal(A.gpuEngineInstalled(), true);
  assert.equal(A.sysCheck(dir).cpu_engine, true);
  fs.truncateSync(path.join(ff, 'avcodec-62.dll'), 0);
  fs.truncateSync(path.join(gpu, 'cublas64_12.dll'), 0);
  assert.equal(A.bundledFfmpeg(), null);
  assert.equal(A.gpuEngineInstalled(), false);
  console.log('ok   FFmpeg and Whisper caches require their complete non-empty runtime file sets');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
