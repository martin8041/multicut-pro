// MultiCut Pro -- speech engines behind one interface.
//
//   python : faster-whisper through tools/transcribe.py (power users who
//            already have it; also what the cloud runs)
//   cpp    : whisper.cpp (engine/<platform>/whisper-cli), no Python needed.
//            The CPU build ships with the panel; the NVIDIA build is a
//            one-time download (installGpuEngine).
//   cloud  : MultiCut Cloud (js/cloud.js), metered per plan
//
// Every engine returns the same transcript shape as transcribe.py:
//   { language, duration, words: [{ s, e, w, p, sp }] }
// so detection code never knows which one ran.
(function (root, factory) {
  if (typeof window !== 'undefined' && window.document) {
    const r = window.cep_node ? window.cep_node.require : (typeof window.require === 'function' ? window.require : null);
    try { window.ASR = factory(r); } catch (e) { window.ASR = factory(null); console.error('[MultiCut] asr init', e); }
  } else module.exports = factory(require);
})(typeof self !== 'undefined' ? self : this, function (req) {
  'use strict';

  // Same priming text as transcribe.py: makes Whisper keep um/uh verbatim.
  const VERBATIM_PROMPT = "Umm, let me think like, hmm... Okay, here's what I'm, like, thinking. Uh, so, um, yeah.";

  // whisper.cpp model files (Hugging Face, MIT). q5_0 keeps quality within
  // noise of fp16 at a third of the size.
  const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';
  const CPP_MODELS = {
    'large-v3': { file: 'ggml-large-v3-q5_0.bin', mb: 1031, size: 1081140203, sha256: 'd75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1' },
    turbo:      { file: 'ggml-large-v3-turbo-q5_0.bin', mb: 547, size: 574041195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' },
    medium:     { file: 'ggml-medium-q5_0.bin', mb: 514, size: 539212467, sha256: '19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f' },
    small:      { file: 'ggml-small-q5_1.bin', mb: 181, size: 190085487, sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb' }
  };
  // NVIDIA engine: whisper.cpp's official CUDA 12.4 build. Only these files
  // are kept (the zip also has demos). TODO before launch: mirror a trimmed
  // zip on our own storage so a GitHub release change can't break installs.
  const GPU_ENGINE = {
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-win-cuda-12.4.0-x64.zip',
    mb: 653, size: 684913404, sha256: 'afef0b881c500958921c3f5523b50e59ee2ec9b6f5cbd25b324c51ed308a957a',
    keep: /^(whisper-cli\.exe|whisper\.dll|ggml[\w-]*\.dll|cublas(Lt)?64_12\.dll|cudart64_12\.dll|nvrtc[\w-]*\.dll)$/i
  };

  // ── whisper.cpp JSON (-ojf) -> transcript words ─────────────────────
  // Tokens that start with a space begin a word; the rest (", "'s",
  // "-hmm") continue it, which is how faster-whisper splits words too.
  function cppToWords(j) {
    const words = [];
    let cur = null, probs = [];
    const flush = () => {
      if (cur && cur.w.trim()) {
        cur.w = cur.w.trim();
        cur.p = probs.length ? Math.round(probs.reduce((a, b) => a + b, 0) / probs.length * 1000) / 1000 : 0;
        words.push(cur);
      }
      cur = null; probs = [];
    };
    (j.transcription || []).forEach((seg, g) => {
      for (const t of (seg.tokens || [])) {
        const text = t.text || '';
        if (!text || /^\[_|^<\|/.test(text)) continue;          // [_BEG_], [_TT_123], <|endoftext|>
        const s = (t.offsets ? t.offsets.from : 0) / 1000, e = (t.offsets ? t.offsets.to : 0) / 1000;
        const lead = /^\s/.test(text);
        const punct = /^[\s]*[.,!?;:…"')\]]+$/.test(text);
        if (!cur || (lead && !punct)) {
          flush();
          cur = { s, e, w: text, p: 0, sp: lead, g };
        } else {
          cur.w += text;
          if (e > cur.e) cur.e = e;
        }
        if (!punct && typeof t.p === 'number') probs.push(t.p);
      }
      flush();      // a segment boundary always ends a word
    });
    // keep times monotonic (token times can tie or step back by 10 ms)
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      w.s = Math.round(w.s * 1000) / 1000; w.e = Math.round(Math.max(w.e, w.s) * 1000) / 1000;
    }
    const last = words.length ? words[words.length - 1].e : 0;
    return { language: (j.result && j.result.language) || 'en', duration: last, words };
  }

  // Whisper invents words ("you", "Thank you.") over long silence -- on a
  // single mic's track that is most of the file. They come as whole
  // segments, so a segment (words sharing .g) is dropped only if nothing in
  // its whole span (+-0.2 s) is 12 dB over the file's noise floor and above
  // -55 dBFS. Per word is too strict: whisper.cpp word times can sit a
  // second off, and real quiet words went with them (65 of 1528 on a stream).
  // pcm: Int16Array of 16 kHz mono.
  function dropSilentWords(words, pcm, rate) {
    const hop = Math.round(rate * 0.02), n = Math.floor(pcm.length / hop);
    if (!n) return { words, dropped: 0 };
    const db = new Float32Array(n);
    for (let h = 0; h < n; h++) {
      let s = 0; const o = h * hop;
      for (let i = 0; i < hop; i++) { const v = pcm[o + i] / 32768; s += v * v; }
      db[h] = 10 * Math.log10(s / hop + 1e-10);
    }
    const sorted = Float32Array.from(db).sort();
    const floor = sorted[Math.floor(n * 0.1)];
    const gate = Math.max(floor + 12, -55);
    const span = {};
    words.forEach(w => {
      const g = span[w.g] || (span[w.g] = { s: w.s, e: w.e });
      if (w.s < g.s) g.s = w.s; if (w.e > g.e) g.e = w.e;
    });
    const loud = {};
    Object.keys(span).forEach(g => {
      const a = Math.max(0, Math.floor((span[g].s - 0.2) / 0.02)), b = Math.min(n, Math.ceil((span[g].e + 0.2) / 0.02) + 1);
      for (let h = a; h < b; h++) if (db[h] >= gate) { loud[g] = true; break; }
    });
    const kept = words.filter(w => loud[w.g]);
    return { words: kept, dropped: words.length - kept.length };
  }

  if (!req) return { cppToWords, dropSilentWords, VERBATIM_PROMPT, CPP_MODELS };

  const fs = req('fs'), path = req('path'), os = req('os'), cp = req('child_process');
  const process = req('process');      // not a window global after a CEP reload
  const IS_WIN = process.platform === 'win32';
  const appdata = IS_WIN ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
                         : path.join(os.homedir(), 'Library', 'Application Support');
  const HOME = path.join(appdata, 'MultiCutPro');
  const MODEL_DIR = path.join(HOME, 'models');
  const GPU_DIR = path.join(HOME, 'engine', 'win-x64-cuda');
  const FFMPEG_DIR = path.join(HOME, 'ffmpeg');
  function fileStat(p) {
    try { const st = fs.statSync(p); if (st.isFile() && st.size > 0) return st; } catch (e) {}
    return null;
  }
  const mkdirp = d => { fs.mkdirSync(d, { recursive: true }); return d; };
  const hasFiles = (dir, names) => names.every(name => fileStat(path.join(dir, name)));

  // ── hardware ────────────────────────────────────────────────────────
  let gpuInfo;
  function nvidia() {
    if (gpuInfo !== undefined) return gpuInfo;
    gpuInfo = null;
    try {
      const out = cp.execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
        { windowsHide: true, timeout: 10000, encoding: 'utf8' }).trim().split(/\r?\n/)[0];
      const [name, mem] = out.split(',').map(x => x.trim());
      if (name) gpuInfo = { name, vram_gb: Math.round(parseFloat(mem) / 1024 * 10) / 10 };
    } catch (e) {}
    return gpuInfo;
  }
  function cpuThreads() { return Math.min(16, Math.max(2, Math.floor(os.cpus().length * 0.75))); }

  function cpuEngineDir(extDir) { return path.join(extDir, 'engine', IS_WIN ? 'win-x64' : 'mac'); }
  const WHISPER_FILES = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu-x64.dll',
    'ggml-cpu-sse42.dll', 'ggml-cpu-sandybridge.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-skylakex.dll',
    'ggml-cpu-cannonlake.dll', 'ggml-cpu-icelake.dll', 'ggml-cpu-cascadelake.dll', 'ggml-cpu-alderlake.dll'];
  const CUDA_FILES = WHISPER_FILES.concat(['ggml-cuda.dll', 'cudart64_12.dll', 'cublas64_12.dll',
    'cublasLt64_12.dll', 'nvrtc64_120_0.dll', 'nvrtc-builtins64_124.dll']);
  function cliIn(dir) {
    const names = IS_WIN ? WHISPER_FILES : ['whisper-cli'];
    return hasFiles(dir, names) ? path.join(dir, names[0]) : null;
  }
  function gpuEngineInstalled() { return IS_WIN && hasFiles(GPU_DIR, CUDA_FILES); }

  // ── downloads (follows redirects; .part then rename) ────────────────
  // CEF's manual redirects are opaque. curl checks the protocol before each
  // hop and works outside the CEP Node network loop, including after a reload.
  const downloads = new Map();
  const NodeBuffer = req('buffer').Buffer;
  function fetchPart(url, tmp, want, state, resume) {
    const exe = IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : 'curl';
    const args = ['--disable', '--proto', '=https', '--proto-redir', '=https', '--location', '--max-redirs', '10',
      '--silent', '--show-error', '--fail', '--globoff', '--connect-timeout', '30', '--speed-time', '30',
      '--speed-limit', '1', '--output', tmp];
    if (resume) args.push('--continue-at', '-');
    args.push('--url', url);
    return new Promise((resolve, reject) => {
      const p = cp.spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      state.process = p;
      let err = '';
      p.stderr.on('data', d => { err = (err + d).slice(-2000); });
      const timer = setInterval(() => {
        const st = fileStat(tmp);
        if (state.progress && want.size && st) state.progress(Math.min(1, st.size / want.size));
      }, 500);
      const finish = (code, error) => {
        clearInterval(timer);
        state.process = null;
        if (!error && code === 0) resolve();
        else reject(Object.assign(new Error(error ? 'Could not start curl: ' + error.message : (err.trim() || 'curl exited ' + code)),
          { restart: resume && (code === 33 || /\b416\b/.test(err)), fatal: !!error || code === 1 || code === 47 }));
      };
      p.once('error', e => finish(null, e));
      p.once('exit', code => setTimeout(() => finish(code), 100));
    });
  }

  const verified = new Map();
  async function validFile(p, want) {
    const st = fileStat(p);
    if (!st || (want.size && st.size !== want.size)) return false;
    if (!want.sha256) return true;
    const stamp = s => [s.size, s.mtimeMs, s.ctimeMs, s.ino, want.sha256].join(':');
    const before = stamp(st);
    if (verified.get(p) === before) return true;
    try {
      if ((await sha256File(p)) !== want.sha256) return false;
      const after = fileStat(p);
      if (!after || stamp(after) !== before) return false;
      verified.set(p, before);
      return true;
    } catch (e) { return false; }
  }
  // synchronous reads in slices (stream events can stall inside CEP)
  async function sha256File(p) {
    const h = req('crypto').createHash('sha256');
    const buf = NodeBuffer.alloc(4 * 1024 * 1024);
    const fd = fs.openSync(p, 'r');
    try {
      for (let n, i = 0; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; i++) {
        h.update(n === buf.length ? buf : buf.subarray(0, n));
        if (i % 16 === 15) await new Promise(r => setTimeout(r, 0));          // let the panel repaint
      }
    } finally { fs.closeSync(fd); }
    return h.digest('hex');
  }
  // Download to dest: resumes a broken download (up to 6 tries), then
  // checks size and SHA-256 before the file gets its real name, so a
  // half or corrupt file is never used. want: { size, sha256 } (optional)
  function download(url, dest, onProgress, want = {}) {
    if (downloads.has(dest)) return downloads.get(dest).promise;
    const state = { progress: onProgress, process: null, cancelled: false };
    state.promise = downloadFile(url, dest, want, state).finally(() => downloads.delete(dest));
    downloads.set(dest, state);
    return state.promise;
  }
  async function downloadFile(url, dest, want, state) {
    const remote = new URL(url);
    if (remote.protocol !== 'https:' || remote.username || remote.password) throw new Error('Downloads require HTTPS.');
    const tmp = dest + '.part';
    mkdirp(path.dirname(tmp));
    const removePartial = () => fs.rmSync(tmp, { force: true });
    const publish = () => {
      if (state.cancelled) throw new Error('Cancelled.');
      fs.renameSync(tmp, dest);
      if (state.progress) state.progress(1);
      return dest;
    };
    const st = fileStat(tmp);
    if (want.size && st && st.size >= want.size) {
      if (await validFile(tmp, want)) return publish();
      removePartial();
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (state.cancelled) throw new Error('Cancelled.');
      try { await fetchPart(remote.href, tmp, want, state, !!fileStat(tmp)); }
      catch (e) {
        lastErr = e;
        if (state.cancelled) throw new Error('Cancelled.');
        if (e.fatal) break;
        if (e.restart) removePartial();
        else if (attempt < 5) await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      const part = fileStat(tmp);
      if (want.size && part && part.size < want.size) { lastErr = new Error('connection dropped'); continue; }
      if (await validFile(tmp, want)) return publish();
      removePartial();
      throw new Error('The download of ' + path.basename(dest) + ' was damaged; run it again.');
    }
    throw new Error('Download failed: ' + lastErr.message + ' (' + path.basename(dest) + '). Run it again to continue where it stopped.');
  }
  function cancelDownload() {
    for (const state of downloads.values()) {
      state.cancelled = true;
      if (state.process) { try { state.process.kill(); } catch (e) {} }
    }
  }

  async function ensureCppModel(model, onStatus, onProgress) {
    const m = Object.prototype.hasOwnProperty.call(CPP_MODELS, model) ? CPP_MODELS[model] : CPP_MODELS['large-v3'];
    const p = path.join(MODEL_DIR, m.file);
    if (await validFile(p, m)) return p;
    if (onStatus) onStatus('downloading the speech model (' + m.mb + ' MB, once)');
    await download(HF + m.file, p, onProgress, m);
    return p;
  }

  // Run a helper program to the end. 'exit', not a callback or 'close':
  // inside CEP those can wait forever on a pipe that never closes.
  function runExit(exe, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const p = cp.spawn(exe, args, { windowsHide: true });
      let err = '', done = false;
      const fin = (code, e) => {
        if (done) return; done = true; clearTimeout(timer);
        if (e || code !== 0) reject(new Error(String(e ? e.message : err).trim().split(/\r?\n/)[0] || (path.basename(exe) + ' exited ' + code)));
        else resolve();
      };
      const timer = setTimeout(() => { try { p.kill(); } catch (e) {} fin(-1, new Error(path.basename(exe) + ' timed out')); }, timeoutMs || 600000);
      p.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
      p.stdout.on('data', () => {});
      p.on('error', e => fin(-1, e));
      p.on('exit', code => setTimeout(() => fin(code), 100));
    });
  }

  // NVIDIA engine: download the official zip, keep only what whisper-cli needs.
  async function installGpuEngine(onStatus, onProgress) {
    if (!IS_WIN) throw new Error('The GPU engine download is for Windows + NVIDIA.');
    if (gpuEngineInstalled()) return GPU_DIR;
    await installArchive(GPU_ENGINE, GPU_DIR, CUDA_FILES, 'the NVIDIA engine', onStatus, onProgress);
    return GPU_DIR;
  }

  // ffmpeg, for PCs that don't have one: FFmpeg's LGPL "shared" Windows
  // build (BtbN autobuild, unmodified; monthly builds are kept two years --
  // TODO before launch: mirror on our own storage). Only bin\ffmpeg.exe,
  // ffprobe.exe and their DLLs are kept, plus the licence.
  const FFMPEG = {
    url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-n8.1.3-27-g8dca1586f4-win64-lgpl-shared-8.1.zip',
    mb: 77, size: 80356594, sha256: '5cef7bc48e513f3cee7c881e8b2999d835541edb1846c3e89443a67f8f8556ab',
    keep: /^(ffmpeg\.exe|ffprobe\.exe|[\w.-]+\.dll|LICENSE\.txt)$/i
  };
  const FFMPEG_FILES = ['ffmpeg.exe', 'ffprobe.exe', 'avcodec-62.dll', 'avdevice-62.dll', 'avfilter-11.dll',
    'avformat-62.dll', 'avutil-60.dll', 'swresample-6.dll', 'swscale-9.dll', 'LICENSE.txt'];
  function bundledFfmpeg() {
    return IS_WIN && hasFiles(FFMPEG_DIR, FFMPEG_FILES) ? path.join(FFMPEG_DIR, FFMPEG_FILES[0]) : null;
  }
  async function installFfmpeg(onStatus, onProgress) {
    if (!IS_WIN) throw new Error('ffmpeg not found. Install it with: brew install ffmpeg');
    if (bundledFfmpeg()) return bundledFfmpeg();
    await installArchive(FFMPEG, FFMPEG_DIR, FFMPEG_FILES, 'ffmpeg', onStatus, onProgress);
    return bundledFfmpeg();
  }
  const installs = new Map();
  function installArchive(asset, dest, names, label, onStatus, onProgress) {
    if (!installs.has(dest)) {
      installs.set(dest, unpackArchive(asset, dest, names, label, onStatus, onProgress).finally(() => installs.delete(dest)));
    }
    return installs.get(dest);
  }
  async function unpackArchive(asset, dest, names, label, onStatus, onProgress) {
    const zip = dest + '.zip';
    if (!await validFile(zip, asset)) {
      if (onStatus) onStatus('downloading ' + label + ' (' + asset.mb + ' MB, once)');
      await download(asset.url, zip, onProgress, asset);
    }
    if (onStatus) onStatus('unpacking ' + label);
    const tmp = fs.mkdtempSync(dest + '-');
    const ready = path.join(tmp, 'ready'), expanded = path.join(tmp, 'archive');
    const q = s => "'" + s.replace(/'/g, "''") + "'";
    try {
      await runExit('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '$ProgressPreference = "SilentlyContinue"; Expand-Archive -LiteralPath ' + q(zip) + ' -DestinationPath ' + q(expanded) + ' -Force']);
      mkdirp(ready);
      const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(f => {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (asset.keep.test(f.name)) fs.renameSync(p, path.join(ready, f.name));
      });
      walk(expanded);
      if (!hasFiles(ready, names)) throw new Error('The ' + label + ' archive is missing required files.');
      if (!hasFiles(dest, names)) {
        fs.rmSync(dest, { recursive: true, force: true });
        try { fs.renameSync(ready, dest); } catch (e) { if (!hasFiles(dest, names)) throw e; }
      }
      fs.rmSync(zip, { force: true });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  // ── whisper.cpp runner ──────────────────────────────────────────────
  let active = null;
  function cppRun(cli, args, onProgress) {
    return new Promise((resolve, reject) => {
      const p = cp.spawn(cli, args, { windowsHide: true, cwd: path.dirname(cli) });
      active = p;
      let err = '';
      const onData = d => {
        const s = d.toString();
        err += s; if (err.length > 20000) err = err.slice(-20000);
        const re = /progress\s*=\s*(\d+)%/g; let m, last = null;
        while ((m = re.exec(s))) last = +m[1];
        if (last != null && onProgress) onProgress(last / 100);
      };
      p.stderr.on('data', onData);
      p.stdout.on('data', onData);
      p.on('error', reject);
      let settled = false;
      const finish = code => {
        if (settled) return; settled = true; active = null;
        if (code === 0) resolve();
        else reject(new Error('whisper-cli exited ' + code + ': ' + err.trim().split(/\r?\n/).slice(-3).join(' | ')));
      };
      p.on('exit', code => setTimeout(() => finish(code), 150));   // CEP: 'close' can hang
      p.on('close', finish);
    });
  }

  function cppEngine(cli, gpu) {
    async function one(wav, outJson, opts, onProgress) {
      let shown = -1;
      const modelPath = await ensureCppModel(opts.model || 'large-v3', opts.onStatus, f => {
        const pct = Math.floor(f * 20) * 5;
        if (pct !== shown && opts.onStatus) { shown = pct; opts.onStatus('downloading the speech model… ' + pct + '%'); }
      });
      const prompt = [opts.verbatim !== false ? VERBATIM_PROMPT : '', opts.hotwords ? opts.hotwords.trim() + '.' : '']
        .filter(Boolean).join(' ');
      const outBase = outJson.replace(/\.json$/i, '') + '.cpp';
      // -mc: a little carried context. 0 would match transcribe.py's
      // condition_on_previous_text=False, but in whisper.cpp it also drops
      // the prompt, and with it most um/uh (measured: 4 fillers vs 11 on a
      // 15 min stream; 32 gives 12, no repetition loops). The prompt is
      // re-sent with every window (--carry-initial-prompt).
      const args = ['-m', modelPath, '-f', wav, '-l', opts.language || 'auto',
                    '-mc', '32', '-bs', '5', '-ojf', '-of', outBase, '-pp', '-np'];
      if (prompt) args.push('--prompt', prompt, '--carry-initial-prompt');
      if (!gpu) args.push('-t', String(cpuThreads()));
      if (opts.onStatus) opts.onStatus('transcribing on ' + (gpu ? 'the GPU' : 'the CPU (' + cpuThreads() + ' threads)'));
      await cppRun(cli, args, onProgress);
      const raw = cppToWords(JSON.parse(fs.readFileSync(outBase + '.json', 'utf8')));
      try { fs.unlinkSync(outBase + '.json'); } catch (e) {}
      const buf = fs.readFileSync(wav);
      const pcm = new Int16Array(buf.buffer, buf.byteOffset + 44, (buf.length - 44) >> 1);
      const f = dropSilentWords(raw.words, pcm, 16000);
      if (f.dropped && opts.onStatus) opts.onStatus('dropped ' + f.dropped + ' word(s) Whisper heard in silence');
      const res = { language: raw.language, duration: pcm.length / 16000, words: f.words.map(({ g, ...w }) => w) };
      fs.writeFileSync(outJson, JSON.stringify(res));
      return res;
    }
    return {
      name: gpu ? 'whisper.cpp (GPU)' : 'whisper.cpp (CPU)', kind: 'cpp', gpu,
      transcribe(wav, opts, onProgress) {
        return one(wav, wav.replace(/\.wav$/i, '') + '.words.json', opts || {}, onProgress);
      },
      async transcribeMany(jobs, opts, onProgress) {
        opts = opts || {};
        const out = [];
        for (let k = 0; k < jobs.length; k++) {
          if (opts.onJob) opts.onJob(k);
          const r = await one(jobs[k].input, jobs[k].output, opts, f => onProgress && onProgress(k, f));
          if (opts.onJobDone) opts.onJobDone(k, r.words.length);
          out.push(r);
        }
        return out;
      },
      detectSounds: null,           // needs the AudioSet model: Python or cloud
      cancel() { cancelDownload(); if (active) { try { active.kill(); } catch (e) {} } }
    };
  }

  // ── python (faster-whisper) via the existing media.js runners ───────
  function pythonEngine(M, python, extDir) {
    const tool = n => path.join(extDir || '.', 'tools', n);
    return {
      name: 'faster-whisper (Python)', kind: 'python', gpu: null, python,
      transcribe: (wav, opts, onProgress) => M.transcribe(python, tool('transcribe.py'), wav, opts, onProgress),
      transcribeMany: (jobs, opts, onProgress) => M.transcribeMany(python, tool('transcribe.py'), jobs, opts, onProgress),
      // needs torch + transformers too (pickSounds checks)
      detectSounds: (wav, opts, onProgress) => M.detectSounds(python, tool('sounds.py'), wav, opts, onProgress),
      cancel: () => M.cancel()
    };
  }

  // ── cloud wrapper (js/cloud.js does the HTTP) ───────────────────────
  function cloudEngine(C, tools, consent) {
    return {
      name: 'MultiCut Cloud', kind: 'cloud', gpu: true,
      async transcribe(wav, opts, onProgress) {
        const r = await C.run('transcribe', wav, tools, opts, onProgress, consent);
        fs.writeFileSync(wav.replace(/\.wav$/i, '') + '.words.json', JSON.stringify(r));
        return r;
      },
      async transcribeMany(jobs, opts, onProgress) {
        opts = opts || {};
        // all tracks go up at once; the server runs them in parallel
        const prog = jobs.map(() => 0);
        const res = await Promise.all(jobs.map((j, k) => C.run('transcribe', j.input, tools, opts, f => {
          prog[k] = f; if (onProgress) onProgress(k, f);
        }, consent).then(r => {
          fs.writeFileSync(j.output, JSON.stringify(r));
          if (opts.onJobDone) opts.onJobDone(k, r.words.length);
          return r;
        })));
        return res;
      },
      async detectSounds(wav, opts, onProgress) {
        const r = await C.run('sounds', wav, tools, opts, onProgress, consent);
        fs.writeFileSync(wav.replace(/\.wav$/i, '') + '.sounds.json', JSON.stringify(r));
        return r;
      },
      cancel: () => C.cancel()
    };
  }

  // ── choosing ────────────────────────────────────────────────────────
  // prefs: { engine: 'auto'|'local'|'cloud'|'python', python, device,
  //          extDir, M, cloud (MCCloud), tools (ffmpeg paths) }
  // auto:  faster-whisper if installed > whisper.cpp on an NVIDIA GPU > CPU.
  // local: whisper.cpp only (GPU build if installed).
  async function pick(prefs) {
    const { M, extDir } = prefs;
    const engine = prefs.engine || 'auto';
    const wantCpu = prefs.device === 'cpu';
    const cpuCli = cliIn(cpuEngineDir(extDir));
    const gpuCli = !wantCpu && nvidia() && gpuEngineInstalled() ? cliIn(GPU_DIR) : null;
    const findPy = () => M.findPython(prefs.python || null);

    if (engine === 'cloud') {
      if (!prefs.cloud || !prefs.cloud.signedIn()) throw new Error('Sign in to MultiCut Cloud first (Settings → Account).');
      return cloudEngine(prefs.cloud, prefs.tools, prefs.cloudConsent);
    }
    if (engine === 'python') {
      const py = findPy();
      if (!py) throw new Error('Python with faster-whisper not found. Install it (pip install faster-whisper) or set the path in Settings.');
      return pythonEngine(M, py, extDir);
    }
    // Auto passing over a Python that is there but didn't answer is a
    // fallback, not a choice: say so, and the panel picks again next run.
    let fallback = null;
    if (engine === 'auto') {
      // anyone who already set up faster-whisper keeps it (batched, tested)
      const py = findPy();
      if (py) return pythonEngine(M, py, extDir);
      const bad = (M.pythonProbe ? M.pythonProbe() : []).filter(p => p.why !== 'no faster-whisper');
      if (bad.length) fallback = 'faster-whisper check ' + bad.map(p => p.why + ' (' + p.python + ')').join(', ');
    }
    const mark = e => { if (fallback) e.fallback = fallback; return e; };
    // 'local' and the rest of 'auto': whisper.cpp
    if (gpuCli) return mark(cppEngine(gpuCli, true));
    if (cpuCli) return mark(cppEngine(cpuCli, false));
    const py = findPy();
    if (py) return pythonEngine(M, py, extDir);
    throw new Error('No speech engine found: the panel’s engine folder is missing. Reinstall MultiCut Pro.');
  }

  // Cough detection only exists in Python and in the cloud. Prefer the
  // local Python model unless the user chose MultiCut Cloud.
  async function pickSounds(prefs) {
    if (prefs.engine === 'cloud') return pick(prefs);
    const py = prefs.M.findPython(prefs.python || null);
    if (py) {
      try {
        cp.execFileSync(py, ['-c', 'import torch, transformers'], { windowsHide: true, stdio: 'ignore', timeout: 60000 });
        return pythonEngine(prefs.M, py, prefs.extDir);
      } catch (e) {}
    }
    throw new Error('Cough detection needs Python with PyTorch and Transformers, or choose MultiCut Cloud under Settings → Transcription.');
  }

  // What can this PC run? (replaces tools/syscheck.py: no Python needed)
  function sysCheck(extDir) {
    const g = nvidia();
    return {
      gpu: g ? g.name : null, vram_gb: g ? g.vram_gb : 0,
      cpu: (os.cpus()[0] || {}).model || os.arch(), cores: os.cpus().length,
      ram_gb: Math.round(os.totalmem() / 2 ** 30 * 10) / 10,
      cpu_engine: !!cliIn(cpuEngineDir(extDir)), gpu_engine: gpuEngineInstalled(),
      models: Object.keys(CPP_MODELS).filter(k => {
        const m = CPP_MODELS[k], st = fileStat(path.join(MODEL_DIR, m.file));
        return st && st.size === m.size;
      })
    };
  }

  return { cppToWords, dropSilentWords, VERBATIM_PROMPT, CPP_MODELS, pick, pickSounds, sysCheck, nvidia, installGpuEngine, installFfmpeg, bundledFfmpeg,
           gpuEngineInstalled, ensureCppModel, download, cancelDownload, sha256File, HOME, MODEL_DIR, cpuEngineDir, cpuThreads };
});
