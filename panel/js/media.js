// MultiCut Pro -- media layer (Node.js inside CEP, or plain node for tests).
// Decodes any source Premiere can use via ffmpeg into a cached 16 kHz
// mono PCM file, then builds loudness envelopes and timeline mixdowns
// from that cache without ever holding a whole file in memory.

(function (root, factory) {
  if (typeof window !== 'undefined' && window.document) {
    const r = window.cep_node ? window.cep_node.require : (typeof window.require === 'function' ? window.require : null);
    try { window.MCMedia = r ? factory(r) : null; } catch (e) { window.MCMedia = null; console.error('[MultiCut] media init', e); }
  } else module.exports = factory(require);
})(typeof self !== 'undefined' ? self : this, function (req) {
  'use strict';

  const fs = req('fs'), path = req('path'), os = req('os');
  const cp = req('child_process'), crypto = req('crypto');
  // Node globals are not window globals after a CEP page reload
  const process = req('process'), Buffer = req('buffer').Buffer;

  const RATE = 16000;                 // analysis + whisper sample rate
  const CACHE_DIR = path.join(os.tmpdir(), 'MultiCutPro');
  const CHUNK = 1 << 18;              // samples per read (512 KB)

  function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} return d; }
  const tick = () => new Promise(r => setTimeout(r, 0));

  // ── tool discovery ──────────────────────────────────────────────
  function exists(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

  function whichAll(name) {
    try {
      const out = cp.execFileSync(process.platform === 'win32' ? 'where' : 'which', [name],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    } catch (e) { return []; }
  }

  function findFfmpeg(preferred) {
    const exe = process.platform === 'win32' ? '.exe' : '';
    const home = os.homedir();
    const cands = [];
    if (preferred) cands.push(preferred);
    cands.push(...whichAll('ffmpeg'));
    cands.push(
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\VoukoderPro\\ffmpeg.exe',
      path.join(home, 'scoop', 'shims', 'ffmpeg.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg');
    for (const c of cands) {
      if (!c) continue;
      const p = c.endsWith(exe) || !exe ? c : c + exe;
      if (exists(p)) {
        const probe = path.join(path.dirname(p), 'ffprobe' + exe);
        return { ffmpeg: p, ffprobe: exists(probe) ? probe : null };
      }
    }
    return null;
  }

  // Locates faster_whisper with find_spec instead of importing it: a real
  // import loads CTranslate2 + the CUDA libraries, and on a cold disk that
  // ran past the timeout, so Auto quietly fell back to whisper.cpp.
  const PY_PROBE = 'import importlib.util,sys; sys.exit(0 if importlib.util.find_spec("faster_whisper") else 3)';
  let lastProbe = [];
  // what the last findPython saw: [{ python, why: 'timed out'|'no faster-whisper'|'failed' }]
  function pythonProbe() { return lastProbe.slice(); }

  function findPython(preferred) {
    lastProbe = [];
    const home = os.homedir();
    const cands = [];
    if (preferred) cands.push(preferred);
    cands.push(
      path.join(home, 'miniconda3', 'python.exe'),
      path.join(home, 'anaconda3', 'python.exe'),
      ...whichAll('python').filter(p => p.indexOf('WindowsApps') < 0),
      ...whichAll('python3'));
    const seen = new Set();
    for (const c of cands) {
      if (!c || seen.has(c) || !exists(c)) continue;
      seen.add(c);
      try {
        cp.execFileSync(c, ['-c', PY_PROBE], { windowsHide: true, stdio: 'ignore', timeout: 30000 });
        return c;
      } catch (e) {
        const why = e.code === 'ETIMEDOUT' || (e.signal && e.status === null) ? 'timed out'
                  : e.status === 3 ? 'no faster-whisper' : 'failed';
        lastProbe.push({ python: c, why });
      }
    }
    return null;
  }

  // ── process helpers ─────────────────────────────────────────────
  function run(exe, args, opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      const p = cp.spawn(exe, args, { windowsHide: true });
      let out = '', err = '';
      p.stdout.on('data', d => {
        const s = d.toString();
        out += s;
        if (opts.onLine) s.split(/\r?\n/).forEach(l => l && opts.onLine(l));
      });
      p.stderr.on('data', d => { err += d.toString(); if (err.length > 20000) err = err.slice(-20000); });
      p.on('error', reject);
      // 'exit' rather than only 'close': inside CEP, 'close' can wait forever
      // on a pipe that never closes even though the process is gone.
      let settled = false;
      const finish = code => {
        if (settled) return; settled = true;
        if (code === 0 || (opts.isDone && opts.isDone())) resolve(out);
        else reject(new Error(path.basename(exe) + ' exited ' + code + ': ' + err.trim().split(/\r?\n/).slice(-3).join(' | ')));
      };
      p.on('exit', code => setTimeout(() => finish(code), 150));
      p.on('close', code => finish(code));
      if (opts.onSpawn) opts.onSpawn(p);
    });
  }

  // ── probing / decoding ──────────────────────────────────────────
  const probeCache = {};
  async function probe(tools, file) {
    if (probeCache[file]) return probeCache[file];
    let info = { streams: [], duration: 0 };
    if (tools.ffprobe) {
      try {
        const out = await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'a',
          '-show_entries', 'stream=index,channels:format=duration', '-of', 'json', file]);
        const j = JSON.parse(out);
        info.streams = (j.streams || []).map(s => ({ index: s.index, channels: s.channels || 1 }));
        info.duration = parseFloat((j.format || {}).duration) || 0;
      } catch (e) { /* fall back to ffmpeg defaults */ }
    }
    probeCache[file] = info;
    return info;
  }

  function cacheKey(file, sel) {
    let st = { size: 0, mtimeMs: 0 };
    try { st = fs.statSync(file); } catch (e) {}
    return crypto.createHash('sha1')
      .update([file, st.size, st.mtimeMs, sel.stream | 0, sel.channel == null ? 'mix' : sel.channel, RATE].join('|'))
      .digest('hex').slice(0, 20);
  }

  // sel: { stream: audio stream ordinal (0-based), channel: null = mix }
  const decoding = {};
  async function decode(tools, file, sel, onProgress) {
    sel = sel || {};
    ensureDir(CACHE_DIR);
    const out = path.join(CACHE_DIR, cacheKey(file, sel) + '.s16');
    if (exists(out)) return out;
    if (decoding[out]) return decoding[out];
    const tmp = out + '.part';
    const af = sel.channel == null ? [] : ['-af', 'pan=mono|c0=c' + (sel.channel | 0)];
    const args = ['-v', 'error', '-nostdin', '-y', '-i', file,
                  '-map', '0:a:' + (sel.stream | 0), ...af,
                  '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-progress', 'pipe:1', tmp];
    const info = await probe(tools, file);
    decoding[out] = run(tools.ffmpeg, args, {
      onLine: l => {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
        if (m && onProgress && info.duration) onProgress(Math.min(1, parseInt(m[1], 10) / 1e6 / info.duration));
      }
    }).then(() => { fs.renameSync(tmp, out); return out; })
      .finally(() => { delete decoding[out]; });
    return decoding[out];
  }

  // ── filters ─────────────────────────────────────────────────────
  function biquad(type, f, q) {
    const w = 2 * Math.PI * f / RATE, cw = Math.cos(w), a = Math.sin(w) / (2 * (q || Math.SQRT1_2));
    let b0, b1, b2;
    if (type === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; }
    else               { b0 = (1 - cw) / 2; b1 = 1 - cw;    b2 = (1 - cw) / 2; }
    const a0 = 1 + a, a1 = -2 * cw, a2 = 1 - a;
    const c = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return x => {
      const y = c[0] * x + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      return y;
    };
  }

  // ── envelopes ───────────────────────────────────────────────────
  // RMS loudness (dBFS) per `hop` seconds of a cached PCM file.
  // opts: { hp: Hz, lp: Hz } optional band-limiting (for speaker
  // detection: reject rumble/hiss so bleed compares fairly).
  const envCache = {};
  async function envelope(pcmPath, hop, opts) {
    opts = opts || {};
    const hp = opts.hp > 20 ? opts.hp : 0;
    const lp = opts.lp > 0 && opts.lp < RATE / 2 - 100 ? opts.lp : 0;
    const key = pcmPath + '|' + hop + '|' + hp + '|' + lp;
    if (envCache[key]) return envCache[key];
    const perHop = Math.max(1, Math.round(RATE * hop));
    const total = Math.floor(fs.statSync(pcmPath).size / 2);
    const db = new Float32Array(Math.ceil(total / perHop));
    const fHp = hp ? biquad('hp', hp) : null, fLp = lp ? biquad('lp', lp) : null;
    const fd = fs.openSync(pcmPath, 'r');
    const buf = Buffer.alloc(CHUNK * 2);
    let pos = 0, hopIdx = 0, sum = 0, n = 0, reads = 0;
    try {
      while (pos < total) {
        const want = Math.min(CHUNK, total - pos);
        const got = fs.readSync(fd, buf, 0, want * 2, pos * 2) >> 1;
        if (got <= 0) break;
        for (let i = 0; i < got; i++) {
          let v = buf.readInt16LE(i * 2) / 32768;
          if (fHp) v = fHp(v);
          if (fLp) v = fLp(v);
          sum += v * v; n++;
          if (n === perHop) { db[hopIdx++] = 10 * Math.log10(sum / n + 1e-10); sum = 0; n = 0; }
        }
        pos += got;
        if ((++reads & 7) === 0) await tick();
      }
      if (n > 0 && hopIdx < db.length) db[hopIdx++] = 10 * Math.log10(sum / n + 1e-10);
    } finally { fs.closeSync(fd); }
    envCache[key] = db;
    return db;
  }

  // Project clips (sequence time) onto a timeline-length envelope,
  // taking the loudest source where clips overlap.
  // clips: [{ start, end, inPoint, env, speed }]
  function timelineEnvelope(clips, duration, hop) {
    const len = Math.ceil(duration / hop);
    const out = new Float32Array(len).fill(-100);
    for (const c of clips) {
      if (!c.env) continue;
      const speed = c.speed > 0 ? c.speed : 1;
      // hearStart/hearEnd: audible range incl. crossfade overlaps
      const cs = c.hearStart != null ? c.hearStart : c.start, ce = c.hearEnd != null ? c.hearEnd : c.end;
      const cin = c.hearStart != null ? c.hearIn : c.inPoint;
      const h0 = Math.max(0, Math.floor(cs / hop));
      const h1 = Math.min(len, Math.ceil(ce / hop));
      for (let h = h0; h < h1; h++) {
        const src = cin + (h * hop - cs) * speed;
        const si = Math.floor(src / hop);
        if (si >= 0 && si < c.env.length && c.env[si] > out[h]) out[h] = c.env[si];
      }
    }
    return out;
  }

  // Render a 16 kHz mono WAV of the timeline (for transcription) by
  // summing cached PCM of every clip. Streams in 30 s blocks.
  // clips: [{ start, end, inPoint, pcm, speed }]
  async function mixTimelineWav(clips, duration, outPath, onProgress) {
    const total = Math.ceil(duration * RATE);
    const fdOut = fs.openSync(outPath, 'w');
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + total * 2, 4); header.write('WAVE', 8);
    header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22); header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(total * 2, 40);
    fs.writeSync(fdOut, header);
    const fds = {};
    const openPcm = p => fds[p] || (fds[p] = { fd: fs.openSync(p, 'r'), len: Math.floor(fs.statSync(p).size / 2) });
    const BLOCK = RATE * 30;
    const acc = new Float32Array(BLOCK);
    const outBuf = Buffer.alloc(BLOCK * 2);
    let readBuf = Buffer.alloc(BLOCK * 2);
    try {
      for (let b0 = 0; b0 < total; b0 += BLOCK) {
        const b1 = Math.min(total, b0 + BLOCK);
        acc.fill(0);
        for (const c of clips) {
          if (!c.pcm) continue;
          const s0 = Math.max(b0, Math.round(c.start * RATE)), s1 = Math.min(b1, Math.round(c.end * RATE));
          if (s1 <= s0) continue;
          const src = openPcm(c.pcm);
          const speed = c.speed > 0 ? c.speed : 1;
          if (speed === 1) {
            const srcStart = Math.round(c.inPoint * RATE) + (s0 - Math.round(c.start * RATE));
            const n = s1 - s0;
            if (readBuf.length < n * 2) readBuf = Buffer.alloc(n * 2);
            const got = srcStart >= 0 && srcStart < src.len
              ? fs.readSync(src.fd, readBuf, 0, Math.min(n, src.len - srcStart) * 2, srcStart * 2) >> 1 : 0;
            for (let i = 0; i < got; i++) acc[s0 - b0 + i] += readBuf.readInt16LE(i * 2) / 32768;
          } else {
            // Speed-changed clip: nearest-sample resample (fine for ASR)
            const tmp = Buffer.alloc(2);
            for (let s = s0; s < s1; s++) {
              const si = Math.round((c.inPoint + (s / RATE - c.start) * speed) * RATE);
              if (si < 0 || si >= src.len) continue;
              fs.readSync(src.fd, tmp, 0, 2, si * 2);
              acc[s - b0] += tmp.readInt16LE(0) / 32768;
            }
          }
        }
        const n = b1 - b0;
        for (let i = 0; i < n; i++) {
          const v = Math.max(-1, Math.min(1, acc[i]));
          outBuf.writeInt16LE(Math.round(v * 32767), i * 2);
        }
        fs.writeSync(fdOut, outBuf, 0, n * 2);
        if (onProgress) onProgress(b1 / total);
        await tick();
      }
    } finally {
      fs.closeSync(fdOut);
      Object.values(fds).forEach(f => { try { fs.closeSync(f.fd); } catch (e) {} });
    }
    return outPath;
  }

  // ── transcription (faster-whisper via tools/transcribe.py) ─────
  let activeProc = null;
  async function transcribe(python, scriptPath, wavPath, opts, onProgress) {
    opts = opts || {};
    const outJson = wavPath.replace(/\.wav$/i, '') + '.words.json';
    const args = [scriptPath, wavPath, outJson,
                  '--model', opts.model || 'large-v3',
                  '--language', opts.language || 'auto',
                  '--device', opts.device || 'cuda'];
    if (opts.verbatim !== false) args.push('--verbatim');
    if (opts.hotwords) args.push('--hotwords', opts.hotwords);
    // If the process reports "done" but hangs on exit, kill it after 5 s
    // and accept the (already written) result.
    let done = false, killTimer = null;
    await run(python, args, {
      isDone: () => done,
      onSpawn: p => { activeProc = p; },
      onLine: l => {
        if (/^STATUS done/.test(l)) { done = true; const pr = activeProc; killTimer = setTimeout(() => { try { pr && pr.kill(); } catch (e) {} }, 5000); }
        const m = /^PROGRESS\s+([\d.]+)/.exec(l);
        if (m && onProgress) onProgress(parseFloat(m[1]));
        else if (/^STATUS\s+/.test(l) && opts.onStatus) opts.onStatus(l.slice(7));
      }
    }).finally(() => { activeProc = null; clearTimeout(killTimer); });
    return JSON.parse(fs.readFileSync(outJson, 'utf8'));
  }
  // Several files with one model load (subtitles: one file per mic).
  // jobs: [{ input: wav, output: json }]; onProgress(jobIndex, 0-1);
  // opts.onJobDone(jobIndex, words). Returns each job's result.
  async function transcribeMany(python, scriptPath, jobs, opts, onProgress) {
    opts = opts || {};
    const listPath = jobs[0].output.replace(/(\.words)?\.json$/i, '') + '.jobs.json';
    fs.writeFileSync(listPath, JSON.stringify(jobs));
    const args = [scriptPath, '@' + listPath, '-', '--model', opts.model || 'large-v3',
                  '--language', opts.language || 'auto', '--device', opts.device || 'cuda'];
    if (opts.verbatim !== false) args.push('--verbatim');
    if (opts.hotwords) args.push('--hotwords', opts.hotwords);
    let done = false, killTimer = null, cur = 0;
    await run(python, args, {
      isDone: () => done,
      onSpawn: p => { activeProc = p; },
      onLine: l => {
        let m;
        if (/^STATUS done/.test(l)) { done = true; const pr = activeProc; killTimer = setTimeout(() => { try { pr && pr.kill(); } catch (e) {} }, 5000); }
        if ((m = /^JOB\s+(\d+)/.exec(l))) { cur = +m[1]; if (opts.onJob) opts.onJob(cur); }
        else if ((m = /^JOBDONE\s+(\d+)\s+(\d+)/.exec(l))) { if (opts.onJobDone) opts.onJobDone(+m[1], +m[2]); }
        else if ((m = /^PROGRESS\s+([\d.]+)/.exec(l))) { if (onProgress) onProgress(cur, parseFloat(m[1])); }
        else if (/^STATUS\s+/.test(l) && opts.onStatus) opts.onStatus(l.slice(7));
      }
    }).finally(() => { activeProc = null; clearTimeout(killTimer); try { fs.unlinkSync(listPath); } catch (e) {} });
    return jobs.map(j => JSON.parse(fs.readFileSync(j.output, 'utf8')));
  }

  // What this PC can run (tools/syscheck.py) -> parsed JSON
  async function sysCheck(python, scriptPath) {
    let out = '';
    await run(python, [scriptPath], { onLine: l => { out += l + '\n'; } });
    const m = /\{[\s\S]*\}/.exec(out);
    return m ? JSON.parse(m[0]) : null;
  }

  // Coughs / throat clears / sneezes on one mic (tools/sounds.py)
  async function detectSounds(python, scriptPath, wavPath, opts, onProgress) {
    opts = opts || {};
    const outJson = wavPath.replace(/\.wav$/i, '') + '.sounds.json';
    let done = false, killTimer = null;
    await run(python, [scriptPath, wavPath, outJson, '--device', opts.device || 'cuda'], {
      isDone: () => done,
      onSpawn: p => { activeProc = p; },
      onLine: l => {
        if (/^STATUS done/.test(l)) { done = true; const pr = activeProc; killTimer = setTimeout(() => { try { pr && pr.kill(); } catch (e) {} }, 5000); }
        const mm = /^PROGRESS\s+([\d.]+)/.exec(l);
        if (mm && onProgress) onProgress(parseFloat(mm[1]));
        else if (/^STATUS\s+/.test(l) && opts.onStatus) opts.onStatus(l.slice(7));
      }
    }).finally(() => { activeProc = null; clearTimeout(killTimer); });
    return JSON.parse(fs.readFileSync(outJson, 'utf8'));
  }
  function cancel() { if (activeProc) { try { activeProc.kill(); } catch (e) {} } }

  // A plain 1 kHz bleep (mono 16-bit WAV) long enough for any single
  // curse; each bleep clip uses only the first part of it.
  function writeBeepWav(p, opts) {
    const o = Object.assign({ freq: 1000, sec: 10, rate: 48000, db: -14 }, opts);
    if (exists(p)) return p;
    const n = Math.round(o.sec * o.rate), amp = Math.pow(10, o.db / 20) * 32767;
    const buf = Buffer.alloc(44 + n * 2);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(o.rate, 24); buf.writeUInt32LE(o.rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * o.freq * i / o.rate) * amp), 44 + i * 2);
    ensureDir(path.dirname(p));
    fs.writeFileSync(p, buf);
    return p;
  }

  function readText(p) { return fs.readFileSync(p, 'utf8'); }
  function writeText(p, text) { ensureDir(path.dirname(p)); fs.writeFileSync(p, text, 'utf8'); return p; }

  function clearCache() {
    let n = 0;
    try {
      for (const f of fs.readdirSync(CACHE_DIR)) { try { fs.unlinkSync(path.join(CACHE_DIR, f)); n++; } catch (e) {} }
    } catch (e) {}
    for (const k in envCache) delete envCache[k];
    return n;
  }

  function cacheSizeMB() {
    let s = 0;
    try { for (const f of fs.readdirSync(CACHE_DIR)) { try { s += fs.statSync(path.join(CACHE_DIR, f)).size; } catch (e) {} } } catch (e) {}
    return s / 1048576;
  }

  return {
    RATE, CACHE_DIR, ensureDir, exists,
    findFfmpeg, findPython, pythonProbe, probe, decode, envelope, timelineEnvelope,
    mixTimelineWav, transcribe, transcribeMany, sysCheck, detectSounds, cancel, readText, writeText, writeBeepWav, clearCache, cacheSizeMB,
    path, os, fs
  };
});
