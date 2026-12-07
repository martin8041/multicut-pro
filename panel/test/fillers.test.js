// Filler cuts must not clip the next word: node test/fillers.test.js
// Real case: "owned the bar in, uh, Edinburgh." -- Whisper puts "Edinburgh"
// at 62.94 s but it audibly starts at ~62.70 s; cutting up to Whisper's time
// removed "Edin".
'use strict';
const D = require('../js/detect.js');
const fx = require('./fixtures/edinburgh.json');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

const pad = Math.round(fx.from / fx.hop);
const env = new Float32Array(pad + fx.env.length).fill(-90);
fx.env.forEach((v, i) => { env[pad + i] = v; });
const words = fx.words;
const uh = D.findFillers(words, {}).find(c => /^uh/i.test(c.text));
check(!!uh, 'finds the "uh"');
const edin = words.find(w => /Edinburgh/.test(w.w));
const r = D.trimCutToSpeech({ start: uh.start, end: uh.end, s: words[uh.i0].s, e: words[uh.i1].e }, env, fx.hop);
console.log('  Whisper-only cut ' + uh.start.toFixed(2) + '-' + uh.end.toFixed(2) + ', audio-checked ' + r.start.toFixed(2) + '-' + r.end.toFixed(2) + ' (Edinburgh at ' + edin.s.toFixed(2) + ' per Whisper)');
check(uh.end > 62.7, 'without the audio check the cut runs into "Edinburgh" (the bug)');
check(r.end <= 62.70, 'with it the cut stops before "Edinburgh" audibly starts (62.70 s)');
check(r.start <= words[uh.i0].s + 0.05 && r.end >= words[uh.i0].e - 0.05, 'the "uh" itself is still cut');

// synthetic: no gap in the audio -> cut unchanged; a clean gap -> cut ends at the rise
const flat = new Float32Array(400).fill(-20);
const same = D.trimCutToSpeech({ start: 2, end: 3, s: 2.1, e: 2.5 }, flat, 0.025);
check(same.start === 2 && same.end === 3, 'continuous sound: cut left as is');
const g = new Float32Array(400).fill(-60);
for (let h = 84; h < 100; h++) g[h] = -20;     // filler 2.1-2.5 s
for (let h = 108; h < 160; h++) g[h] = -18;    // next word starts at 2.7 s
const t = D.trimCutToSpeech({ start: 2.05, end: 2.95, s: 2.1, e: 2.5 }, g, 0.025);
check(t.end <= 2.7 && t.end >= 2.5, 'cut ends between the filler and the next word (' + t.end.toFixed(2) + ')');

// True Detective 4: Whisper wrote 16 s of AJ talking as "Mm -hmm. Mm -hmm."
// (the last "-hmm." 12.5 s long); cutting those "fillers" took his sentence
{
  const ws = require('./fixtures/td4/mmhmm_words.json');
  const c = D.findFillers(ws, {});
  const mm = c.filter(x => /^(mm|-hmm)/i.test(x.text));
  check(mm.length === 4 && mm.every(x => !x.on && x.suspect), 'impossible "Mm-hmm" timings are left in and flagged (' + mm.map(x => x.on).join(',') + ')');
  const um = c.find(x => x.text.indexOf('um') === 0);
  check(um && um.on, 'a normal "um" nearby is still cut');
  check(c.filter(x => x.on).every(x => x.end - x.start < 1.6), 'no ticked cut is longer than a filler can be');
}
// cuts found on an edit, re-applied to the original: piece by piece
{
  // the edit plays original 0-10 then 20-30 (10 s of silence removed)
  const pieces = [{ start: 0, end: 10, inPoint: 5, path: 'mic.wav' }, { start: 10, end: 20, inPoint: 25, path: 'mic.wav' }];
  const flat = [{ start: 0, end: 40, inPoint: 5, path: 'mic.wav' }];
  const r = D.rangeMapper(pieces, flat).range(9.8, 10.3);
  check(r.length === 2 && Math.abs(r[0].start - 9.8) < 1e-6 && Math.abs(r[0].end - 10) < 1e-6 && Math.abs(r[1].start - 20) < 1e-6 && Math.abs(r[1].end - 20.3) < 1e-6,
    'a filler across an earlier cut maps to its two halves, not 9.8-20.3 (' + JSON.stringify(r) + ')');
  // the same 5 s of a file used twice in the original: nearest one wins
  const flat2 = [{ start: 0, end: 30, inPoint: 0, path: 'a.wav' }, { start: 30, end: 35, inPoint: 20, path: 'a.wav' }];
  const m = D.rangeMapper([{ start: 0, end: 5, inPoint: 21, path: 'a.wav' }, { start: 5, end: 10, inPoint: 20, path: 'a.wav' }], flat2);
  const first = m.range(0.5, 1)[0], again = m.range(6, 6.5)[0];
  check(Math.abs(first.start - 21.5) < 1e-6 && Math.abs(again.start - 21) < 1e-6, 'repeated media resolved by continuity');
}
// Scraps of fillers left in: Whisper stamps a filler up to 0.3 s late, so a
// cut by its times leaves the filler's start. Real audio (25 ms levels).
{
  const cases = require('./fixtures/filler_edges.json');
  const cut = (c, re) => {
    const env = new Float32Array(Math.round(c.from / c.hop) + c.env.length).fill(-90);
    c.env.forEach((v, i) => { env[Math.round(c.from / c.hop) + i] = v; });
    const x = D.findFillers(c.words, {}).find(f => re.test(f.text));
    const nb = i => { const w = c.words[i]; return w ? { s: w.s, e: w.e, n: String(w.w).replace(/[^a-z0-9]/gi, '').length } : null; };
    return D.trimCutToSpeech({ start: x.start, end: x.end, s: c.words[x.i0].s, e: c.words[x.i1].e, prev: nb(x.i0 - 1), next: nb(x.i1 + 1) }, env, c.hop);
  };
  const a = cut(cases[0], /^uh/i);     // "pulls" ends 3108.58, "uh" sounds 3108.68-3109.15, stamped 3108.99
  check(a.start >= 3108.58 && a.start <= 3108.68, 'a late-stamped "uh" is cut from where it really starts (' + a.start.toFixed(2) + '), not 0.3 s in');
  const b = cut(cases[1], /^um/i);     // "because" ends 224.70, "um" sounds 224.80-225.27, stamped 225.08
  check(b.start >= 224.70 && b.start <= 224.80, 'same for "um" after "because" (' + b.start.toFixed(2) + ')');
  const c = cut(cases[2], /^you know/i);   // "And" is the first 0.1 s of the same burst: Whisper is EARLY here
  check(c.start >= 45.70, 'the cut never widens into the word before ("And" stays, cut starts ' + c.start.toFixed(2) + ')');
}

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
