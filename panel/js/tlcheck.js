// MultiCut Pro -- "Check this cut": does every track of an edited sequence
// still show/play the same moment of the original, and does the content run
// in order? Works from a plain dump of both timelines (see script.jsx
// timelineDump), following nests down to the media.
//
// dump: { end, v: [track], a: [track], nests: { node: { v: [tracks], a: [tracks] } },
//         src: { v: [track], a: [track] } }
// track: [[start, end, inPoint, isNest, nodeOrPath, disabled], ...] (seconds)
(function (root, factory) {
  // Prefer the window global: CEP with Node enabled also defines `module`.
  if (typeof window !== 'undefined' && window.document) window.MCTimeline = factory();
  else module.exports = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function makeIndex(track) {
    const cs = (track || []).filter(c => !c[5]).slice().sort((a, b) => a[0] - b[0]);
    const starts = cs.map(c => c[0]);
    return t => {
      let lo = 0, hi = cs.length - 1, k = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (starts[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
      for (let j = k; j >= 0 && j > k - 3; j--) if (cs[j][0] <= t && t < cs[j][1]) return cs[j];
      return null;
    };
  }

  // opts: step (s), syncTol (s), names: { 'v0': 'V1 Jack', ... }
  function check(dump, opts) {
    const o = Object.assign({ step: 0.25, syncTol: 0.1, jumpBack: 1, jumpFwd: 30 }, opts);
    const kinds = [];
    const nv = Math.min(dump.v.length, dump.src.v.length), na = Math.min(dump.a.length, dump.src.a.length);
    for (let i = 0; i < nv; i++) kinds.push(['v', i]);
    for (let i = 0; i < na; i++) kinds.push(['a', i]);
    const outer = kinds.map(([k, i]) => makeIndex(dump[k][i]));
    const nestIdx = {};
    const nestAt = (node, k, t) => {
      const n = dump.nests[node]; if (!n) return null;
      const key = node + k;
      if (!nestIdx[key]) {
        const tr = n[k] || [];
        // one track ([clip, ...]) or several ([[clip, ...], ...])
        nestIdx[key] = (tr.length && typeof tr[0][0] === 'number' ? [tr] : tr).map(makeIndex);
      }
      for (const f of nestIdx[key]) { const c = f(t); if (c) return c; }
      return null;
    };
    // media file -> source clips that use it (a file can be used twice)
    const srcBy = kinds.map(([k, i]) => {
      const m = {};
      (dump.src[k][i] || []).forEach(c => { if (!c[5] && !c[3]) (m[c[4]] = m[c[4]] || []).push(c); });
      return m;
    });
    const last = kinds.map(() => null);
    const mediaAt = (ti, x) => {
      const [k] = kinds[ti];
      const c = outer[ti](x); if (!c) return null;
      const t = c[2] + (x - c[0]);
      if (c[3]) { const ic = nestAt(c[4], k, t); return ic ? [ic[4], ic[2] + (t - ic[0])] : null; }
      return [c[4], t];
    };
    // media -> original time; when a file is used twice, the occurrence
    // nearest to where this track was a moment ago wins
    const toSrc = (ti, m) => {
      if (!m) return null;
      const cands = (srcBy[ti][m[0]] || []).filter(c => c[2] - 0.05 <= m[1] && m[1] < c[2] + (c[1] - c[0]) + 0.05).map(c => c[0] + (m[1] - c[2]));
      if (!cands.length) return null;
      if (cands.length === 1 || last[ti] == null) return cands[0];
      return cands.reduce((a, b) => (Math.abs(b - last[ti]) < Math.abs(a - last[ti]) ? b : a));
    };
    const samples = [];
    for (let x = 0; x < dump.end - 0.05; x += o.step) {
      const st = kinds.map((_, ti) => { const s = toSrc(ti, mediaAt(ti, x)); if (s != null) last[ti] = s; return s; });
      samples.push({ x, st });
    }
    const label = ti => (o.names && o.names[kinds[ti][0] + kinds[ti][1]]) || kinds[ti][0].toUpperCase() + (kinds[ti][1] + 1);
    // 1 · sync: tracks that disagree with the majority
    const desync = [];
    let cur = null;
    samples.forEach(({ x, st }) => {
      const vals = st.filter(s => s != null).sort((a, b) => a - b);
      if (vals.length < 2) { if (cur) { desync.push(cur); cur = null; } return; }
      const med = vals[Math.floor(vals.length / 2)];
      const off = st.map(s => (s == null ? null : s - med)).map((d, ti) => (d != null && Math.abs(d) > o.syncTol ? { ti, d } : null)).filter(Boolean);
      if (off.length) {
        const key = off.map(f => f.ti).join(',');
        if (cur && cur.key === key && x - cur.to <= o.step * 1.5) { cur.to = x; cur.max = Math.max(cur.max, ...off.map(f => Math.abs(f.d))); }
        else { if (cur) desync.push(cur); cur = { key, from: x, to: x, tracks: off.map(f => label(f.ti)), by: off.map(f => +f.d.toFixed(2)), max: Math.max(...off.map(f => Math.abs(f.d))) }; }
      } else if (cur) { desync.push(cur); cur = null; }
    });
    if (cur) desync.push(cur);
    // 2 · continuity: where the content jumps
    const ref = samples.map(({ x, st }) => {
      const vals = st.filter(s => s != null).sort((a, b) => a - b);
      return { x, s: vals.length ? vals[Math.floor(vals.length / 2)] : null };
    });
    const jumps = [];
    let prev = null;
    ref.forEach(r => {
      if (r.s == null) return;
      if (prev) {
        const d = r.s - prev.s - (r.x - prev.x);
        if (d < -o.jumpBack || d > o.jumpFwd) jumps.push({ at: r.x, from: prev.s, to: r.s, by: d });
      }
      prev = r;
    });
    // a jump away that later comes back to (almost) where it left = an
    // inserted block; if its content also plays elsewhere it's a duplicate
    const blocks = [], moves = [];
    const used = new Set();
    jumps.forEach((j, a) => {
      if (used.has(a)) return;
      for (let b = a + 1; b < jumps.length && jumps[b].at - j.at < 900; b++) {
        if (Math.abs(jumps[b].to - j.from) < 3) {
          const blk = { from: j.at, to: jumps[b].at, srcFrom: j.to, srcTo: jumps[b].from };
          blk.duplicate = ref.some(r => r.s != null && (r.x < blk.from - 1 || r.x > blk.to + 1) && r.s > blk.srcFrom + 1 && r.s < blk.srcTo - 1);
          blocks.push(blk); used.add(a); used.add(b); return;
        }
      }
    });
    jumps.forEach((j, a) => { if (!used.has(a)) moves.push(j); });
    return { desync: desync.filter(d => d.to - d.from >= o.step), blocks, moves, samples: samples.length };
  }

  const tc = t => { const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t - Math.floor(t / 60) * 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + s.toFixed(2).padStart(5, '0'); };
  // Where did real speech go missing? Follows one audio track of the edit
  // down to the original and lists every forward skip that jumps over
  // spoken words (fillers and "yeah"s don't count). A burst of 1-2 frame
  // slivers counts as one skip. words: the ORIGINAL's transcript
  // [{ w, s, e }]; isFiller(i): optional, true for words a filler cut may
  // take. -> [{ at, at2, srcFrom, srcTo, words, text }]
  //   at..at2   the stretch of the edit to replace (slivers included)
  //   srcFrom..srcTo  what's missing, in original time
  const SMALL = /^(yeah|yes|yep|no|mm|-?hmm|mhm|uh|um|oh|ok|okay|right|like)$/;
  function lostSpeech(dump, words, opts) {
    const o = Object.assign({ minWords: 3, minTalk: 1.0, burst: 0.5, sliver: 0.25, isFiller: null, track: null }, opts);
    const ti = o.track != null ? o.track : dump.a.findIndex((t, i) => (t || []).some(c => !c[5]) && (dump.src.a[i] || []).length);
    if (ti < 0) return [];
    const outer = (dump.a[ti] || []).filter(c => !c[5]).sort((a, b) => a[0] - b[0]);
    const srcClips = (dump.src.a[ti] || []).filter(c => !c[5] && !c[3]);
    const innerOf = node => {
      const n = dump.nests[node]; if (!n) return [];
      let tr = n.a || []; if (tr.length && typeof tr[0][0] === 'number') tr = [tr];
      return [].concat(...tr).filter(c => !c[5]);
    };
    // leaf pieces of the edit in edit time: { s, e, file, m } (m = media time at s)
    const leaves = [];
    outer.forEach(c => {
      if (!c[3]) { leaves.push({ s: c[0], e: c[1], file: c[4], m: c[2] }); return; }
      const a = c[2], b = c[2] + (c[1] - c[0]);
      innerOf(c[4]).forEach(ic => {
        const lo = Math.max(a, ic[0]), hi = Math.min(b, ic[1]);
        if (hi - lo > 1e-6) leaves.push({ s: c[0] + (lo - a), e: c[0] + (hi - a), file: ic[4], m: ic[2] + (lo - ic[0]) });
      });
    });
    leaves.sort((p, q) => p.s - q.s);
    // media -> original time; a file used twice: nearest to the last spot
    let last = null;
    const toSrc = (file, m) => {
      const cs = srcClips.filter(c => c[4] === file && m >= c[2] - 0.05 && m < c[2] + (c[1] - c[0]) + 0.05).map(c => c[0] + (m - c[2]));
      if (!cs.length) return null;
      const v = last == null ? cs[0] : cs.reduce((x, y) => (Math.abs(y - last) < Math.abs(x - last) ? y : x));
      return v;
    };
    const ps = leaves.map(l => { const a = toSrc(l.file, l.m); if (a != null) last = a; return a == null ? null : { s: l.s, e: l.e, a, b: a + (l.e - l.s) }; }).filter(Boolean);
    // skips between consecutive pieces; slivers between skips glue them
    const skips = [];
    for (let k = 1; k < ps.length; k++) {
      const p = ps[k - 1], q = ps[k];
      if (q.s - p.e > 0.05) continue;                 // a gap in the edit, not a cut
      const jump = q.a - p.b;
      if (jump > 0.05 && jump < 900) skips.push({ k, at: p.e, at2: q.s, srcFrom: p.b, srcTo: q.a });
    }
    const merged = [];
    skips.forEach(sk => {
      const m = merged[merged.length - 1];
      // the piece between two skips is a sliver: one skip from the first to the last
      if (m && sk.k === m.k + 1 && ps[m.k].e - ps[m.k].s < o.sliver && sk.at - m.at2 < o.burst) { m.k = sk.k; m.srcTo = sk.srcTo; m.at2 = sk.at2; m.slivers = (m.slivers || 0) + 1; m.end = ps[sk.k - 1].e; }
      else merged.push(Object.assign({ slivers: 0 }, sk));
    });
    const out = [];
    merged.forEach(m => {
      const idx = [];
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.s >= m.srcFrom - 0.02 && w.e <= m.srcTo + 0.02) idx.push(i);
        else if (w.s > m.srcTo) break;
      }
      const real = idx.filter(i => !(o.isFiller && o.isFiller(i)) && !SMALL.test(String(words[i].w).toLowerCase().replace(/[^a-z'-]/g, '')));
      const talk = real.reduce((acc, i) => acc + (words[i].e - words[i].s), 0);
      if (real.length >= o.minWords || talk >= o.minTalk) {
        // the edit stretch to replace: from the first skip to the start of
        // the piece after the last one (the slivers in between go)
        out.push({ at: m.at, at2: m.slivers ? m.at2 : m.at, srcFrom: m.srcFrom, srcTo: m.srcTo, slivers: m.slivers, words: real.length,
                   text: idx.map(i => String(words[i].w).trim()).join(' ') });
      }
    });
    return out;
  }

  function describe(r) {
    const out = [];
    (r.lost || []).forEach(l => out.push({ kind: 'lost', at: l.at, to: l.at2,
      text: 'Speech cut at ' + tc(l.at) + ': ' + (l.srcTo - l.srcFrom).toFixed(1) + ' s of the original (' + tc(l.srcFrom) + '–' + tc(l.srcTo) + ', ' + l.words + ' words) is missing' +
            (l.slivers ? ', with ' + l.slivers + ' frame-long scrap' + (l.slivers > 1 ? 's' : '') + ' left' : '') + ': \u201c' + (l.text.length > 110 ? l.text.slice(0, 107) + '\u2026' : l.text) + '\u201d' }));
    r.blocks.forEach(b => out.push({ kind: 'block', at: b.from, to: b.to,
      text: 'Inserted block ' + tc(b.from) + '–' + tc(b.to) + ' (' + (b.to - b.from).toFixed(1) + ' s) shows ' + tc(b.srcFrom) + '–' + tc(b.srcTo) +
            ' of the original' + (b.duplicate ? ', which also plays where it belongs — a duplicate.' : '.') }));
    r.desync.forEach(d => out.push({ kind: 'desync', at: d.from, to: d.to,
      text: 'Out of sync ' + tc(d.from) + '–' + tc(d.to) + ': ' + d.tracks.map((t, i) => t + ' ' + (d.by[i] > 0 ? '+' : '') + d.by[i] + ' s').join(', ') }));
    r.moves.forEach(m => out.push({ kind: 'move', at: m.at,
      text: 'Jump at ' + tc(m.at) + ': continues from ' + tc(m.to) + ' of the original (was at ' + tc(m.from) + ') — fine if you moved this section on purpose.' }));
    return out.sort((a, b) => a.at - b.at);
  }

  return { check, describe, lostSpeech, tc };
});
