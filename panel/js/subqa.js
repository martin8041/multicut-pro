// MultiCut Pro -- subtitle quality report.
// Structural validity (would a player accept it) is reported separately from
// readability (would a viewer manage to read it), and a run can be compared
// against a baseline (e.g. the previous export) so regressions show up as
// regressions, not just as totals.
(function (root, factory) {
  // Prefer the window global: CEP with Node enabled also defines `module`.
  if (typeof window !== 'undefined' && window.document) window.MCSubQA = factory();
  else module.exports = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEF = { maxLines: 2, maxChars: 42, maxTotal: 72, minDur: 0.8, flashDur: 0.4, cpsTarget: 20, cpsMax: 25, minGap: 0.08 };
  const strip = t => String(t).replace(/<[^>]+>/g, '');
  const LABEL = /^([A-Za-z][\w .'-]{0,20}):\s/;
  const spoken = line => strip(line).replace(LABEL, '').replace(/^-\s*/, '');

  function parseTime(s) {
    const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / Math.pow(10, m[4].length) : NaN;
  }
  // SRT text -> [{ start, end, text, speakers }]
  function parseSRT(srt) {
    return String(srt).replace(/\r/g, '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean).map(b => {
      const lines = b.split('\n'), ti = lines.findIndex(l => /-->/.test(l));
      if (ti < 0) return null;
      const [a, z] = lines[ti].split('-->');
      const text = lines.slice(ti + 1).join('\n');
      const speakers = text.split('\n').map(l => (LABEL.exec(strip(l)) || [])[1]).filter(Boolean);
      return { start: parseTime(a), end: parseTime(z), text, speakers };
    }).filter(Boolean);
  }

  // Text patterns that usually mean a transcription or joining error
  const SUSPECT = [
    [/\b\w+'\w+'\w+/, 'broken word join (two apostrophes)'],
    [/(^|\s)-(hmm|huh|uh)\b/i, 'orphaned piece of a word ("-hmm")'],
    [/\w,-\w/, 'missing space before a word piece'],
    [/(^|\s)[%&]|\w%[^\w\s]|\w%$/, 'stray symbol'],
    [/\b(\w+) \1\b/i, 'repeated word'],
    [/\b[a-z]+ [A-Z][a-z]+ [a-z]+\b/, 'capital letter mid-sentence'],
    [/\b(y|th|w)$/m, 'word cut off at line end'],
  ];
  const NAMES_OK = /\b(I|I'm|I'd|I'll|I've|Gotham|Batman|Clayface|Matt|Sal|Hagen|DC|DCU|Nick|James|Mark|Jack|AJ)\b/;

  // cues: [{ start, end, text, speakers?, flags? }]
  function check(cues, opts) {
    const o = Object.assign({}, DEF, opts || {});
    const r = {
      cues: cues.length, words: 0,
      structural: { order: 0, overlaps: 0, tooManyLines: 0, lineTooLong: 0, totalTooLong: 0, empty: 0, nonPositive: 0 },
      readability: { under100ms: 0, under400ms: 0, underMin: 0, oneWordFlash: 0, cpsOverTarget: 0, cpsOverMax: 0, cpsOverMaxSpeech: 0, maxCps: 0, danglingBreak: 0, tightGap: 0 },
      speakers: { multiSpeakerCues: 0, uncertain: 0, serializedOverlap: 0 },
      text: { suspect: 0, longSingleWord: 0 },
      examples: {}
    };
    const ex = (k, c, i, extra) => { (r.examples[k] = r.examples[k] || []).length < 6 && r.examples[k].push('#' + (i + 1) + ' ' + fmt(c.start) + ' (' + Math.round((c.end - c.start) * 1000) + ' ms) ' + JSON.stringify(strip(c.text)) + (extra ? ' ' + extra : '')); };
    cues.forEach((c, i) => {
      const d = c.end - c.start, lines = String(c.text).split('\n'), plain = lines.map(spoken), chars = plain.join(' ').length;
      const nWords = plain.join(' ').split(/\s+/).filter(Boolean).length;
      r.words += nWords;
      if (!(d > 0)) { r.structural.nonPositive++; ex('nonPositive', c, i); }
      if (!chars) r.structural.empty++;
      if (i && c.start < cues[i - 1].start) r.structural.order++;
      if (i && c.start < cues[i - 1].end - 1e-3) { r.structural.overlaps++; ex('overlaps', c, i); }
      if (i && c.start - cues[i - 1].end < o.minGap - 1e-3 && c.start >= cues[i - 1].end - 1e-3) r.readability.tightGap++;
      if (lines.length > o.maxLines) { r.structural.tooManyLines++; ex('tooManyLines', c, i); }
      if (plain.some(l => l.length > o.maxChars)) { r.structural.lineTooLong++; ex('lineTooLong', c, i); }
      if (chars > o.maxTotal) r.structural.totalTooLong++;
      if (d < 0.1) { r.readability.under100ms++; ex('under100ms', c, i); }
      if (d < o.flashDur) r.readability.under400ms++;
      if (d < o.minDur) r.readability.underMin++;
      if (nWords === 1 && d < 0.7) { r.readability.oneWordFlash++; ex('oneWordFlash', c, i); }
      const cps = d > 0 ? chars / d : Infinity;
      r.readability.maxCps = Math.max(r.readability.maxCps, Math.round(cps));
      if (cps > o.cpsTarget) r.readability.cpsOverTarget++;
      if (cps > o.cpsMax) {
        // inherited: the words themselves were spoken this fast with no room around them
        if ((c.speechCps != null && c.speechCps > o.cpsMax) || (c.flags || []).some(f => f === 'fast-speech' || f === 'fast-crosstalk')) r.readability.cpsOverMaxSpeech++;
        else { r.readability.cpsOverMax++; ex('cpsOverMax', c, i, Math.round(cps) + ' cps'); }
      }
      if (lines.length > 1 && /\b(a|an|the|to|of|and|or|but|in|on|at|with|for|my|your|his|her|their|our|I)$/i.test(plain[0]) && !/^-|:/.test(lines[1])) { r.readability.danglingBreak++; ex('danglingBreak', c, i); }
      const spk = c.speakers && c.speakers.length ? new Set(c.speakers).size : 1;
      if (spk > 1) r.speakers.multiSpeakerCues++;
      const fl = c.flags || [];
      if (fl.indexOf('speaker?') >= 0) { r.speakers.uncertain++; ex('uncertainSpeaker', c, i); }
      if (fl.indexOf('overlap-serialized') >= 0) r.speakers.serializedOverlap++;
      if (nWords === 1 && d > 3) { r.text.longSingleWord++; ex('longSingleWord', c, i); }
      // per line: two speakers' lines are separate sentences
      let bad = null;
      for (const t of plain) {
        for (const [re, why] of SUSPECT) {
          if (re.test(t) && !(why === 'capital letter mid-sentence' && NAMES_OK.test(t.match(re)[0]))) { bad = why; break; }
        }
        if (bad) break;
      }
      if (bad) { r.text.suspect++; ex('suspectText', c, i, '(' + bad + ')'); }
    });
    r.structuralOk = Object.values(r.structural).every(v => v === 0);
    r.readabilityOk = r.readability.under100ms === 0 && r.readability.cpsOverMax === 0 && r.readability.oneWordFlash === 0;
    return r;
  }

  function fmt(t) { const m = Math.floor(t / 60), s = t - m * 60; return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2); }

  // Human-readable report; baseline = another check() result to diff against
  function report(r, baseline, title) {
    const L = [];
    const row = (k, v, b, worseIsUp) => {
      let d = '';
      if (b != null && b !== v) d = '  (' + (v > b ? '+' : '') + (v - b) + (((v > b) === worseIsUp) ? ', worse' : ', better') + ')';
      L.push('  ' + k.padEnd(34) + String(v).padStart(6) + (b != null ? '   was ' + String(b).padStart(5) : '') + d);
    };
    L.push((title || 'Subtitle QA') + ': ' + r.cues + ' captions, ' + r.words + ' words' + (baseline ? '   (baseline: ' + baseline.cues + ' captions, ' + baseline.words + ' words)' : ''));
    L.push('');
    L.push('STRUCTURE (would a player accept it): ' + (r.structuralOk ? 'PASS' : 'FAIL'));
    Object.keys(r.structural).forEach(k => row(k, r.structural[k], baseline && baseline.structural[k], true));
    L.push('');
    L.push('READABILITY (can a viewer read it): ' + (r.readabilityOk ? 'PASS' : 'NEEDS WORK'));
    const R = r.readability, B = baseline && baseline.readability;
    row('captions under 100 ms', R.under100ms, B && B.under100ms, true);
    row('captions under 400 ms', R.under400ms, B && B.under400ms, true);
    row('captions under minimum (0.8 s)', R.underMin, B && B.underMin, true);
    row('one-word flashes (< 0.7 s)', R.oneWordFlash, B && B.oneWordFlash, true);
    row('over 20 chars/s (target)', R.cpsOverTarget, B && B.cpsOverTarget, true);
    row('over 25 chars/s, room was there', R.cpsOverMax, B && B.cpsOverMax, true);
    row('over 25 chars/s, no room (fast/crosstalk)', R.cpsOverMaxSpeech, B && B.cpsOverMaxSpeech, true);
    row('fastest caption (chars/s)', R.maxCps, B && B.maxCps, true);
    row('line 1 ends on a/the/to...', R.danglingBreak, B && B.danglingBreak, true);
    L.push('');
    L.push('SPEAKERS');
    row('captions with 2 speakers', r.speakers.multiSpeakerCues, baseline && baseline.speakers.multiSpeakerCues, false);
    row('uncertain speaker (review)', r.speakers.uncertain, baseline && baseline.speakers.uncertain, true);
    row('overlap shown one after another', r.speakers.serializedOverlap, baseline && baseline.speakers.serializedOverlap, true);
    L.push('');
    L.push('TEXT');
    row('suspicious text (review)', r.text.suspect, baseline && baseline.text.suspect, true);
    row('single word held > 3 s', r.text.longSingleWord, baseline && baseline.text.longSingleWord, true);
    Object.keys(r.examples).forEach(k => { L.push(''); L.push('e.g. ' + k + ':'); r.examples[k].forEach(e => L.push('  ' + e)); });
    return L.join('\n') + '\n';
  }

  // YouTube timed text: what YouTube will actually draw (lines, colours, text)
  function checkYTT(ytt, cues, colors) {
    const out = { ok: true, problems: [] };
    const ps = String(ytt).match(/<p [^>]*>[\s\S]*?<\/p>/g) || [];
    if (ps.length !== cues.length) { out.ok = false; out.problems.push(ps.length + ' <p> for ' + cues.length + ' captions'); }
    const pens = {}; (String(ytt).match(/<pen id="(\d+)" fc="(#[0-9A-Fa-f]{6})"/g) || []).forEach(m => { const x = /id="(\d+)" fc="(#\w+)"/.exec(m); pens[x[1]] = x[2]; });
    ps.forEach((p, i) => {
      const inner = p.replace(/^<p [^>]*>|<\/p>$/g, '');
      const lines = inner.split('\n');
      if (lines.length > 2) { out.ok = false; out.problems.push('#' + (i + 1) + ' draws ' + lines.length + ' lines'); }
      if (/<\/s><s/.test(inner)) { out.ok = false; out.problems.push('#' + (i + 1) + ' two spans on one line run together (missing space)'); }
      const want = cues[i] && cues[i].lineSpeakers;
      if (want && colors) {
        const got = (inner.match(/<s p="(\d+)">/g) || []).map(m => pens[/\d+/.exec(m)[0]]);
        want.forEach((spk, k) => { if (colors[spk] && got[k] && got[k].toLowerCase() !== colors[spk].toLowerCase()) { out.ok = false; out.problems.push('#' + (i + 1) + ' line ' + (k + 1) + ' has the wrong colour'); } });
      }
      const text = inner.replace(/<[^>]+>/g, '').replace(/[\u200B\u00A0]/g, ' ');
      if (lines.length > 1 && !/[\u00A0 ]<\/s>\s*$/.test(lines[0]) && !/^\s*<s[^>]*>[\u200B ]/.test(lines[1])) { out.ok = false; out.problems.push('#' + (i + 1) + ' lines have no space guard (YouTube may join the last and first words)'); }
      if (/\S\n?$/.test(text) === false) { out.ok = false; out.problems.push('#' + (i + 1) + ' is empty'); }
    });
    return out;
  }

  return { parseSRT, check, report, checkYTT, DEF };
});
