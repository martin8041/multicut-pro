// MultiCut Pro -- speaker-aware subtitles, built for readability.
//
// prepareWords: per-mic Whisper words -> one word stream with speakers.
//   * pieces of a word ("Mm" + "-hmm", "y" + "'all") are joined on their own
//     mic BEFORE anything else, so they can never end up on two speakers;
//   * words heard on two mics (bleed) are matched as runs and each run goes
//     to the louder mic as a whole -- a sentence no longer flips speaker on
//     every word; close calls are marked unsure;
//   * words the audio doesn't support (the mic is silent under them, or one
//     word stretched over many seconds) are dropped and listed;
//   * capitals follow each speaker's OWN sentence ends.
// buildCues: words -> captions, choosing every split by one cost that
//   weighs reading speed, minimum time on screen, sentence and phrase
//   boundaries, pauses and line breaks together (dynamic programming per
//   speaker), then puts simultaneous speech into shared captions and
//   settles timing without overlaps. Anything it can't make readable is
//   flagged instead of being forced.
(function (root, factory) {
  // Prefer the window global: CEP with Node enabled also defines `module`.
  if (typeof window !== 'undefined' && window.document) window.MCSubs = factory();
  else module.exports = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const norm = w => String(w).toLowerCase().replace(/[^a-z0-9']/g, '');
  const txt = w => String(w.w).trim().replace(/’/g, "'");
  const ENDS = /[.!?]["')\]]?$/, PAUSE_PUNCT = /[,;:—-]["')\]]?$/;
  const DANGLE = new Set(['a', 'an', 'the', 'to', 'of', 'and', 'or', 'but', 'in', 'on', 'at', 'with', 'for', 'my', 'your', 'his', 'her',
                          'their', 'our', 'is', 'was', 'that', 'so', 'if', 'i', "i'm", 'like', 'just', 'some', 'this', 'these', 'those', 'be', 'been']);

  function pct(arr, p) {
    const v = Array.from(arr).filter(x => x > -89).sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * p / 100))] : -90;
  }
  // the same spoken word heard differently on two mics?
  function sameWord(x, y) {
    if (!x || !y) return false;
    if (x === y) return true;
    const [a, b] = x.length <= y.length ? [x, y] : [y, x];
    if (a.length >= 3 && (b.startsWith(a) || b.endsWith(a))) return true;
    if (a.length < 4 || b.length - a.length > 2) return false;
    // edit distance <= 1 for short words, <= 2 for long ones
    const lim = b.length >= 7 ? 2 : 1;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length] <= lim;
  }
  // continuation piece of the previous word on the same mic?
  function isPiece(w, prev) {
    if (!prev) return false;
    if (w.sp === false) return true;
    if (w.sp === true) return false;
    const t = txt(w), p = txt(prev);
    return /^(-|'|%|n't\b)/.test(t) && /[A-Za-z0-9]$/.test(p) || /^\.\d/.test(t) && /\d$/.test(p);
  }

  // ── words ────────────────────────────────────────────────────────
  // perTrack: { spk: [{ s, e, w, p, sp }] }; env: { spk: dB per hop }
  // -> { words: [{ s, e, w, spk, unsure }], dropped: [{ s, w, spk, why }], fixed: [...] }
  function prepareWords(perTrack, env, hop, opts) {
    const o = Object.assign({ bleedDb: 18, activeDb: 12, maxWord: 2.5, closeDb: 3 }, opts);
    const dropped = [], fixed = [];
    const ids = Object.keys(perTrack);
    const p95 = {};
    ids.forEach(k => { p95[k] = env && env[k] ? pct(env[k], 95) : 0; });
    // a mic's loudness over a time span, relative to its own speech level
    const level = (k, s, e) => {
      const x = env && env[k]; if (!x) return 0;
      const a = Math.max(0, Math.floor(s / hop)), b = Math.min(x.length, Math.max(Math.floor(s / hop) + 1, Math.ceil(e / hop)));
      let acc = 0, n = 0; for (let h = a; h < b; h++) { acc += Math.pow(10, x[h] / 10); n++; }
      return n ? 10 * Math.log10(acc / n + 1e-12) - p95[k] : -99;
    };
    // 1 · join word pieces on their own mic ("Mm" + "-hmm", "y" + "'all")
    const copies = [];
    ids.forEach(k => {
      let prev = null;
      (perTrack[k] || []).forEach(w0 => {
        const t = txt(w0); if (!t) return;
        if (prev && isPiece(w0, prev) && w0.s - prev.e < 0.4) { prev.w += t; prev.e = Math.max(prev.e, w0.e); return; }
        prev = { s: w0.s, e: w0.e, w: t, p: w0.p == null ? 0.5 : w0.p, mic: k };
        copies.push(prev);
      });
    });
    // one word stretched over seconds: Whisper filling a pause -- trim it
    copies.forEach(c => {
      if (c.e - c.s > o.maxWord && c.w.length < 12) {
        c.long = c.e - c.s;
        c.longQuiet = level(c.mic, c.s, c.e) < -o.activeDb;     // the mic is mostly quiet over that span
        c.e = c.s + 1.0;
      }
    });
    // 2 · judge every copy on its own time span: is its mic the loudest
    //     there (own speech), clearly quieter than another (bleed), or close?
    // Whisper's word times drift on a mic full of other voices, so look at
    // the loudest moment around the word, not just inside it.
    const peak = (k, s, e) => {
      const x = env && env[k]; if (!x) return 0;
      const a = Math.max(0, Math.floor((s - 0.25) / hop)), z = Math.min(x.length, Math.ceil((e + 0.25) / hop));
      let m = -99; for (let h = a; h < z; h++) if (x[h] > m) m = x[h];
      return m - p95[k];
    };
    copies.forEach(c => {
      c.lv = peak(c.mic, c.s, c.e);
      let other = -99;
      ids.forEach(k => { if (k !== c.mic) other = Math.max(other, peak(k, c.s, c.e)); });
      c.margin = c.lv - other;
    });
    const kept = [];
    // other mics' copies of a word nearby? (then a quiet copy is just bleed)
    const heardElsewhere = c => ids.some(m => m !== c.mic && (perTrack[m] || []).some(w => Math.abs(w.s - c.s) < 2 && sameWord(norm(w.w), norm(c.w))));
    copies.forEach(c => {
      if (c.longQuiet) { c.bleed = true; return; }        // Whisper filling a silence
      // soft but its own: nobody else has this word -- keep it, as unsure
      if (c.lv < -o.activeDb && c.lv >= -o.bleedDb && !c.long && !heardElsewhere(c)) { c.margin = Math.min(c.margin, -7); kept.push(c); return; }
      if (c.lv < -o.activeDb) {
        // its own mic is quiet around it: someone else's voice (bleed). If no
        // mic has speech there at all, Whisper made it up -- report those.
        c.bleed = true;
        return;
      }
      kept.push(c);                                        // several mics active = people talking at once: all kept
    });
    // 3 · the same word kept on two mics (close levels): keep the stronger
    kept.sort((x, y) => x.s - y.s);
    const gone = new Set(), unsure = new Set();
    for (let i = 0; i < kept.length; i++) {
      const a = kept[i], ka = norm(a.w);
      if (!ka) continue;
      for (let j = i + 1; j < kept.length && kept[j].s < a.s + 1.5; j++) {
        const b = kept[j];
        if (b.mic === a.mic || gone.has(a) || gone.has(b) || !sameWord(ka, norm(b.w))) continue;
        const lose = a.margin >= b.margin ? b : a, win = lose === a ? b : a;
        gone.add(lose);
        // keep the fuller spelling ("y'all" over "all", "Clayface" over "Clay")
        const lw = norm(lose.w), ww = norm(win.w);
        if (lw.length >= ww.length + 3 || (/'/.test(lw) && !/'/.test(ww) && lw.endsWith(ww))) win.w = lose.w.replace(/[,.!?;:]*$/, '') + (win.w.match(/[,.!?;:]*$/) || [''])[0];
        if (Math.abs(a.margin - b.margin) < o.closeDb) unsure.add(win);
      }
    }
    let words = kept.filter(c => !gone.has(c)).map(c => ({ s: c.s, e: c.e, w: c.w, spk: c.mic, unsure: unsure.has(c) || c.margin < -6 }));
    // account for every removed copy that isn't said by someone else nearby:
    // those words are gone from the subtitles, so the report lists them
    const keptByKey = {};
    words.forEach(w => { const k = norm(w.w); (keptByKey[k] = keptByKey[k] || []).push(w.s); });
    copies.forEach(c => {
      if (!c.bleed) return;
      const k = norm(c.w);
      if ((keptByKey[k] || []).some(t => Math.abs(t - c.s) < 2)) return;          // a louder mic has it
      if (ids.filter(m => m !== c.mic).some(m => (perTrack[m] || []).some(w => Math.abs(w.s - c.s) < 2 && sameWord(norm(w.w), k)))) {
        if (!(keptByKey[k] || []).length) dropped.push({ s: c.s, w: c.w, spk: c.mic, why: 'only heard faintly (bleed), louder copy differs' });
        return;
      }
      dropped.push({ s: c.s, w: c.w, spk: c.mic, why: c.long ? 'one word held ' + c.long.toFixed(1) + ' s while that mic is quiet (Whisper filling silence)' : 'only on a quiet mic (no speech of its own there)' });
    });
    dropped.sort((x, y) => x.s - y.s);
    words.sort((a, b) => a.s - b.s || a.e - b.e);
    words = smooth(words);
    // 5 · text: orphaned pieces, "i", capitals per speaker
    const lastOf = {};
    words.forEach(w => {
      if (/^-(hmm|huh)\b/i.test(w.w)) { fixed.push({ s: w.s, from: w.w, to: 'Mm' + w.w }); w.w = 'Mm' + w.w; }
      w.w = w.w.replace(/^i('(m|ve|ll|d|s))?([,.!?;:]?)$/i, (m0, ap, x, p) => 'I' + (ap ? "'" + x.toLowerCase() : '') + (p || ''));
      const prev = lastOf[w.spk];
      const start = !prev || ENDS.test(prev.w) || w.s - prev.e > 2.5;
      if (start && /^[a-z]/.test(w.w)) w.w = w.w[0].toUpperCase() + w.w.slice(1);
      else if (!start && prev && /^[A-Z][a-z]+[,.!?;:]?$/.test(w.w) && !ENDS.test(prev.w) && w.s - prev.e < 0.5 &&
               COMMON.has(w.w.replace(/[,.!?;:]$/, '').toLowerCase())) w.w = w.w[0].toLowerCase() + w.w.slice(1);
      lastOf[w.spk] = w;
      delete w.own;
    });
    return { words, dropped, fixed };
  }
  const COMMON = new Set(['have', 'was', 'were', 'is', 'are', 'the', 'a', 'an', 'it', 'that', 'this', 'there', 'they', 'he', 'she', 'we', 'you',
    'looking', 'though', 'interested', 'good', 'one', 'know', 'like', 'just', 'kind', 'of', 'to', 'and', 'but', 'so', 'then', 'at', 'in', 'on',
    'with', 'for', 'about', 'really', 'actually', 'definitely', 'pretty', 'probably', 'going', 'get', 'got', 'feel', 'mean', 'think', 'thought',
    'did', 'do', 'does', 'had', 'has', 'be', 'been', 'being', 'not', 'too', 'also', 'even', 'well', 'yeah', 'honestly', 'between', 'getting',
    'everything', 'watch', 'handsome', 'mood', 'more', 'time', 'thing', 'things', 'way', 'hilarious', 'brutal', 'look', 'down', 'up', 'out']);

  // A short run that leads straight into another speaker's lowercase
  // continuation, or sits inside one speaker's sentence, is theirs. Runs that
  // overlap the other person in time are real interjections and stay.
  function smooth(words) {
    const runs = [];
    words.forEach((w, i) => { const r = runs[runs.length - 1]; if (r && r.spk === w.spk) r.b = i; else runs.push({ spk: w.spk, a: i, b: i }); });
    const lowerStart = i => /^[a-z]/.test(words[i].w) && !/^i('|$)/.test(words[i].w);
    for (let k = 0; k < runs.length; k++) {
      const r = runs[k];
      if (r.b - r.a > 2 || words[r.b].e - words[r.a].s > 1.5) continue;
      const prev = runs[k - 1], next = runs[k + 1];
      const gp = prev ? words[r.a].s - words[prev.b].e : 9, gn = next ? words[next.a].s - words[r.b].e : 9;
      if (gp < -0.05 || gn < -0.05) continue;
      let to = null;
      if (prev && next && prev.spk === next.spk && gp < 0.6 && gn < 0.6 && !ENDS.test(words[prev.b].w)) to = next.spk;
      else if (next && gn < 0.4 && !ENDS.test(words[r.b].w) && lowerStart(next.a)) to = next.spk;
      else if (prev && gp < 0.4 && !ENDS.test(words[prev.b].w) && lowerStart(r.a)) to = prev.spk;
      if (to && to !== r.spk) { for (let i = r.a; i <= r.b; i++) { words[i].spk = to; words[i].unsure = true; } r.spk = to; }
    }
    return words;
  }

  // ── captions ─────────────────────────────────────────────────────
  // Best two-line wrap (balanced, no dangling "the", lines <= maxChars) or null
  function wrap(tokens, maxChars) {
    const one = tokens.join(' ');
    if (one.length <= maxChars) return [one];
    let best = null, bestScore = Infinity;
    for (let i = 1; i < tokens.length; i++) {
      const a = tokens.slice(0, i).join(' '), b = tokens.slice(i).join(' ');
      if (a.length > maxChars || b.length > maxChars) continue;
      let sc = Math.abs(a.length - b.length);
      if (DANGLE.has(norm(tokens[i - 1]))) sc += 14;
      if (PAUSE_PUNCT.test(tokens[i - 1]) || ENDS.test(tokens[i - 1])) sc -= 8;
      if (sc < bestScore) { bestScore = sc; best = [a, b]; }
    }
    return best;
  }
  const joinText = ws => ws.map(w => w.w).join(' ');

  // opts: maxChars, lines (1|2), minDur, cpsTarget, cpsMax, maxDur, minGap
  function buildCues(words, opts) {
    const o = Object.assign({ maxChars: 42, maxTotal: 72, lines: 2, minDur: 0.8, hardMin: 0.5, cpsTarget: 17, cpsMax: 25, maxDur: 6, minGap: 0.084, lead: 0.25, maxLag: 1.0, maxWords: 24 }, opts);
    if (!words.length) return [];
    // a word is "busy" when someone else talks at the same time: captions
    // around it must stay one line so the two speakers can share a caption
    const busy = new Set();
    for (let i = 0; i < words.length; i++) {
      for (let j = i + 1; j < words.length && words[j].s < words[i].e; j++) {
        // really spoken at the same time (Whisper often stretches a word's end a little)
        if (words[j].spk !== words[i].spk && Math.min(words[i].e, words[j].e) - words[j].s >= 0.12) { busy.add(words[i]); busy.add(words[j]); }
      }
    }
    const bySpk = {};
    words.forEach(w => (bySpk[w.spk] = bySpk[w.spk] || []).push(w));
    // next word by anyone -- how far a caption may stretch
    const all = words;
    const nextStartAfter = t => { let lo = 0, hi = all.length; while (lo < hi) { const m = (lo + hi) >> 1; if (all[m].s <= t + 1e-6) lo = m + 1; else hi = m; } return lo < all.length ? all[lo].s : Infinity; };
    let cues = [];
    Object.keys(bySpk).forEach(spk => {
      const W = bySpk[spk], n = W.length;
      const best = new Array(n + 1).fill(Infinity), from = new Array(n + 1).fill(-1);
      best[0] = 0;
      for (let b = 1; b <= n; b++) {
        for (let a = Math.max(0, b - o.maxWords); a < b; a++) {
          if (best[a] === Infinity) continue;
          const c = cost(W, a, b - 1);
          if (best[a] + c < best[b]) { best[b] = best[a] + c; from[b] = a; }
        }
      }
      const parts = [];
      for (let b = n; b > 0; b = from[b]) parts.unshift([from[b], b - 1]);
      parts.forEach(([a, b]) => {
        const ws = W.slice(a, b + 1);
        const lines = wrap(ws.map(w => w.w), o.maxChars) || [joinText(ws)];
        cues.push({ start: ws[0].s, end: ws[ws.length - 1].e, speechStart: ws[0].s, speechEnd: ws[ws.length - 1].e,
                    parts: [{ spk, lines, words: ws }], unsure: ws.filter(w => w.unsure).length > ws.length / 2 });
      });
    });

    function cost(W, a, b) {
      const ws = W.slice(a, b + 1), tokens = ws.map(w => w.w), text = tokens.join(' '), chars = text.length;
      const oneLine = ws.some(w => busy.has(w)) || o.lines < 2;
      // a caption that may share the screen with another speaker gets half the total
      const lineMax = ws.some(w => busy.has(w)) ? Math.min(o.maxChars, Math.floor((o.maxTotal - 1) / 2)) : o.maxChars;
      const lines = oneLine ? (chars <= lineMax ? [text] : null) : (chars <= o.maxTotal ? wrap(tokens, o.maxChars) : null);
      if (!lines && ws.length > 1) return Infinity;
      let c = 6;                                                  // each caption has a cost: prefer fewer, fuller ones
      const span = ws[ws.length - 1].e - ws[0].s;
      // how long it can stay up: until shortly before this speaker's next word
      const nextOwn = b + 1 < W.length ? W[b + 1].s : ws[ws.length - 1].e + 2;
      const prevOwn = a > 0 ? W[a - 1].e : ws[0].s - 2;
      const room = span + Math.max(0, Math.min(1.0, nextOwn - ws[ws.length - 1].e - o.minGap)) + Math.max(0, Math.min(o.lead, ws[0].s - prevOwn - o.minGap));
      const need = Math.max(o.minDur, chars / o.cpsTarget);
      if (room < need) c += 30 * (need - room) / need + (ws.length === 1 ? 12 : 0);
      const cps = chars / Math.max(0.05, room);
      if (cps > o.cpsTarget) c += 0.6 * (cps - o.cpsTarget);
      if (cps > o.cpsMax) c += 4 * (cps - o.cpsMax);
      if (span > o.maxDur) c += 6 * (span - o.maxDur);
      for (let i = a + 1; i <= b; i++) {                            // long pause inside a caption
        const g = W[i].s - W[i - 1].e;
        if (g > 0.9) c += 10 + 5 * g;
        // a sentence ends inside and only a word or three of the next one
        // follow ("...everybody. Today,"): start that sentence in the next caption
        if (ENDS.test(W[i - 1].w)) c += (b - i + 1 <= 3 && !ENDS.test(W[b].w)) ? 8 : 1.5;
      }
      const last = tokens[tokens.length - 1];
      if (ENDS.test(last)) c -= 3; else if (PAUSE_PUNCT.test(last)) c -= 1; else c += 3;
      if (DANGLE.has(norm(last)) && b + 1 < W.length && W[b + 1].s - W[b].e < 0.5) c += 9;   // "...went to the" | "store"
      if (ws.length === 1 && b + 1 < W.length && W[b + 1].s - W[b].e < 0.4 && !ENDS.test(last)) c += 8;   // orphan word
      return c;
    }

    // simultaneous speech -> one caption with a line per speaker
    cues.sort((x, y) => x.start - y.start || x.end - y.end);
    const merged = [];
    for (const c of cues) {
      const last = merged[merged.length - 1];
      if (last && c.start < last.end - 0.05 && last.parts.length === 1 && last.parts[0].spk !== c.parts[0].spk &&
          last.parts[0].lines.length === 1 && c.parts[0].lines.length === 1 &&
          last.parts[0].lines[0].length + 1 + c.parts[0].lines[0].length <= o.maxTotal) {
        last.parts.push(c.parts[0]); last.end = Math.max(last.end, c.end); last.speechEnd = Math.max(last.speechEnd, c.speechEnd);
        last.unsure = last.unsure || c.unsure;
        continue;
      }
      merged.push(c);
    }
    // timing: captions follow each other without overlapping. Each gets the
    // time it needs to be read; where people talk over each other there
    // isn't room for everyone, so a caption may trail its words by up to
    // maxLag, and only what still doesn't fit is flagged (never squeezed
    // into a flash).
    const out = merged;
    const charsOf = c => c.parts.reduce((n, p) => n + p.lines.join(' ').length, 0);
    let t = 0;
    for (let i = 0; i < out.length; i++) {
      const c = out[i], next = out[i + 1];
      c.flags = [];
      c.need = Math.max(o.minDur, charsOf(c) / o.cpsTarget);
      let start = Math.max(c.speechStart - o.lead, t);
      if (start > c.speechStart + o.maxLag && i) {
        // too far behind: take the time back from the caption before
        const prev = out[i - 1], want = c.speechStart + o.maxLag;
        const newEnd = Math.max(prev.start + o.hardMin, want - o.minGap);
        if (newEnd < prev.end) prev.end = newEnd;
        start = Math.max(prev.end + o.minGap, c.speechStart - o.lead);
      }
      if (start > c.speechStart + o.maxLag + 0.05) c.flags.push('late');
      // comfortable reading time only out of free time (never delays the next
      // line); the next caption waits only for the hard minimum
      const free = next ? next.speechStart - o.minGap : Infinity;
      if (next && next.speechStart < c.speechEnd - 0.1) c.congested = true;   // a third voice cuts in: no room
      let end = Math.max(c.speechEnd, Math.min(start + c.need, free));
      const hardNeed = Math.max(o.minDur, charsOf(c) / o.cpsMax);
      if (end - start < hardNeed) {
        const cap = next ? next.speechStart + o.maxLag - o.minGap : Infinity;
        if (start + hardNeed > cap) c.congested = true;     // the next speaker needs the screen: no room
        end = Math.min(start + hardNeed, cap);
      }
      if (start > c.speechStart + 0.3 && i && out[i - 1].congested) c.congested = true;
      end = Math.max(end, start + Math.min(hardNeed, o.hardMin));
      c.start = start; c.end = Math.max(end, start + 0.04);
      t = c.end + o.minGap;
    }
    out.forEach(c => {
      const d = c.end - c.start, chars = charsOf(c), cps = chars / Math.max(0.01, d);
      c.speechCps = chars / Math.max(0.05, c.speechEnd - c.speechStart);
      if (d < o.minDur - 1e-3) c.flags.push('too-short');
      if (cps > o.cpsMax) c.flags.push(c.speechCps > o.cpsMax ? 'fast-speech' : c.congested ? 'fast-crosstalk' : 'fast');
      if (c.unsure) c.flags.push('speaker?');
    });
    out.forEach(c => {
      c.speakers = c.parts.map(p => p.spk);
      c.lineSpeakers = [].concat(...c.parts.map(p => p.lines.map(() => p.spk)));
    });
    return out;
  }

  // Caption text for a style. names: { spk: label }
  //  'names': every caption labels its speaker(s)   'dash': "- " per speaker
  //  when two share a caption   'colors'/'none': plain (colour is the exporter's)
  function cueText(c, style, names, colors) {
    const label = s => (names && names[s]) || String(s);
    const lines = [];
    c.parts.forEach(p => p.lines.forEach((l, k) => {
      let t = l;
      if (style === 'names' && k === 0) t = label(p.spk) + ': ' + t;
      else if (style === 'dash' && c.parts.length > 1 && k === 0) t = '- ' + t;
      if (style === 'colors' && colors && colors[p.spk]) t = '<font color="' + colors[p.spk] + '">' + t + '</font>';
      lines.push(t);
    }));
    return lines.join('\n');
  }
  // what the coloured exporters draw: [{ spk, text }] per line
  function cueLines(c, style, names) {
    const out = [];
    c.parts.forEach(p => p.lines.forEach((l, k) => {
      let t = l;
      if (style === 'names' && k === 0) t = ((names && names[p.spk]) || p.spk) + ': ' + t;
      else if (style === 'dash' && c.parts.length > 1 && k === 0) t = '- ' + t;
      out.push({ spk: p.spk, text: t });
    }));
    return out;
  }

  // ── export formats: any number can be ticked, one export writes them all ──
  const EXPORT_FORMATS = [
    { id: 'srt', ext: '.srt', field: 'cp-fmt-srt', colors: false },
    { id: 'ytt', ext: '.ytt', field: 'cp-fmt-ytt', colors: true },
    { id: 'smi', ext: '.smi', field: 'cp-fmt-smi', colors: true }
  ];
  // ticked formats, always in the order above; nothing ticked -> SRT
  function exportFormats(fields) {
    const f = fields || {};
    const on = EXPORT_FORMATS.filter(x => f[x.field] === true);
    return on.length ? on : [EXPORT_FORMATS[0]];
  }
  // Settings saved before the checkboxes had one "cp-export" choice: that
  // format becomes the single ticked one. Ticks already saved win.
  function migrateExportFields(f) {
    if (!f || !('cp-export' in f)) return f;
    const old = f['cp-export'];
    delete f['cp-export'];
    if (EXPORT_FORMATS.some(x => f[x.field] != null)) return f;
    const known = EXPORT_FORMATS.some(x => x.id === old);
    EXPORT_FORMATS.forEach(x => { f[x.field] = known ? x.id === old : x.id === 'srt'; });
    return f;
  }
  // one file per format, same name: "<base>[ - <speaker>].<ext>"
  function exportFiles(base, label, formats) {
    const stem = base + (label ? ' - ' + String(label).replace(/[\\/:*?"<>|]/g, '_') : '');
    return formats.map(x => ({ id: x.id, name: stem + x.ext }));
  }

  return { prepareWords, buildCues, cueText, cueLines, wrap, smooth, EXPORT_FORMATS, exportFormats, migrateExportFields, exportFiles };
});
