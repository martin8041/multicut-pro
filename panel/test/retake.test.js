// Retake planning tests: node test/retake.test.js
'use strict';
const R = require('../js/retake.js');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const near = (a, b, e) => Math.abs(a - b) <= (e || 1e-6);
// "text" spoken by spk from s, one word every `step` s
const say = (text, s, spk, step) => text.split(' ').map((w, i) => ({ s: s + i * (step || 0.3), e: s + i * (step || 0.3) + (step || 0.3) * 0.85, w, spk: String(spk) }));

// AJ (0) talks, Nick (1) answers, AJ goes on
const words = [].concat(
  say('So I went to the store yesterday and it was closed.', 1, 0),     // 1.0 .. 4.0
  say('Really?', 4.8, 1),                                               // 4.8 .. 5.05
  say('Yeah the whole place was dark. I could not believe it honestly.', 5.6, 0),   // 5.6 ..
  say('That is wild.', 10, 1)
).sort((a, b) => a.s - b.s);

// ── which words ──
{
  const l = R.lineAt(words, 6.9);                       // inside "the whole place was dark."
  check(l && l.spk === '0', 'lineAt: the speaker under the playhead');
  check(l && words[l.i0].w === 'Yeah' && words[l.i1].w === 'dark.', 'lineAt: stops at the sentence end and the speaker change');
  const l2 = R.lineAt(words, 8.2);
  check(l2 && words[l2.i0].w === 'I' && words[l2.i1].w === 'honestly.', 'lineAt: the next sentence starts after the full stop');
  check(R.lineAt(words, 30) === null, 'lineAt: nothing when nobody talks near the playhead');
  const r = R.lineAt(words, 4.9);
  check(r && r.spk === '1' && words[r.i0].w === 'Really?', 'lineAt: picks the other speaker when they talk there');

  const sp = R.spanFor(words, l, 25);
  check(sp.start >= 5.05 && sp.start <= words[l.i0].s, 'spanFor: starts in the pause before, after Nick\'s word');
  check(sp.end > words[l.i1].e && sp.end <= words[l.i1 + 1].s + 1e-9, 'spanFor: ends in the pause after');
  check(near(sp.start * 25, Math.round(sp.start * 25), 1e-6) && near(sp.end * 25, Math.round(sp.end * 25), 1e-6), 'spanFor: whole frames');
  check(near(sp.speech[0], words[l.i0].s - sp.start, 1e-9), 'spanFor: speech offset is relative to the span start');

  const io = R.spanInOut(words, 5.5, 8.0, 25);
  check(io.spk === '0' && io.idx.length === 8, 'spanInOut: In/Out picks the speaker with most words inside (' + io.idx.length + ')');
  check(near(io.start, 5.48) && near(io.end, 8.0), 'spanInOut: user In/Out kept, frame-snapped outward');
  check(R.overlaps(words, '0', 3.5, 5.5).join() === '1', 'overlaps: someone else talks in the span');
}

// ── the voice reference ──
{
  const long = [].concat(
    say('This is a long clean stretch of me talking all by myself about nothing much at all really.', 0, 0, 0.45),
    say('Mm-hmm.', 9, 1),                       // Nick interrupts at 9 s
    say('And then I kept going for a while longer until the point where it got silly.', 12, 0, 0.45),
    say('Okay.', 30, 1),
    say('This is the line I want to redo.', 32, 0)
  ).sort((a, b) => a.s - b.s);
  const avoid = { start: 31.8, end: 34.5 };
  const ref = R.reference(long, '0', avoid);
  check(ref && ref.end - ref.start >= 6 && ref.end - ref.start <= 14.2, 'reference: 6-14 s long (' + (ref && (ref.end - ref.start).toFixed(1)) + ' s)');
  check(ref && !long.some(w => w.spk === '1' && w.e > ref.start - 0.3 && w.s < ref.end + 0.3), 'reference: nobody else talks in or near it');
  check(ref && ref.end <= avoid.start, 'reference: never the line being replaced');
  check(ref && ref.start >= 9, 'reference: the stretch nearest before the line wins');
  check(ref && /^And then I kept going/.test(ref.text) && /\.$/.test(ref.text), 'reference: its exact transcript, ending on a full stop');
  const solo = say('Just one short sentence here.', 0, 0);
  const r2 = R.reference(solo.concat(say('The line.', 5, 0)), '0', { start: 4.9, end: 6 });
  check(r2 === null, 'reference: none when there is under 3 s of clean speech');
  const unsure = long.map(w => w.s >= 12 && w.s < 20 ? Object.assign({}, w, { unsure: true }) : w);
  const r3 = R.reference(unsure, '0', avoid);
  check(r3 && (r3.end <= 12 || r3.start >= 20), 'reference: skips words with an uncertain speaker');
}

// ── room tone ──
{
  const g = R.quietGaps(words, 7, { want: 1 });
  check(g.length >= 1, 'quietGaps: finds quiet moments');
  check(g.every(x => !words.some(w => w.e > x.start && w.s < x.end)), 'quietGaps: nobody talks in them');
  const all = R.quietGaps(words, 7, { want: 99, avoid: { start: 5, end: 9 } });
  check(all.every(x => x.end <= 5 || x.start >= 9), 'quietGaps: not inside the replaced span');
}

// ── media pieces ──
{
  const vclips = [
    { track: 0, start: 0, end: 10, inPoint: 100, speed: 1, path: 'a.wav', sel: { stream: 0 } },
    { track: 0, start: 10, end: 20, inPoint: 50, speed: 1, path: 'a.wav', sel: { stream: 0, channel: 1 } },
    { track: 1, start: 0, end: 20, inPoint: 0, speed: 1, path: 'b.wav', sel: { stream: 0 } }
  ];
  const p = R.sourcePieces(vclips, 0, 8, 12);
  check(p.length === 2 && near(p[0].srcIn, 108) && near(p[0].dur, 2) && near(p[0].at, 0), 'sourcePieces: first piece maps to media time');
  check(near(p[1].srcIn, 50) && near(p[1].at, 2) && p[1].channel === 1, 'sourcePieces: second piece keeps its channel and offset');
  check(R.covered(p, 4) && !R.covered(p.slice(0, 1), 4), 'covered: tells a hole in the track');
  const fast = R.sourcePieces([{ track: 0, start: 0, end: 10, inPoint: 0, speed: 2, path: 'x' }], 0, 4, 6);
  check(near(fast[0].srcIn, 8), 'sourcePieces: speed-changed clips map at their speed');
}

// ── the picture ──
{
  const cams = { 0: { speakers: [0], wide: false }, 1: { speakers: [1], wide: false }, 2: { speakers: [], wide: true } };
  const clip = (s, e, dis) => ({ start: s, end: e, inPoint: s, path: 'cam.mp4', disabled: !!dis });
  const info = { video: [
    { index: 0, clips: [clip(0, 6), clip(6, 12, true)] },        // AJ's camera, switched away at 6 s
    { index: 1, clips: [clip(0, 6, true), clip(6, 12)] },        // Nick's camera from 6 s
    { index: 2, clips: [] }
  ] };
  const a = R.picture(info, cams, '0', { start: 1, end: 4 });
  check(a.kind === 'speaker' && a.track === 0 && a.whole, 'picture: the speaker is on camera -> lip sync');
  const b = R.picture(info, cams, '0', { start: 7, end: 9 });
  check(b.kind === 'other' && b.track === 1, 'picture: someone else on screen -> nothing to fix');
  info.video[2].clips = [clip(0, 12)];
  check(R.picture(info, cams, '0', { start: 1, end: 4 }).kind === 'wide', 'picture: the wide shot on top -> wide');
  info.video[2].clips = [];
  check(R.picture({ video: [] }, cams, '0', { start: 1, end: 4 }).kind === 'none', 'picture: no video at all');
  const rc = R.reactionCam(info, cams, words, '0', { start: 5.5, end: 6.5 });
  check(rc === null, 'reactionCam: none when no single listener clip covers the span');
  const info2 = { video: [{ index: 0, clips: [clip(0, 20)] }, { index: 1, clips: [clip(0, 20)] }] };
  check(R.reactionCam(info2, cams, words, '0', { start: 5.5, end: 9.5 }) === 1, 'reactionCam: the listener who is quiet then');
  check(R.reactionCam(info, cams, words, '0', { start: 5.2, end: 5.9 }) === 1, 'reactionCam: a disabled multicam piece counts (it gets switched on)');
  check(R.reactionCam(info2, cams, words, '0', { start: 9.5, end: 11 }) === null, 'reactionCam: not someone who talks during the line');
}

// ── takes ──
{
  const t = [{ fits: true, rate: 1, match: 0.95 }, { fits: true, rate: 1.08, match: 0.99 }, { fits: false, rate: 1.15, over: 0.4, match: 0.999 }];
  check(R.bestTake(t) === 1, 'bestTake: the closest voice among takes that fit');
  check(R.fitNote(t[0]) === 'fits' && R.fitNote(t[1]) === 'sped up 8%' && R.fitNote(t[2]) === 'too long by 0.4 s', 'fitNote: wording');
}

// ── what's installed ──
{
  const files = new Set(['C:\\c\\envs\\qwen3-tts\\python.exe', 'C:\\c\\envs\\qwen3-tts\\Lib\\site-packages\\qwen_tts\\__init__.py',
                         'D:\\other\\python.exe', 'D:\\other\\Lib\\site-packages\\qwen_tts\\__init__.py', 'C:\\c\\envs\\xtts\\python.exe']);
  const ex = p => files.has(p);
  check(R.findEngine(R.ENGINES[0], ['C:\\c\\envs\\xtts', 'D:\\other', 'C:\\c\\envs\\qwen3-tts'], ex) === 'C:\\c\\envs\\qwen3-tts\\python.exe', 'findEngine: the env named for the engine first');
  check(R.findEngine(R.ENGINES[0], ['C:\\c\\envs\\xtts', 'D:\\other'], ex) === 'D:\\other\\python.exe', 'findEngine: any env that has the package');
  check(R.findEngine(R.ENGINES[0], ['C:\\c\\envs\\xtts'], ex) === null, 'findEngine: none');
  const ls = new Set(['Y:\\ls\\mc_install.ok', 'Y:\\ls\\env\\python.exe', 'Y:\\ls\\checkpoints\\latentsync_unet.pt', 'Z:\\half\\env\\python.exe']);
  const f = R.findLatentSync(['Z:\\half', 'Y:\\ls'], p => ls.has(p));
  check(f && f.root === 'Y:\\ls', 'findLatentSync: only a finished install counts');
}

// ── loading inside Premiere: a CEP page has BOTH window and Node's module ──
{
  const vm = require('vm'), fs = require('fs');
  const ctx = { window: { document: {} }, module: { exports: {} } };
  ctx.self = ctx.window;
  vm.runInNewContext(fs.readFileSync(require.resolve('../js/retake.js'), 'utf8'), ctx);
  check(ctx.window.RETAKE && typeof ctx.window.RETAKE.sourcePieces === 'function', 'loads as window.RETAKE in a CEP page (window + module both defined)');
}

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
