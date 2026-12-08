// MultiCut Pro -- Retake: redo a line in the speaker's own (cloned) voice.
//
// Pure planning, no Premiere or files (tested by test/retake.test.js):
//   lineAt / lineIn     which words the retake replaces, and who said them
//   spanFor             the timeline span to replace (In/Out, frame-snapped)
//   reference           clean solo speech of that speaker for the voice clone
//   quietGaps           moments nobody talks (room tone for the gap)
//   sourcePieces        the media under a track for a span (for ffmpeg)
//   picture             what's on screen during the line -> lip sync or not
//   reactionCam         a listener's camera to cut to instead
//   findEngine / findLatentSync   what's installed on this PC
//
// Words are the subtitle words: { s, e, w, spk } in sequence seconds, spk =
// audio track index as a string.
(function (root, factory) {
  // the window first: a CEP page with Node enabled also has `module`, and
  // exporting there left window.RETAKE undefined inside Premiere
  if (typeof window !== 'undefined' && window.document) window.RETAKE = factory();
  else if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RETAKE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const END = /[.?!]["')\]]*$/;
  const dur = ws => ws.reduce((a, w) => a + Math.max(0, w.e - w.s), 0);
  const clean = t => String(t).replace(/\s+/g, ' ').trim();
  const joinWords = ws => clean(ws.map(w => w.w).join(' ')).replace(/\s+([,.!?;:])/g, '$1');

  // ── which words ───────────────────────────────────────────────────
  // The sentence of whoever is talking at (or nearest to) time t.
  // -> { spk, i0, i1 } (indices into words) or null
  function lineAt(words, t, opts) {
    const o = Object.assign({ near: 0.6, gap: 0.7, maxLen: 20 }, opts);
    let best = -1, bd = Infinity;
    words.forEach((w, i) => {
      const d = t < w.s ? w.s - t : t > w.e ? t - w.e : 0;
      if (d < bd - 1e-9) { bd = d; best = i; }
    });
    if (best < 0 || bd > o.near) return null;
    const spk = String(words[best].spk);
    const mine = words.map((w, i) => i).filter(i => String(words[i].spk) === spk);
    let k = mine.indexOf(best), a = k, b = k;
    const W = i => words[mine[i]];
    while (a > 0 && W(a).s - W(a - 1).e <= o.gap && !END.test(W(a - 1).w) && W(k).e - W(a - 1).s <= o.maxLen) a--;
    while (b < mine.length - 1 && !END.test(W(b).w) && W(b + 1).s - W(b).e <= o.gap && W(b + 1).e - W(a).s <= o.maxLen) b++;
    return { spk, i0: mine[a], i1: mine[b] };
  }

  // The words inside a user's In/Out (more than half of each word inside):
  // -> { spk, idx: [word indices of spk] } -- spk is whoever talks most there
  function lineIn(words, a, b) {
    const inside = words.map((w, i) => i).filter(i => {
      const w = words[i], ov = Math.min(b, w.e) - Math.max(a, w.s);
      return ov > 0 && ov >= (w.e - w.s) / 2;
    });
    if (!inside.length) return null;
    const by = {};
    inside.forEach(i => { const k = String(words[i].spk); by[k] = (by[k] || 0) + (words[i].e - words[i].s); });
    const spk = Object.keys(by).sort((x, y) => by[y] - by[x])[0];
    return { spk, idx: inside.filter(i => String(words[i].spk) === spk) };
  }

  // The span to replace around words[i0..i1] of one speaker: from part-way
  // into the pause before to part-way into the pause after, never into a
  // neighbouring word of anyone, snapped to whole frames.
  // -> { start, end, speech: [s, e] (relative to start) }
  function spanFor(words, line, fps, opts) {
    const o = Object.assign({ lead: 0.25, tail: 0.35 }, opts);
    const first = words[line.i0], last = words[line.i1];
    let before = -Infinity, after = Infinity;
    words.forEach(w => {
      if (w.e <= first.s + 1e-6 && w.e > before) before = w.e;
      if (w.s >= last.e - 1e-6 && w.s < after) after = w.s;
    });
    let start = Math.max(first.s - o.lead, isFinite(before) ? (before + first.s) / 2 : 0, 0);
    let end = Math.min(last.e + o.tail, isFinite(after) ? (last.e + after) / 2 : last.e + o.tail);
    return snap({ start, end, speech: [first.s, last.e] }, fps, { lo: isFinite(before) ? before : 0, hi: after });
  }
  // Out to whole frames (outward), but never onto a neighbouring word
  function snap(sp, fps, lim) {
    const f = fps > 0 ? fps : 30, L = lim || {};
    let start = Math.floor(sp.start * f + 1e-6) / f;
    if (L.lo != null && start < L.lo - 1e-9) start = Math.ceil(sp.start * f - 1e-6) / f;
    let end = Math.ceil(sp.end * f - 1e-6) / f;
    if (L.hi != null && isFinite(L.hi) && end > L.hi + 1e-9) end = Math.floor(sp.end * f + 1e-6) / f;
    end = Math.max(start + 1 / f, end);
    return { start, end, speech: [Math.max(0, sp.speech[0] - start), Math.min(end - start, sp.speech[1] - start)] };
  }
  // A span from the user's own In/Out
  function spanInOut(words, a, b, fps) {
    const ln = lineIn(words, a, b);
    const ws = ln ? ln.idx.map(i => words[i]) : [];
    const speech = ws.length ? [ws[0].s, ws[ws.length - 1].e] : [a, b];
    return Object.assign(snap({ start: a, end: b, speech }, fps), { spk: ln ? ln.spk : null, idx: ln ? ln.idx : [] });
  }

  // Other speakers with words inside the span (they talk over the line)
  function overlaps(words, spk, start, end) {
    const out = {};
    words.forEach(w => { if (String(w.spk) !== String(spk) && w.e > start && w.s < end) out[w.spk] = (out[w.spk] || 0) + Math.min(end, w.e) - Math.max(start, w.s); });
    return Object.keys(out).filter(k => out[k] > 0.15);
  }

  // ── the voice reference ───────────────────────────────────────────
  // A stretch of `spk` talking alone, cleanly (nobody else within `clear` s,
  // no unsure words), `min`..`max` s long, away from the span being
  // replaced. The speech just before the line wins (same energy, same mic
  // position), then just after, then anywhere.
  // -> { start, end, text, words: n } or null
  function reference(words, spk, avoid, opts) {
    const o = Object.assign({ min: 6, max: 14, want: 10, maxGap: 0.8, clear: 0.35, keepOut: 0.5 }, opts);
    const others = words.filter(w => String(w.spk) !== String(spk));
    const busy = (s, e) => others.some(w => w.e > s - o.clear && w.s < e + o.clear);
    const mine = words.filter(w => String(w.spk) === String(spk) && !w.unsure && w.w && String(w.w).trim())
      .filter(w => !(avoid && w.e > avoid.start - o.keepOut && w.s < avoid.end + o.keepOut));
    // runs: own words, small gaps, nobody else near
    const runs = [];
    let cur = [];
    mine.forEach(w => {
      const ok = !busy(w.s, w.e);
      if (ok && cur.length && w.s - cur[cur.length - 1].e <= o.maxGap && !(avoid && cur[cur.length - 1].e <= avoid.start && w.s >= avoid.end)) cur.push(w);
      else { if (cur.length) runs.push(cur); cur = ok ? [w] : []; }
    });
    if (cur.length) runs.push(cur);
    const cands = [];
    runs.forEach(run => {
      // windows of whole words between min and max seconds
      for (let a = 0; a < run.length; a++) {
        for (let b = a; b < run.length; b++) {
          const len = run[b].e - run[a].s;
          if (len > o.max) break;
          if (len < o.min) continue;
          // prefer windows that end on a sentence end (cleaner ICL prompt)
          const s = run[a].s, e = run[b].e;
          const dist = !avoid ? 0 : e <= avoid.start ? avoid.start - e : s >= avoid.end ? (s - avoid.end) * 1.5 + 5 : 1e9;
          const score = dist / 60 + Math.abs(len - o.want) / 10 + (END.test(run[b].w) ? 0 : 0.15) + (dur(run.slice(a, b + 1)) / len < 0.6 ? 0.3 : 0);
          cands.push({ start: Math.max(0, s - 0.05), end: e + 0.12, text: joinWords(run.slice(a, b + 1)), words: b - a + 1, score });
        }
      }
    });
    if (!cands.length) return o.min > 3 ? reference(words, spk, avoid, Object.assign({}, opts, { min: 3, want: 6 })) : null;
    cands.sort((x, y) => x.score - y.score);
    const r = cands[0]; delete r.score;
    return r;
  }

  // Moments nobody says anything near `t` (room tone), each shrunk by
  // `pad`, nearest first, until `want` seconds are collected.
  // -> [{ start, end }]
  function quietGaps(words, t, opts) {
    const o = Object.assign({ min: 0.35, pad: 0.12, want: 2, search: 90, avoid: null }, opts);
    const ws = words.slice().sort((a, b) => a.s - b.s);
    const gaps = [];
    let busyTo = -Infinity;                     // latest word end so far (speakers overlap)
    ws.forEach(w => {
      const a = (isFinite(busyTo) ? busyTo : Math.max(0, w.s - 3)) + o.pad, b = w.s - o.pad;
      if (b - a >= o.min) gaps.push({ start: a, end: b });
      busyTo = Math.max(busyTo, w.e);
    });
    const cand = gaps.filter(g => Math.abs((g.start + g.end) / 2 - t) <= o.search)
      .filter(g => !(o.avoid && g.end > o.avoid.start && g.start < o.avoid.end))
      .sort((x, y) => Math.abs((x.start + x.end) / 2 - t) - Math.abs((y.start + y.end) / 2 - t));
    const out = [];
    let got = 0;
    for (const g of cand) { if (got >= o.want) break; const len = Math.min(g.end - g.start, 1.5); out.push({ start: g.start, end: g.start + len }); got += len; }
    return out.sort((x, y) => x.start - y.start);
  }

  // ── media under a track ───────────────────────────────────────────
  // vclips: the panel's analysed audio clips ({ track, start, end, inPoint,
  // speed, path, sel }). -> pieces for tools/retake.py, `at` from `a`.
  function sourcePieces(vclips, track, a, b) {
    return vclips.filter(v => v.track === track && v.path && v.end > a && v.start < b)
      .sort((x, y) => x.start - y.start)
      .map(v => {
        const s = Math.max(a, v.start), e = Math.min(b, v.end), sp = v.speed > 0 ? v.speed : 1;
        return { path: v.path, stream: (v.sel && v.sel.stream) | 0, channel: v.sel && v.sel.channel != null ? v.sel.channel : null,
                 srcIn: v.inPoint + (s - v.start) * sp, dur: e - s, at: s - a, speed: sp };
      });
  }
  // Video clips (sequence info) under a span on one track, same shape
  function videoPieces(track, a, b) {
    return (track.clips || []).filter(c => !c.disabled && c.path && c.end > a && c.start < b).map(c => {
      const s = Math.max(a, c.start), e = Math.min(b, c.end), sp = c.speed > 0 ? c.speed : 1;
      return { path: c.path, srcIn: c.inPoint + (s - c.start) * sp, dur: e - s, at: s - a, speed: sp };
    });
  }
  const covered = (pieces, len) => Math.abs(pieces.reduce((x, p) => x + p.dur, 0) - len) < 0.02;

  // ── the picture ───────────────────────────────────────────────────
  // What is on screen at the span: the topmost video track with an
  // enabled clip covering its middle. cams: the panel's camera setup
  // { [videoTrack]: { speakers: [audioTrack], wide } }.
  // -> { kind: 'speaker'|'wide'|'other'|'none'|'nested', track, clip, speakers }
  function picture(info, cams, spk, span) {
    const mid = (span.start + span.end) / 2;
    const vids = (info && info.video) || [];
    for (let i = vids.length - 1; i >= 0; i--) {
      const t = vids[i];
      if (t.muted) continue;
      const c = (t.clips || []).find(x => !x.disabled && x.start <= mid && x.end >= mid);
      if (!c) continue;
      const cam = cams && cams[t.index];
      const spks = cam ? cam.speakers.map(String) : [];
      const whole = c.start <= span.start + 1e-3 && c.end >= span.end - 1e-3;
      const base = { track: t.index, clip: c, speakers: spks, whole };
      if (c.nested) return Object.assign(base, { kind: 'nested' });
      if (cam && cam.wide) return Object.assign(base, { kind: 'wide' });
      if (spks.indexOf(String(spk)) >= 0) return Object.assign(base, { kind: spks.length > 1 ? 'wide' : 'speaker' });
      if (spks.length) return Object.assign(base, { kind: 'other' });
      return Object.assign(base, { kind: 'speaker', guess: true });      // no camera setup: assume it shows them
    }
    return { kind: 'none' };
  }
  // A listener's camera with footage over the whole span: someone who isn't
  // talking then, preferring whoever spoke last before the line.
  function reactionCam(info, cams, words, spk, span) {
    const vids = (info && info.video) || [];
    const quiet = s => !words.some(w => String(w.spk) === String(s) && w.e > span.start && w.s < span.end);
    let lastOther = null, lt = -Infinity;
    words.forEach(w => { if (String(w.spk) !== String(spk) && w.e <= span.start && w.e > lt) { lt = w.e; lastOther = String(w.spk); } });
    const opts = Object.keys(cams || {}).map(Number).filter(v => {
      const c = cams[v];
      if (!c || c.wide || !c.speakers.length || c.speakers.map(String).indexOf(String(spk)) >= 0) return false;
      const t = vids.find(x => x.index === v);
      return t && c.speakers.every(quiet) &&
        (t.clips || []).some(x => !x.nested && x.start <= span.start + 1e-3 && x.end >= span.end - 1e-3);
    });
    opts.sort((a, b) => (cams[b].speakers.map(String).indexOf(lastOther) >= 0) - (cams[a].speakers.map(String).indexOf(lastOther) >= 0));
    return opts.length ? opts[0] : null;
  }

  // ── what the take does to the gap ─────────────────────────────────
  // Mirrors tools/retake.py's placement, for the take list's wording.
  function fitNote(t) {
    if (!t) return '';
    if (!t.fits) return 'too long by ' + t.over.toFixed(1) + ' s';
    if (t.rate > 1.005) return 'sped up ' + Math.round((t.rate - 1) * 100) + '%';
    return 'fits';
  }
  // best take: fits first, then voice match
  function bestTake(takes) {
    let bi = -1;
    takes.forEach((t, i) => {
      if (bi < 0) { bi = i; return; }
      const b = takes[bi];
      if (t.fits !== b.fits) { if (t.fits) bi = i; return; }
      if ((t.match || 0) > (b.match || 0) + 1e-9) bi = i;
    });
    return bi;
  }

  // ── what's installed ──────────────────────────────────────────────
  const ENGINES = [
    { id: 'qwen3', name: 'Qwen3-TTS', module: 'qwen_tts', envs: ['qwen3-tts', 'qwen3_tts', 'qwen-tts', 'qwen_tts', 'qwen3tts'],
      note: 'Clones from a few seconds of the speaker. Apache-2.0.' }
  ];
  // envList: conda environments (e.g. ~/.conda/environments.txt lines);
  // exists(path) -> bool. -> python.exe of the first env that has the module.
  function findEngine(engine, envList, exists, sep) {
    const S = sep || '\\';
    const envs = envList.map(x => String(x).trim()).filter(Boolean);
    const named = envs.filter(e => engine.envs.indexOf(e.split(/[\\/]/).pop().toLowerCase()) >= 0);
    for (const e of named.concat(envs.filter(x => named.indexOf(x) < 0))) {
      const py = e + S + 'python.exe';
      if (exists(py) && exists(e + S + 'Lib' + S + 'site-packages' + S + engine.module + S + '__init__.py')) return py;
    }
    return null;
  }
  function findLatentSync(roots, exists, sep) {
    const S = sep || '\\';
    for (const r of roots.filter(Boolean)) {
      if (exists(r + S + 'mc_install.ok') && exists(r + S + 'env' + S + 'python.exe') && exists(r + S + 'checkpoints' + S + 'latentsync_unet.pt'))
        return { root: r, python: r + S + 'env' + S + 'python.exe' };
    }
    return null;
  }

  return { lineAt, lineIn, spanFor, spanInOut, snap, overlaps, reference, quietGaps, sourcePieces, videoPieces, covered,
           picture, reactionCam, fitNote, bestTake, ENGINES, findEngine, findLatentSync, joinWords };
});
