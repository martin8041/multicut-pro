// node test/detect.test.js
const assert = require('assert');
const D = require('../js/detect.js');

const HOP = 0.025;
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= (tol || 1e-6), (msg || '') + ` expected ${b}, got ${a}`);

// Envelope builder: list of [seconds, dB] pieces
function env(pieces) {
  const out = [];
  for (const [sec, db] of pieces) for (let i = 0; i < Math.round(sec / HOP); i++) out.push(db);
  return Float32Array.from(out);
}

test('mergeRegions merges overlap and adjacency', () => {
  const r = D.mergeRegions([{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 1.5, end: 3 }, { start: 3, end: 4 }]);
  assert.deepStrictEqual(r, [{ start: 1, end: 4 }, { start: 5, end: 6 }]);
});

test('keepFromRemove complements', () => {
  const k = D.keepFromRemove([{ start: 2, end: 3 }, { start: 5, end: 10 }], 10);
  assert.deepStrictEqual(k, [{ start: 0, end: 2 }, { start: 3, end: 5 }]);
});

test('makeRemap maps and detects removed', () => {
  const m = D.makeRemap([{ start: 2, end: 3 }, { start: 5, end: 6 }]);
  near(m.map(1), 1); assert.strictEqual(m.map(2.5), null);
  near(m.map(4), 3); near(m.map(7), 5); near(m.totalRemoved, 2);
  near(m.mapClamp(2.5), 2);
});

test('findSilence finds padded region and ignores short gaps', () => {
  const e = env([[2, -20], [1.0, -60], [2, -20], [0.2, -60], [2, -20]]);
  const r = D.findSilence(e, HOP, { threshold: -40, minSilence: 0.5, padBefore: 0.1, padAfter: 0.15 });
  assert.strictEqual(r.length, 1);
  near(r[0].start, 2.15, 1e-6); near(r[0].end, 2.9, 1e-6);
});

test('findSilence: leading/trailing silence cut without padding', () => {
  const e = env([[1, -70], [2, -20], [1, -70]]);
  const r = D.findSilence(e, HOP, { threshold: -40, minSilence: 0.5 });
  assert.strictEqual(r.length, 2);
  near(r[0].start, 0); near(r[1].end, 4, 1e-6);
});

test('findSilence minKeep removes short blips between silences', () => {
  const e = env([[2, -20], [1, -60], [0.1, -20], [1, -60], [2, -20]]);
  const a = D.findSilence(e, HOP, { threshold: -40, minSilence: 0.5, padBefore: 0, padAfter: 0 });
  const b = D.findSilence(e, HOP, { threshold: -40, minSilence: 0.5, padBefore: 0, padAfter: 0, minKeep: 0.3 });
  assert.strictEqual(a.length, 2); assert.strictEqual(b.length, 1);
  near(b[0].end - b[0].start, 2.1, 1e-6);
});

test('autoThreshold sits between floor and speech', () => {
  const e = env([[10, -65], [10, -18]]);
  const t = D.autoThreshold(e);
  assert.ok(t > -65 && t < -18, 'got ' + t);
});

test('speaker segments: two speakers alternate with bleed', () => {
  // mic A talks 0-5s, B talks 5-10s, A again 10-15s; bleed at -45
  const A = env([[5, -20], [5, -45], [5, -20]]);
  const B = env([[5, -45], [5, -20], [5, -45]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, react: 0.3, minShot: 1, lead: 0 });
  assert.deepStrictEqual(segs.map(s => s.cam), [0, 1, 0]);
  near(segs[1].start, 5, 0.05); near(segs[2].start, 10, 0.05);
  near(segs[0].start, 0); near(segs[2].end, 15, 1e-6);
});

test('speaker segments: bleed louder than threshold still loses', () => {
  const A = env([[5, -15], [5, -32]]);
  const B = env([[5, -34], [5, -16]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, react: 0.3, minShot: 1, margin: 3, lead: 0 });
  assert.deepStrictEqual(segs.map(s => s.cam), [0, 1]);
});

test('speaker segments: short interjection absorbed by minShot', () => {
  const A = env([[5, -20], [0.4, -50], [5, -20]]);
  const B = env([[5, -50], [0.4, -20], [5, -50]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, react: 0.2, minShot: 2, lead: 0 });
  assert.deepStrictEqual(segs.map(s => s.cam), [0]);
});

test('speaker segments: crosstalk goes wide', () => {
  const A = env([[4, -20], [3, -20], [4, -50]]);
  const B = env([[4, -50], [3, -21], [4, -20]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, react: 0.3, minShot: 1, wideCam: 2, crosstalk: 1, lead: 0 });
  assert.deepStrictEqual(segs.map(s => s.cam), [0, 2, 1]);
});

test('speaker segments: long shot gets wide cut-in', () => {
  const A = env([[60, -20]]);
  const B = env([[60, -60]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, minShot: 1, wideCam: 2, maxShot: 25, wideLen: 3 });
  assert.ok(segs.some(s => s.cam === 2), 'expected a wide cut-in');
  for (const s of segs) if (s.cam === 0) assert.ok(s.end - s.start <= 25 + 1e-6);
});

test('speaker segments: rotates cameras for same speaker', () => {
  const A = env([[4, -20], [4, -50], [4, -20]]);
  const B = env([[4, -50], [4, -20], [4, -50]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0, 3], b: [1] }, HOP,
    { threshold: -40, react: 0.3, minShot: 1, lead: 0 });
  assert.deepStrictEqual(segs.map(s => s.cam), [0, 1, 3]);
});

test('zoomRangesPerShot alternates and resets per camera', () => {
  const pieces = D.piecesForZoom(
    [{ start: 0, end: 3 }, { start: 4, end: 7 }, { start: 8, end: 12 }],
    [{ start: 0, end: 7.5, cam: 0 }, { start: 7.5, end: 12, cam: 1 }]);
  const z = D.zoomRangesPerShot(pieces, { scale: 120 });
  assert.deepStrictEqual(z.map(r => r.start), [4]);
});

test('fillerRegions finds um/uh', () => {
  const words = [{ s: 0, e: 0.4, w: 'So' }, { s: 0.5, e: 0.8, w: 'um,' }, { s: 0.9, e: 1.2, w: 'yeah' }, { s: 1.3, e: 1.5, w: 'Uh' }];
  const r = D.fillerRegions(words, null, 0.02);
  assert.strictEqual(r.length, 2);
  near(r[0].start, 0.48); near(r[0].end, 0.82);
});

test('captions: split, remap, SRT', () => {
  const words = [];
  for (let i = 0; i < 20; i++) words.push({ s: i * 0.5, e: i * 0.5 + 0.4, w: 'word' + i + (i === 7 ? '.' : '') });
  const remap = D.makeRemap([{ start: 1, end: 2 }]);
  const w2 = D.remapWords(words, remap);
  assert.strictEqual(w2.length, 18);
  const cues = D.buildCaptions(w2, { maxChars: 20 });
  assert.ok(cues.length > 3);
  for (const c of cues) assert.ok(c.text.length <= 20, c.text);
  const srt = D.toSRT(cues);
  assert.ok(/^1\n00:00:00,000 --> /.test(srt));
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

test('enforceMinShotAfterCuts absorbs shots shortened by silence removal', () => {
  const segs = [{ start: 0, end: 10, cam: 0 }, { start: 10, end: 13, cam: 1 }, { start: 13, end: 30, cam: 0 }];
  const out = D.enforceMinShotAfterCuts(segs, [{ start: 10.5, end: 12.8 }], 2);
  assert.deepStrictEqual(out.map(s => s.cam), [0]);
  const keep = D.enforceMinShotAfterCuts(segs, [], 2);
  assert.deepStrictEqual(keep.map(s => s.cam), [0, 1, 0]);
});
console.log(`${passed} passed after min-shot test`);

test('force cut without wide: long shot gets weighted cutaway to another camera', () => {
  const A = env([[60, -20]]), B = env([[60, -60]]);
  const segs = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, minShot: 1, maxShot: 20, wideLen: 3, camWeights: { 0: 50, 1: 50 } });
  assert.ok(segs.some(s => s.cam === 1), 'expected cutaway to cam 1');
  for (const s of segs) if (s.cam === 0) assert.ok(s.end - s.start <= 20 + 1e-6, 'shot ' + (s.end - s.start));
  const none = D.findSpeakerSegments({ a: A, b: B }, { a: [0], b: [1] }, HOP,
    { threshold: -40, minShot: 1, maxShot: 20, camWeights: { 0: 50, 1: 0 } });
  assert.deepStrictEqual(none.map(s => s.cam), [0], 'weight 0 = never cut away to it');
});

test('smoothing bridges short dips', () => {
  const A = env([[3, -20], [0.3, -60], [3, -20]]);
  const s = D.smoothEnv(A, Math.round(1.5 / HOP));
  const mid = Math.round(3.15 / HOP);
  assert.ok(s[mid] > -35, 'smoothed dip should stay loud, got ' + s[mid]);
});
console.log(`${passed} passed total`);

test('forceCutaways works on the edited timeline (cutaway not lost in silence)', () => {
  // one 60 s shot; silences every 10 s of 2 s each -> 50 s kept
  const remove = []; for (let t = 8; t < 60; t += 10) remove.push({ start: t, end: t + 2 });
  const segs = D.forceCutaways([{ start: 0, end: 60, cam: 0 }], remove, { maxShot: 20, len: 3, cams: [0, 1, 2], camWeights: { 0: 50, 1: 50, 2: 50 } });
  const rm = D.makeRemap(remove);
  const cut = segs.filter(s => s.cam !== 0);
  assert.ok(cut.length >= 1, 'expected cutaways');
  for (const s of segs) {
    const kept = rm.mapClamp(s.end) - rm.mapClamp(s.start);
    if (s.cam === 0) assert.ok(kept <= 20 + 1e-6, 'main shot kept ' + kept);
    else assert.ok(kept > 2.5, 'cutaway survived the cuts: kept ' + kept);
  }
});
console.log(`${passed} passed total`);

// Build words from a sentence with optional "|" marking a 0.4 s pause
function W(text) {
  const out = []; let t = 0;
  for (const tokn of text.split(' ')) {
    if (tokn === '|') { t += 0.4; continue; }
    out.push({ s: t, e: t + 0.25, w: tokn }); t += 0.3;
  }
  return out;
}
const kinds = (text, o) => D.findFillers(W(text), o).filter(c => c.on).map(c => c.text);

test('fillers: "you know" as filler vs real question', () => {
  assert.deepStrictEqual(kinds('It was crazy, you know, and then we left.'), ['you know,']);
  assert.deepStrictEqual(kinds('It was so crazy you know?'), ['you know?']);
  assert.deepStrictEqual(kinds('Do you know what time it is?'), []);
  assert.deepStrictEqual(kinds('I think you know him pretty well.'), []);
  assert.deepStrictEqual(kinds('If you know how to cook, great.'), []);
  assert.deepStrictEqual(kinds('You know, I never liked it.'), ['You know,']);
  assert.deepStrictEqual(kinds('You know what? Forget it.'), []);
});

test('fillers: "I mean", um/uh, stutters, repeats', () => {
  assert.deepStrictEqual(kinds('I mean, it was fine.'), ['I mean,']);
  assert.deepStrictEqual(kinds("That's what I mean though."), []);
  assert.deepStrictEqual(kinds('I mean it seriously.'), []);
  assert.deepStrictEqual(kinds('So um we went there uh yesterday.'), ['um', 'uh']);
  assert.deepStrictEqual(kinds('I- I went to the the store.'), ['I-', 'the']);
  assert.deepStrictEqual(kinds('It was very very good.'), []);
});

test('fillers: "like" only when set off, and only if enabled', () => {
  assert.deepStrictEqual(kinds('And then, like, he left.'), []);
  assert.deepStrictEqual(kinds('And then, like, he left.', { like: true }), ['like,']);
  assert.deepStrictEqual(kinds('I like pizza a lot.', { like: true }), []);
  assert.deepStrictEqual(kinds('It looks like rain.', { like: true }), []);
});

test('fillers: closeGap removes the pause after the filler, context is filled', () => {
  const words = W('It was crazy, you know, | and then we left.');
  const c = D.findFillers(words).find(x => x.on);
  const andStart = words.find(w => w.w === 'and').s;
  assert.ok(Math.abs(c.end - (andStart - 0.06)) < 1e-6, 'end ' + c.end);
  assert.strictEqual(c.context.pre, 'It was crazy,');
  assert.ok(c.context.post.startsWith('and then'));
});
console.log(`${passed} passed total`);

test('fillers: "next thing you know" idiom kept', () => {
  assert.deepStrictEqual(kinds('And next thing you know, I am in the movie.'), []);
});
console.log(`${passed} passed total`);

test('curse words: filler-only mode keeps meaning-carrying uses', () => {
  const f = { curse: 'filler', youKnow: false, iMean: false, repeats: false };
  assert.deepStrictEqual(kinds('That was fucking crazy.', f), ['fucking']);
  assert.deepStrictEqual(kinds('Fuck, that is wild.', f), ['Fuck,']);
  assert.deepStrictEqual(kinds('We left. Oh shit. The car was gone.', f), ['Oh shit.']);
  assert.deepStrictEqual(kinds("I don't give a fuck about it.", f), []);
  assert.deepStrictEqual(kinds('He fucked it up again.', f), []);
  assert.deepStrictEqual(kinds('Jesus was a carpenter.', f), []);
  assert.deepStrictEqual(kinds('It was so f***ing good.', f), ['f***ing']);
});

test('curse words: all mode cuts everything, risky ones stay uncertain', () => {
  const c = D.findFillers(W("I don't give a fuck about that fucking car."), { curse: 'all', youKnow: false, iMean: false, repeats: false });
  assert.deepStrictEqual(c.filter(x => x.on).map(x => x.text), ['fuck', 'fucking']);
  assert.ok(c.find(x => x.text === 'fuck').conf < 0.6, 'risky one should be flagged for review');
});
console.log(`${passed} passed total`);
