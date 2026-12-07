// Subtitle readability regression tests: node test/subs.test.js
// Built from a review of the clayface export (real data in
// test/fixtures/clayface) plus small synthetic cases.
'use strict';
const S = require('../js/subs.js'), Q = require('../js/subqa.js'), D = require('../js/detect.js');
const { build } = require('./clayface_regen.js');
let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const W = (text, s, step, spk, extra) => text.split(' ').map((w, i) => Object.assign({ s: s + i * step, e: s + i * step + step * 0.85, w, spk }, extra || {}));

// ── the QA itself must catch what the review found ──
{
  const bad = [
    { start: 10, end: 10.012, text: 'jack: he' },                 // review: #582, 12 ms
    { start: 11, end: 11.024, text: 'aj: like' },                 // review: #41, 24 ms
    { start: 12, end: 12.083, text: 'mark: their' },              // review: #28, 83 ms
    { start: 13, end: 13.3, text: 'aj: Also just like a weird looking guy to be\nmark: Mm-hmm.' },
    { start: 14, end: 15, text: 'nick: Did y\njack: all\'all like this movie?' },
  ];
  const r = Q.check(bad);
  check(r.structuralOk, 'QA: structure of the bad sample is valid (that alone must not mean "pass")');
  check(!r.readabilityOk, 'QA: readability fails for flashes and 170 cps captions');
  check(r.readability.under100ms === 3 && r.readability.oneWordFlash === 3, 'QA: counts the 12/24/83 ms one-word flashes');
  check(r.readability.cpsOverMax >= 1 && r.readability.maxCps > 150, 'QA: flags the 0:01:06 caption (~170 chars/s)');
  check(r.text.suspect >= 1, 'QA: flags the "all\'all" broken join');
  const base = Q.check([{ start: 10, end: 12, text: 'jack: he said so.' }]);
  check(/worse/.test(Q.report(r, base)), 'QA: report marks regressions against a baseline');
}

// ── synthetic: no fragment flashes to satisfy line length ──
{
  // one speaker, one long fast sentence ending in a tiny trailing word right
  // before the next sentence (the old splitter made "he" a 12 ms caption)
  const ws = W('I just think that the villain never really kind of felt like anything at all to me and', 0, 0.22, 'a')
    .concat(W('he', 3.96, 0.012, 'a')).concat(W('was not the boss at all in my opinion honestly.', 4.0, 0.25, 'a'));
  const cues = S.buildCues(ws, { maxChars: 42, maxTotal: 72 });
  check(cues.every(c => c.end - c.start >= 0.5), 'no caption shorter than 0.5 s (got min ' + Math.min(...cues.map(c => c.end - c.start)).toFixed(2) + ' s)');
  check(!cues.some(c => c.parts.length === 1 && c.parts[0].words.length === 1), 'no caption holds a lone fragment word');
  check(cues.every(c => c.parts.every(p => p.lines.length <= 2 && p.lines.every(l => l.length <= 42))), 'two lines of <= 42 characters');
  check(cues.every(c => c.parts.reduce((n, p) => n + p.lines.join(' ').length, 0) <= 72), 'no caption over 72 characters');
  check(cues.reduce((n, c) => n + c.parts.reduce((m, p) => m + p.words.length, 0), 0) === ws.length, 'every word kept');
}
// ── simultaneous speech shares a caption, one coloured line per speaker ──
{
  const ws = W('Also just like a weird looking guy', 66.4, 0.25, 'aj').concat(W('Mm-hmm.', 66.6, 0.3, 'mark')).sort((a, b) => a.s - b.s);
  const cues = S.buildCues(ws, { maxChars: 42, maxTotal: 72 });
  const both = cues.find(c => c.speakers.length === 2);
  check(!!both, 'overlapping "Mm-hmm." shares the caption with the speaker');
  check(both && both.lineSpeakers.join() === 'aj,mark', 'each line keeps its speaker (for colours)');
  check(both && both.end - both.start >= 0.8, 'and stays up long enough to read');
  const ytt = D.toYTT(cues.map(c => ({ start: c.start, end: c.end, lines: S.cueLines(c, 'none') })), { aj: '#FFFFFF', mark: '#FFE066' });
  check(Q.checkYTT(ytt, cues, { aj: '#FFFFFF', mark: '#FFE066' }).ok, 'YTT draws two lines with the right colours');
}
// ── words: pieces never split across speakers; capitals per speaker; fillers out ──
{
  const quiet = new Float32Array(400).fill(-70), loudA = new Float32Array(400).fill(-70), loudB = new Float32Array(400).fill(-70);
  for (let h = 0; h < 160; h++) loudA[h] = -20;                    // nick talks 0-4 s
  for (let h = 160; h < 400; h++) loudB[h] = -20;                  // jack talks 4-10 s
  for (let h = 0; h < 400; h++) { if (loudA[h] < -60) loudA[h] = -48; if (loudB[h] < -60) loudB[h] = -48; }  // bleed floor
  const per = {
    nick: [{ s: 0.5, e: 0.7, w: 'Did', sp: true }, { s: 0.7, e: 0.8, w: 'y', sp: true }, { s: 0.8, e: 1.0, w: "'all", sp: false },
           { s: 1.0, e: 1.2, w: 'like', sp: true }, { s: 1.2, e: 1.5, w: 'it?', sp: true }],
    jack: [{ s: 4.2, e: 4.4, w: 'You', sp: true }, { s: 4.4, e: 4.6, w: 'could', sp: true }, { s: 4.6, e: 4.8, w: 'Have', sp: true },
           { s: 4.8, e: 5.0, w: 'done', sp: true }, { s: 5.0, e: 5.3, w: 'anything.', sp: true },
           { s: 6.0, e: 9.6, w: 'was', sp: true }],                   // one word over 3.6 s of nothing
  };
  // jack's "was" sits where jack's mic is quiet
  for (let h = 236; h < 400; h++) loudB[h] = -48;
  const r = S.prepareWords(per, { nick: loudA, jack: loudB }, 0.025);
  const t = r.words.map(w => w.spk + ':' + w.w).join(' ');
  check(/nick:y'all/.test(t), '"y" + "\'all" joined on nick\'s mic: ' + t);
  check(/jack:have/.test(t), '"Have" mid-sentence lowercased (capitals follow the speaker\'s own sentences)');
  check(!/was/.test(t) && r.dropped.some(d => d.w === 'was' && /held/.test(d.why)), 'a word held 3.6 s over a quiet mic is removed and reported');
}

// ── the real show: clayface ──
{
  const { prep, cues } = build();
  const r = Q.check(cues);
  const base = Q.check(Q.parseSRT(require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'clayface', 'clayface_v1.srt'), 'utf8')));
  check(r.structuralOk, 'clayface: structure passes (2 lines, 42/line, 72 total, no overlaps)');
  check(r.readability.under400ms === 0 && r.readability.under100ms === 0, 'clayface: no caption under 400 ms (was ' + base.readability.under400ms + ')');
  check(r.readability.oneWordFlash <= 25, 'clayface: one-word flashes ' + r.readability.oneWordFlash + ' (was ' + base.readability.oneWordFlash + ')');
  check(r.readability.cpsOverMax < base.readability.cpsOverMax / 2, 'clayface: fixable >25 chars/s ' + r.readability.cpsOverMax + ' (was ' + base.readability.cpsOverMax + ')');
  check(r.readability.maxCps < base.readability.maxCps, 'clayface: fastest caption ' + r.readability.maxCps + ' chars/s (was ' + base.readability.maxCps + ')');
  check(r.speakers.multiSpeakerCues >= 300, 'clayface: simultaneous speech kept together in ' + r.speakers.multiSpeakerCues + ' captions');
  check(r.words >= base.words, 'clayface: no words lost (' + r.words + ' vs ' + base.words + '); ' + prep.dropped.length + ' removals listed with reasons');
  const all = cues.map(c => c.text).join('\n');
  check(/Did y'all like this movie\?/.test(all), 'clayface: "Did y\'all like this movie?" intact');
  check(!/all'all|\w,-hmm|(^|\s)-hmm/m.test(all), 'clayface: no "all\'all", "like,-hmm" or orphan "-hmm"');
  check(!/could Have done/.test(all), 'clayface: no "could Have done" capitals');
  check(/Was it Gotham\?/.test(all), 'clayface: "Was it Gotham?" (was "It Gotham?")');
  check(!/I-part|like%/.test(all), 'clayface: Whisper fillers "I-part" (9 s) and "like%" (22 s) gone');
  const flagged = cues.filter(c => c.flags.length).length;
  check(flagged > 0 && cues.some(c => c.flags.indexOf('speaker?') >= 0), 'clayface: uncertain speakers flagged for review (' + flagged + ' captions flagged)');
}

// ── export: every ticked format in one go, same name side by side ──
{
  const ids = f => S.exportFormats(f).map(x => x.id).join(',');
  check(ids({ 'cp-fmt-srt': true, 'cp-fmt-ytt': true, 'cp-fmt-smi': false }) === 'srt,ytt', 'export: SRT + YTT ticked -> both formats');
  check(ids({ 'cp-fmt-srt': false, 'cp-fmt-ytt': true }) === 'ytt', 'export: one format ticked -> just that one');
  check(ids({ 'cp-fmt-smi': true, 'cp-fmt-ytt': true, 'cp-fmt-srt': true }) === 'srt,ytt,smi', 'export: all three, in a fixed order');
  check(ids({}) === 'srt' && ids(null) === 'srt' && ids({ 'cp-fmt-srt': false }) === 'srt', 'export: nothing ticked falls back to SRT');

  const both = S.exportFormats({ 'cp-fmt-srt': true, 'cp-fmt-ytt': true });
  const names = S.exportFiles('Episode 12', null, both).map(x => x.name);
  check(names.join('|') === 'Episode 12.srt|Episode 12.ytt', 'export: both files share the base name (.srt and .ytt)');
  check(S.exportFiles('Ep', 'a/b: c?', both).map(x => x.name).join('|') === 'Ep - a_b_ c_.srt|Ep - a_b_ c_.ytt', 'export: per-speaker files keep a safe name in every format');

  // the same cues really render in both formats
  const cues = S.buildCues(W('hello there this is a test', 1, 0.3, 'a'), { maxChars: 32, lines: 2, maxTotal: 64, maxDur: 4, cpsTarget: 17, cpsMax: 25, minDur: 0.8, minGap: 0.08 })
    .map(c => Object.assign(c, { text: S.cueText(c, 'none', {}, null), lines: S.cueLines(c, 'none', {}) }));
  const render = { srt: () => D.toSRT(cues), ytt: () => D.toYTT(cues, { a: '#FFD54F' }) };
  const bodies = S.exportFiles('x', null, both).map(x => render[x.id]());
  check(cues.length > 0 && Q.parseSRT(bodies[0]).length === cues.length, 'export: the SRT of a two-format export parses back to every cue');
  check(Q.checkYTT(bodies[1], cues, { a: '#FFD54F' }).ok, 'export: the YTT of the same export passes the YouTube render check');

  // settings saved with the old single-format list
  const mig = f => { S.migrateExportFields(f); return JSON.stringify(f); };
  check(mig({ 'cp-export': 'ytt', 'cp-qa': true }) === JSON.stringify({ 'cp-qa': true, 'cp-fmt-srt': false, 'cp-fmt-ytt': true, 'cp-fmt-smi': false }), 'export: old "ytt" setting -> only YTT ticked');
  check(mig({ 'cp-export': 'srt' }) === JSON.stringify({ 'cp-fmt-srt': true, 'cp-fmt-ytt': false, 'cp-fmt-smi': false }), 'export: old "srt" setting -> only SRT ticked');
  check(mig({ 'cp-export': 'bogus' }) === JSON.stringify({ 'cp-fmt-srt': true, 'cp-fmt-ytt': false, 'cp-fmt-smi': false }), 'export: unknown old setting -> SRT');
  check(mig({ 'cp-export': 'srt', 'cp-fmt-ytt': true }) === JSON.stringify({ 'cp-fmt-ytt': true }), 'export: ticks already saved win over the old setting');
  check(mig({ 'cp-upper': true }) === JSON.stringify({ 'cp-upper': true }), 'export: settings without the old key are untouched');
}

console.log(failed ? '\n' + failed + ' failed' : '\nall passed');
process.exit(failed ? 1 : 0);
