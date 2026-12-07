// whisper.cpp output -> transcript words, and the silence filter:
//   node test/asr.test.js
// With MC_ASR_WAV=<16 kHz mono wav> it also runs the real engine (GPU build
// if installed, else the bundled CPU build) on that file.
'use strict';
const path = require('path');
const fs = require('fs');
const A = require('../js/asr.js');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

const tok = (text, from, to, p) => ({ text, offsets: { from, to }, p: p == null ? 0.9 : p });
const j = { result: { language: 'en' }, transcription: [
  { tokens: [tok('[_BEG_]', 0, 0), tok(' So', 0, 200), tok(',', 200, 210, 0.5), tok(' um', 400, 700, 0.6), tok(',', 700, 710),
             tok(' O', 900, 1000), tok("'Brien", 1000, 1300), tok(' said', 1300, 1500), tok(' mm', 1600, 1700), tok('-hmm', 1700, 1900), tok('.', 1900, 1900), tok('[_TT_95]', 1900, 1900)] },
  { tokens: [tok(' Yeah', 3000, 3300), tok('<|endoftext|>', 3300, 3300)] }
] };
const r = A.cppToWords(j);
const ws = r.words.map(w => w.w);
check(JSON.stringify(ws) === JSON.stringify(['So,', 'um,', "O'Brien", 'said', 'mm-hmm.', 'Yeah']), 'tokens merge into words like faster-whisper (' + ws.join(' | ') + ')');
check(r.words[0].p === 0.9 && r.words[1].p === 0.6, 'word probability ignores punctuation tokens');
check(r.words[2].s === 0.9 && r.words[2].e === 1.3, "a word spans all its tokens (O'Brien 0.9-1.3)");
check(r.words.every(w => w.sp === true), 'every word here had a leading space');
check(r.words[5].g !== r.words[4].g, 'words remember their segment');

// silence filter: 3 s of speech-level noise, 10 s silence, 3 s noise
const rate = 16000, pcm = new Int16Array(rate * 16);
for (let i = 0; i < pcm.length; i++) {
  const t = i / rate, loud = t < 3 || t >= 13;
  pcm[i] = Math.round((Math.random() * 2 - 1) * (loud ? 6000 : 20));
}
const words = [
  { s: 0.5, e: 0.9, w: 'real', g: 0 }, { s: 2.0, e: 2.4, w: 'speech', g: 0 },
  { s: 6.0, e: 6.2, w: 'you', g: 1 },                          // hallucinated in silence
  { s: 9.0, e: 9.4, w: 'Thank', g: 2 }, { s: 9.4, e: 9.8, w: 'you.', g: 2 },
  { s: 12.0, e: 12.6, w: 'early', g: 3 }, { s: 13.2, e: 13.6, w: 'word', g: 3 }   // mistimed word, segment has speech
];
const f = A.dropSilentWords(words, pcm, rate);
check(f.dropped === 3 && !f.words.some(w => /you|Thank/.test(w.w)), 'drops segments that are silent end to end (' + f.dropped + ')');
check(f.words.some(w => w.w === 'early'), 'keeps a mistimed word whose segment has speech');

(async () => {
  // Auto: a Python that is there but didn't answer is a flagged fallback;
  // no faster-whisper anywhere is a normal choice.
  const ext0 = path.join(__dirname, '..');
  const stub = probe => ({ findPython: () => null, pythonProbe: () => probe });
  const fb = await A.pick({ M: stub([{ python: 'C:\\py\\python.exe', why: 'timed out' }]), extDir: ext0, engine: 'auto' });
  check(fb.kind === 'cpp' && /timed out \(C:\\py\\python\.exe\)/.test(fb.fallback || ''), 'auto fallback after a timed-out Python is flagged (' + fb.fallback + ')');
  const plain = await A.pick({ M: stub([{ python: 'C:\\py\\python.exe', why: 'no faster-whisper' }]), extDir: ext0, engine: 'auto' });
  check(plain.kind === 'cpp' && !plain.fallback, 'no faster-whisper installed: whisper.cpp, no warning');
  const loc = await A.pick({ M: stub([{ python: 'x', why: 'timed out' }]), extDir: ext0, engine: 'local' });
  check(!loc.fallback, '"This PC" engine never counts as a fallback');
  const py = await A.pick({ M: { findPython: () => 'C:\\py\\python.exe', pythonProbe: () => [] }, extDir: ext0, engine: 'auto' });
  check(py.kind === 'python' && !py.fallback, 'auto keeps faster-whisper when found');
  const signed = { M: stub([]), extDir: ext0, engine: 'auto', device: 'cpu', cloud: { signedIn: () => true } };
  check((await A.pick(signed)).kind === 'cpp', 'Automatic stays on this PC even when signed in to Cloud');
  let coughError;
  try { await A.pickSounds(signed); } catch (e) { coughError = e; }
  check(coughError && /choose MultiCut Cloud/.test(coughError.message), 'Automatic cough detection stays local and requires a choice if Python is missing');
  const optedIn = { ...signed, engine: 'cloud', cloudConsent: () => true };
  check((await A.pick(optedIn)).kind === 'cloud' && (await A.pickSounds(optedIn)).kind === 'cloud',
    'explicit MultiCut Cloud selection enables both cloud engines');

  const wav = process.env.MC_ASR_WAV;
  if (wav && fs.existsSync(wav)) {
    const ext = path.join(__dirname, '..');
    const M = { findPython: () => null };
    const eng = await A.pick({ M, extDir: ext, engine: 'local' });
    const t0 = Date.now();
    const out = await eng.transcribe(wav, { model: 'turbo', onStatus: s => console.log('  ' + s) });
    check(out.words.length > 0 && out.words.every(w => w.s <= w.e && w.g === undefined), eng.name + ': ' + out.words.length + ' words in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
  }
  if (failed) { console.log(failed + ' failed'); process.exit(1); }
  console.log('all passed');
})();
