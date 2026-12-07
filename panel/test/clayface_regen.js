// Rebuild clayface's subtitles from the real per-mic transcripts and print
// the QA report against the old export (test/fixtures/clayface/clayface_v1.srt).
//   node test/clayface_regen.js [outDir]   (outDir: also write SRT / YTT / QA files)
'use strict';
const fs = require('fs'), path = require('path');
const SUBS = require('../js/subs.js'), Q = require('../js/subqa.js'), D = require('../js/detect.js');
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'clayface', 'clayface.json'), 'utf8'));
const OPTS = { maxChars: 42, lines: 2, minDur: 0.8, cpsTarget: 17, cpsMax: 25, maxDur: 6, minGap: 2 / fx.fps };

function build() {
  const prep = SUBS.prepareWords(fx.words, fx.env, fx.hop, { bleedDb: 18 });
  const cues = SUBS.buildCues(prep.words, OPTS);
  cues.forEach(c => { c.text = SUBS.cueText(c, 'names', fx.names); c.lines = SUBS.cueLines(c, 'names', fx.names); });
  return { prep, cues };
}
const fmt = t => { const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, x = (t % 60).toFixed(2); return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + x.padStart(5, '0'); };
module.exports = { build, fx, OPTS };

if (require.main === module) {
  const t0 = Date.now();
  const { prep, cues } = build();
  const base = Q.check(Q.parseSRT(fs.readFileSync(path.join(__dirname, 'fixtures', 'clayface', 'clayface_v1.srt'), 'utf8')));
  const now = Q.check(cues);
  console.log('built in ' + (Date.now() - t0) + ' ms; dropped ' + prep.dropped.length + ' unsupported words, fixed ' + prep.fixed.length);
  const rep = Q.report(now, base, 'clayface (rebuilt)');
  process.stdout.write(rep);
  const out = process.argv[2];
  if (out) {
    const names = fx.names, pal = ['#FFFFFF', '#FFE066', '#7FDBFF', '#9BE58A', '#FF9F80'];
    const colors = {}; Object.keys(names).forEach((k, i) => { colors[k] = pal[i % pal.length]; });
    fs.writeFileSync(path.join(out, 'clayface v2.srt'), D.toSRT(cues.map(c => ({ start: c.start, end: c.end, text: c.text }))));
    const ycues = cues.map(c => ({ start: c.start, end: c.end, lines: SUBS.cueLines(c, 'none', names), speakers: c.speakers }));
    const ytt = D.toYTT(ycues, colors);
    fs.writeFileSync(path.join(out, 'clayface v2.ytt'), ytt);
    const yq = Q.checkYTT(ytt, cues, colors);
    // the other tool's coloured YTT, for comparison
    let ext = null;
    const extPath = path.join(out, 'Clayface_COLORED.ytt');
    if (fs.existsSync(extPath)) {
      const y = fs.readFileSync(extPath, 'utf8');
      ext = Q.check((y.match(/<p [^>]*>[\s\S]*?<\/p>/g) || []).map(p => {
        const t = +(/ t="(\d+)"/.exec(p) || [0, 0])[1] / 1000, d = +(/ d="(\d+)"/.exec(p) || [0, 0])[1] / 1000;
        return { start: t, end: t + d, text: p.replace(/^<p [^>]*>|<\/p>$/g, '').replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').trim() };
      }));
    }
    const legend = 'Colours: ' + Object.keys(names).map(k => names[k] + ' ' + colors[k]).join(', ');
    let txt = 'clayface subtitles, rebuilt by MultiCut from the five mic transcripts (no re-transcription).\n' + legend + '\n\n' +
      Q.report(now, base, 'clayface v2 vs clayface.srt (old MultiCut export)');
    if (ext) txt += '\n' + Q.report(now, ext, 'clayface v2 vs Clayface_COLORED.ytt (the other tool)');
    txt += '\nYOUTUBE (.ytt) RENDER CHECK: ' + (yq.ok ? 'PASS (one <p> per caption, at most 2 lines, each line in its speaker\'s colour, no run-together spans)' : 'FAIL') + (yq.problems.length ? '\n  ' + yq.problems.slice(0, 20).join('\n  ') : '') +
      '\n\nWORDS REMOVED (' + prep.dropped.length + '; not supported by the audio, or only another mic\'s faint copy):\n' + prep.dropped.map(d => '  ' + fmt(d.s) + '  ' + names[d.spk] + ': "' + d.w + '"  -- ' + d.why).join('\n') +
      '\n\nTEXT CORRECTIONS (' + prep.fixed.length + '):\n' + (prep.fixed.map(f => '  ' + fmt(f.s) + '  "' + f.from + '" -> "' + f.to + '"').join('\n') || '  none') +
      '\n\nFLAGGED FOR REVIEW (speaker? = the audio couldn\'t tell who said it; too-short / fast-* = no room to make it readable; late = shown more than 1 s after the words):\n' +
      cues.map((c, i) => c.flags.length ? '  #' + (i + 1) + ' ' + fmt(c.start) + ' [' + c.flags.join(', ') + '] ' + JSON.stringify(c.text) : null).filter(Boolean).join('\n') + '\n';
    fs.writeFileSync(path.join(out, 'clayface v2 QA.txt'), txt);
    console.log('wrote clayface v2.srt / .ytt / QA.txt to ' + out);
  }
}
