// MultiCut Pro -- detection / edit-planning algorithms.
// Pure functions (no DOM, no Node, no Premiere) so they can be unit
// tested with plain node:  node test/detect.test.js
//
// Conventions:
//   env      Float32Array of loudness in dBFS, one value per `hop` seconds
//   region   { start, end } in seconds (sequence time)
//   segment  { start, end, cam } where cam = video track index

(function (root, factory) {
  // Prefer the window global: CEP with Node enabled also defines `module`.
  if (typeof window !== 'undefined' && window.document) window.MCDetect = factory();
  else module.exports = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FLOOR_DB = -100;

  // ── generic helpers ─────────────────────────────────────────────
  function percentile(env, p, minDb) {
    const vals = [];
    for (let i = 0; i < env.length; i++) {
      if (env[i] > (minDb == null ? FLOOR_DB + 1 : minDb)) vals.push(env[i]);
    }
    if (!vals.length) return FLOOR_DB;
    vals.sort((a, b) => a - b);
    const idx = Math.min(vals.length - 1, Math.max(0, Math.round((p / 100) * (vals.length - 1))));
    return vals[idx];
  }

  function maxEnvelope(envs, len) {
    const out = new Float32Array(len).fill(FLOOR_DB);
    for (const e of envs) {
      const n = Math.min(len, e.length);
      for (let i = 0; i < n; i++) if (e[i] > out[i]) out[i] = e[i];
    }
    return out;
  }

  function snap(t, fps) { return fps > 0 ? Math.round(t * fps) / fps : t; }

  // Sort + merge overlapping/adjacent regions (gap <= joinGap seconds).
  function mergeRegions(regions, joinGap) {
    const g = joinGap || 0;
    const r = regions.filter(x => x.end > x.start)
                     .map(x => ({ start: x.start, end: x.end }))
                     .sort((a, b) => a.start - b.start);
    const out = [];
    for (const x of r) {
      const last = out[out.length - 1];
      if (last && x.start <= last.end + g) last.end = Math.max(last.end, x.end);
      else out.push(x);
    }
    return out;
  }

  function clampRegions(regions, duration) {
    return regions.map(r => ({ start: Math.max(0, r.start), end: Math.min(duration, r.end) }))
                  .filter(r => r.end - r.start > 1e-6);
  }

  // Complement of `remove` over [0, duration].
  function keepFromRemove(remove, duration) {
    const r = mergeRegions(clampRegions(remove, duration));
    const keep = [];
    let cur = 0;
    for (const x of r) {
      if (x.start > cur) keep.push({ start: cur, end: x.start });
      cur = Math.max(cur, x.end);
    }
    if (duration > cur) keep.push({ start: cur, end: duration });
    return keep;
  }

  // Build a time remapper for a ripple edit that removes `remove`.
  //   map(t)   -> new time, or null if t falls inside a removed region
  //   removedBefore(t) -> seconds removed before t
  function makeRemap(remove) {
    const r = mergeRegions(remove);
    const cum = [];
    let acc = 0;
    for (const x of r) { cum.push(acc); acc += x.end - x.start; }
    function idx(t) { // last region with start <= t
      let lo = 0, hi = r.length - 1, ans = -1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (r[m].start <= t) { ans = m; lo = m + 1; } else hi = m - 1;
      }
      return ans;
    }
    function removedBefore(t) {
      const i = idx(t);
      if (i < 0) return 0;
      const x = r[i];
      return cum[i] + Math.min(t, x.end) - x.start;
    }
    function inside(t) {
      const i = idx(t);
      return i >= 0 && t < r[i].end;
    }
    return {
      regions: r,
      totalRemoved: acc,
      removedBefore,
      inside,
      map(t) { return inside(t) ? null : t - removedBefore(t); },
      mapClamp(t) { return t - removedBefore(t); }
    };
  }

  // ── silence detection ───────────────────────────────────────────
  // Suggest a threshold from the loudness distribution: somewhere
  // between the room-tone floor and typical speech level.
  function autoThreshold(env) {
    const floor = percentile(env, 10, -90);
    const speech = percentile(env, 90, -90);
    if (speech <= floor) return -40;
    const t = floor + Math.max(6, (speech - floor) * 0.3);
    return Math.round(Math.max(-70, Math.min(-12, t)));
  }

  // opts: threshold (dB), minSilence (s), padBefore (s kept before speech
  //       resumes), padAfter (s kept after speech ends), minKeep (s; kept
  //       blips shorter than this between two cuts are removed too),
  //       maxSilence (s; longer silences are left alone, 0 = no limit)
  function findSilence(env, hop, opts) {
    const o = Object.assign({ threshold: -40, minSilence: 0.5, padBefore: 0.1,
                              padAfter: 0.15, minKeep: 0, maxSilence: 0 }, opts);
    const duration = env.length * hop;
    const raw = [];
    let s = -1;
    for (let h = 0; h <= env.length; h++) {
      const silent = h < env.length && env[h] < o.threshold;
      if (silent && s < 0) s = h;
      if (!silent && s >= 0) {
        raw.push({ start: s * hop, end: h * hop });
        s = -1;
      }
    }
    // Remove tiny kept blips (coughs, clicks) sandwiched between silences --
    // only between two REAL pauses: a 50 ms dip inside a word ("Af|ter")
    // is not a pause, and the syllable before it is not a blip
    let sil = raw;
    if (o.minKeep > 0 && sil.length > 1) {
      const real = x => x.end - x.start >= o.minSilence;
      const merged = [Object.assign({}, sil[0])];
      for (let i = 1; i < sil.length; i++) {
        const last = merged[merged.length - 1];
        if (sil[i].start - last.end < o.minKeep && real(last) && real(sil[i])) last.end = sil[i].end;
        else merged.push(Object.assign({}, sil[i]));
      }
      sil = merged;
    }
    const out = [];
    for (const x of sil) {
      const len = x.end - x.start;
      if (len < o.minSilence) continue;
      if (o.maxSilence > 0 && len > o.maxSilence) continue;
      // Leading / trailing silence of the whole timeline needs no padding
      const cutIn  = x.start <= 1e-9 ? 0 : x.start + o.padAfter;
      const cutOut = x.end >= duration - 1e-9 ? duration : x.end - o.padBefore;
      if (cutOut - cutIn >= 0.05) out.push({ start: cutIn, end: cutOut });
    }
    return out;
  }

  // Centered moving average in the power domain (so loud peaks don't get
  // flattened the way averaging dB values would).
  function smoothEnv(env, win) {
    const n = env.length, half = Math.max(1, win >> 1);
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + Math.pow(10, env[i] / 10);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
      out[i] = 10 * Math.log10((pre[b] - pre[a]) / (b - a) + 1e-10);
    }
    return out;
  }

  function prng(seed) {  // mulberry32 -> [0,1)
    let t = (seed >>> 0) + 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  }

  // ── speaker (multicam) detection ────────────────────────────────
  // mics:   { micId: env }         (all the same length)
  // cams:   { micId: [camIdx...] } which cameras cover each mic's speaker
  // opts:
  //   threshold   absolute gate in dB (mic must be louder to count)
  //   margin      dB lead needed over the runner-up to win outright
  //   react       s a new speaker must dominate before we cut to them
  //   holdoff     s after a cut during which no new cut is made
  //   minShot     s minimum shot length (shorter shots are absorbed)
  //   lead        s cut this much before the new speaker starts talking
  //   wideCam     video track index of a wide shot, or -1
  //   crosstalk   s of simultaneous talking before cutting to wide
  //   maxShot     s longest single shot before a forced cutaway (0 = off)
  //   wideLen     s length of a forced cutaway
  //   smooth      s loudness smoothing window per mic (0 = off)
  //   camWeights  { camIdx: weight } how often each camera is picked for a
  //               forced cutaway when there is no wide camera
  //   reactAfter  s a speaker must hold the shot before a short reaction from
  //               someone else ("yeah", a laugh) gets its own quick shot (0 = off)
  //   reactLen    s length of a reaction shot
  //   duration    s sequence duration (segments cover [0, duration])
  function findSpeakerSegments(mics, cams, hop, opts) {
    const o = Object.assign({ threshold: -40, margin: 3, react: 0.5, holdoff: 0.3,
                              minShot: 1.5, lead: 0.1, wideCam: -1, crosstalk: 1.0,
                              maxShot: 0, wideLen: 3, duration: 0, smooth: 0, camWeights: null,
                              reactAfter: 0, reactLen: 1.5 }, opts);
    let ids = Object.keys(mics).filter(id => cams[id] && cams[id].length);
    if (!ids.length) return [];
    const raw = mics;          // unsmoothed: short reactions are found on these
    if (o.smooth > hop) {
      const sm = {};
      for (const id of ids) sm[id] = smoothEnv(mics[id], Math.round(o.smooth / hop));
      mics = sm;
    }
    const len = Math.max(...ids.map(id => mics[id].length));
    const duration = o.duration || len * hop;
    const WIDE = -2, NONE = -1;
    const hasWide = o.wideCam >= 0;

    // Per-mic gain normalisation: align each mic's typical speech level
    // so a hot mic doesn't win every comparison through bleed.
    // Floor is capped below speech level so a mic that talks most of the
    // time still counts as active; compensation is capped at 12 dB so a
    // mic that barely talks can't turn its bleed into a win.
    const norm = {}, floor = {};
    for (const id of ids) {
      norm[id] = percentile(mics[id], 95, -90);
      floor[id] = Math.min(percentile(mics[id], 15, -90), norm[id] - 15);
    }
    const refSpeech = Math.max(...ids.map(id => norm[id]));
    const gain = {};
    for (const id of ids) gain[id] = Math.min(12, Math.max(0, refSpeech - norm[id]));

    // 1 · raw per-hop candidate: mic index into ids, WIDE, or NONE
    const cand = new Int16Array(len);
    for (let h = 0; h < len; h++) {
      let best = NONE, bestV = -Infinity, second = -Infinity, secondActive = false;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const v = h < mics[id].length ? mics[id][h] : FLOOR_DB;
        const active = v >= o.threshold && v >= floor[id] + 6;
        if (!active) continue;
        const score = v + gain[id];
        if (score > bestV) {
          if (best !== NONE) { second = bestV; secondActive = true; }
          bestV = score; best = i;
        } else if (score > second) { second = score; secondActive = true; }
      }
      if (best !== NONE && secondActive && bestV - second < o.margin) cand[h] = hasWide ? WIDE : best;
      else cand[h] = best;
    }

    // 2 · state machine with reaction time + hold-off
    const reactH = Math.max(1, Math.round(o.react / hop));
    const holdH = Math.round(o.holdoff / hop);
    const crossH = Math.max(1, Math.round(o.crosstalk / hop));
    const leadH = Math.round(o.lead / hop);
    const state = new Int16Array(len);
    let cur = NONE;
    for (let h = 0; h < len && cur === NONE; h++) if (cand[h] >= 0) cur = cand[h];
    if (cur === NONE) cur = hasWide ? WIDE : 0;
    let lastSwitch = -1e9, pend = NONE, pendStart = 0, pendCount = 0;
    const switches = [{ h: 0, v: cur }];
    for (let h = 0; h < len; h++) {
      const c = cand[h];
      if (c !== NONE && c !== cur) {
        if (c !== pend) { pend = c; pendStart = h; pendCount = 0; }
        pendCount++;
        const need = c === WIDE ? crossH : reactH;
        if (pendCount >= need && h - lastSwitch >= holdH) {
          const at = Math.max(lastSwitch + 1, pendStart - leadH, 0);
          switches.push({ h: at, v: c });
          cur = c; lastSwitch = at; pend = NONE; pendCount = 0;
        }
      } else if (c === cur) {
        pend = NONE; pendCount = 0;
      }
      // NONE (nobody talking) keeps the pending count: pauses between
      // words shouldn't reset a speaker's claim to the shot.
    }
    // expand switches into state array
    for (let i = 0; i < switches.length; i++) {
      const a = switches[i].h, b = i + 1 < switches.length ? switches[i + 1].h : len;
      for (let h = a; h < b; h++) state[h] = switches[i].v;
    }

    // 3 · run-length encode → shots
    let shots = [];
    for (let h = 0; h < len; h++) {
      const last = shots[shots.length - 1];
      if (last && last.v === state[h]) last.b = h + 1;
      else shots.push({ v: state[h], a: h, b: h + 1 });
    }

    // 4 · absorb shots shorter than minShot into the previous shot
    const minH = Math.max(1, Math.round(o.minShot / hop));
    let changed = true;
    while (changed && shots.length > 1) {
      changed = false;
      for (let i = 0; i < shots.length; i++) {
        if (shots[i].b - shots[i].a >= minH) continue;
        if (i > 0) shots[i - 1].b = shots[i].b; else shots[1].a = shots[0].a;
        shots.splice(i, 1);
        changed = true;
        break;
      }
      for (let i = shots.length - 1; i > 0; i--) {
        if (shots[i].v === shots[i - 1].v) { shots[i - 1].b = shots[i].b; shots.splice(i, 1); }
      }
    }

    // 5 · speaker → camera (rotate through a speaker's cameras for variety)
    const rot = {};
    let segs = shots.map(s => {
      let cam;
      if (s.v === WIDE) cam = o.wideCam;
      else {
        const list = cams[ids[s.v]];
        const k = rot[s.v] || 0;
        cam = list[k % list.length];
        rot[s.v] = k + 1;
      }
      return { start: s.a * hop, end: s.b * hop, cam, speaker: s.v === WIDE ? null : ids[s.v] };
    });

    // 5b · reaction shots: once a speaker has held the shot for reactAfter
    //      seconds, a short burst from someone else (an interjection, a
    //      laugh) gets a quick shot of them, then back. Spaced reactAfter
    //      apart, never closer than minShot to the end of the shot.
    if (o.reactAfter > 0 && ids.length > 1) {
      const gapH = Math.round(0.25 / hop), minRunH = Math.max(1, Math.round(0.3 / hop)), maxRunH = Math.round(4 / hop);
      const runs = ids.map(() => []);
      for (let i = 0; i < ids.length; i++) {
        let a = -1, last = -1;
        const close = () => { if (a >= 0 && last - a + 1 >= minRunH && last - a + 1 <= maxRunH) runs[i].push([a, last + 1]); a = -1; };
        for (let h = 0; h < len; h++) {
          const v = h < raw[ids[i]].length ? raw[ids[i]][h] : FLOOR_DB;
          let on = v >= o.threshold && v >= floor[ids[i]] + 6;
          if (on) {
            let others = -Infinity;
            for (let j = 0; j < ids.length; j++) if (j !== i) { const w = h < raw[ids[j]].length ? raw[ids[j]][h] + gain[ids[j]] : -Infinity; if (w > others) others = w; }
            on = v + gain[ids[i]] >= others - o.margin;      // clearly them, not bleed
          }
          if (on) { if (a < 0 || h - last > gapH) { close(); a = h; } last = h; }
        }
        close();
      }
      const rotR = {};
      const out = [];
      for (const s of segs) {
        if (s.speaker == null || s.end - s.start < o.reactAfter + o.minShot) { out.push(s); continue; }
        const si = ids.indexOf(s.speaker);
        const found = [];
        ids.forEach((id, i) => {
          if (i === si) return;
          runs[i].forEach(([a, b]) => { const ta = a * hop, tb = b * hop; if (ta >= s.start + o.reactAfter && tb <= s.end - o.minShot) found.push({ i, ta, tb }); });
        });
        found.sort((x, y) => x.ta - y.ta);
        let cur = s.start, lastEnd = s.start;
        for (const f of found) {
          if (f.ta < lastEnd + o.reactAfter) continue;
          const list = cams[ids[f.i]], k = rotR[f.i] || 0, cam = list[k % list.length];
          if (cam === s.cam) continue;
          const r0 = Math.max(cur + 1, f.ta - 0.15);
          const r1 = Math.min(s.end - o.minShot, Math.max(f.tb + 0.4, r0 + o.reactLen));
          if (r1 - r0 < Math.min(1, o.reactLen)) continue;
          rotR[f.i] = k + 1;
          out.push({ start: cur, end: r0, cam: s.cam, speaker: s.speaker });
          out.push({ start: r0, end: r1, cam, speaker: ids[f.i], reaction: true });
          cur = r1; lastEnd = r1;
        }
        out.push(Object.assign({}, s, { start: cur, end: s.end }));
      }
      segs = out;
    }

    // 6 · forced cutaways on very long shots ("max cut"), placed at the
    //     quietest moment in the middle third so it feels motivated. Goes
    //     to the wide camera if there is one, else to another camera
    //     picked by its frequency weight (deterministic per position).
    const allCams = Array.from(new Set([].concat(...ids.map(id => cams[id])).concat(hasWide ? [o.wideCam] : [])));
    const weightOf = c => (o.camWeights && o.camWeights[c] != null ? +o.camWeights[c] : 1);
    function cutawayCam(cur, at) {
      if (hasWide && cur !== o.wideCam) return o.wideCam;
      const cands = allCams.filter(c => c !== cur && weightOf(c) > 0);
      if (!cands.length) return null;
      const total = cands.reduce((a, c) => a + weightOf(c), 0);
      let r = prng(Math.round(at * 1000)) * total;
      for (const c of cands) { r -= weightOf(c); if (r <= 0) return c; }
      return cands[cands.length - 1];
    }
    if (o.maxShot > 0 && allCams.length > 1) {
      const out = [];
      const combined = maxEnvelope(ids.map(id => mics[id]), len);
      for (const s of segs) {
        if (s.end - s.start <= o.maxShot || s.reaction) { out.push(s); continue; }
        let pieces = [s];
        // split repeatedly until every piece is under maxShot
        for (let guard = 0; guard < 50; guard++) {
          const i = pieces.findIndex(p => !p.cutaway && p.end - p.start > o.maxShot);
          if (i < 0) break;
          const p = pieces[i];
          const third = (p.end - p.start) / 3;
          let bestH = Math.round((p.start + third * 1.5) / hop), bestV = Infinity;
          for (let h = Math.round((p.start + third) / hop); h < Math.round((p.end - third) / hop); h++) {
            if (combined[h] < bestV) { bestV = combined[h]; bestH = h; }
          }
          const w0 = bestH * hop, w1 = Math.min(p.end - o.minShot, w0 + o.wideLen);
          const toCam = cutawayCam(p.cam, w0);
          if (w1 - w0 < 0.5 || toCam === null) break;
          pieces.splice(i, 1,
            { start: p.start, end: w0, cam: p.cam, speaker: p.speaker },
            { start: w0, end: w1, cam: toCam, speaker: null, cutaway: true },
            { start: w1, end: p.end, cam: p.cam, speaker: p.speaker });
        }
        out.push(...pieces);
      }
      segs = out;
    }

    // 7 · merge same-camera neighbours, stretch to [0, duration]
    const merged = [];
    for (const s of segs) {
      const last = merged[merged.length - 1];
      if (last && last.cam === s.cam) last.end = s.end;
      else merged.push(Object.assign({}, s));
    }
    if (merged.length) { merged[0].start = 0; merged[merged.length - 1].end = duration; }
    return merged;
  }

  // Silence removal shortens shots; re-apply the minimum shot length on
  // the EDITED timeline by absorbing too-short shots into a neighbour.
  function enforceMinShotAfterCuts(segments, remove, minShot, reactMin) {
    if (!segments.length || !(minShot > 0)) return segments;
    const need = s => (s.reaction ? Math.min(minShot, reactMin || 0.8) : minShot);
    const rm = makeRemap(remove || []);
    const segs = segments.map(s => Object.assign({}, s));
    const kept = s => rm.mapClamp(s.end) - rm.mapClamp(s.start);
    let changed = true;
    while (changed && segs.length > 1) {
      changed = false;
      // shortest first, so merges are as local as possible
      let worst = -1, worstShort = 0;
      for (let i = 0; i < segs.length; i++) { const short = need(segs[i]) - kept(segs[i]); if (short > worstShort) { worst = i; worstShort = short; } }
      if (worst < 0) break;
      const i = worst;
      // merge into the shorter neighbour's side that keeps continuity:
      // prefer the previous shot (the cut to this speaker comes late)
      if (i > 0) { segs[i - 1].end = segs[i].end; segs.splice(i, 1); }
      else { segs[1].start = segs[0].start; segs.splice(0, 1); }
      for (let j = segs.length - 1; j > 0; j--) {
        if (segs[j].cam === segs[j - 1].cam) { segs[j - 1].end = segs[j].end; segs.splice(j, 1); }
      }
      changed = true;
    }
    return segs;
  }

  // Forced cutaways ("max cut") measured on the EDITED timeline, so a
  // cutaway can't vanish into a removed silence. Each shot whose kept
  // length exceeds maxShot is split evenly (in kept time) with cutaways
  // of `len` kept seconds to the wide camera, or to another camera
  // picked by weight. opts: { maxShot, len, wideCam, camWeights, cams }
  function forceCutaways(segments, remove, opts) {
    const o = Object.assign({ maxShot: 0, len: 3, wideCam: -1, camWeights: null, cams: null }, opts);
    if (!(o.maxShot > 0) || !segments.length) return segments;
    const rm = makeRemap(remove || []);
    const keep = keepFromRemove(remove || [], segments[segments.length - 1].end);
    // kept time -> original time
    const cum = []; let acc = 0;
    for (const k of keep) { cum.push(acc); acc += k.end - k.start; }
    function unmap(tn) {
      for (let i = keep.length - 1; i >= 0; i--) if (tn >= cum[i]) return Math.min(keep[i].end, keep[i].start + (tn - cum[i]));
      return 0;
    }
    const allCams = o.cams || Array.from(new Set(segments.map(s => s.cam)));
    const weightOf = c => (o.camWeights && o.camWeights[c] != null ? +o.camWeights[c] : 1);
    function pick(cur, at) {
      if (o.wideCam >= 0 && cur !== o.wideCam) return o.wideCam;
      const cands = allCams.filter(c => c !== cur && weightOf(c) > 0);
      if (!cands.length) return null;
      const total = cands.reduce((a, c) => a + weightOf(c), 0);
      let r = prng(Math.round(at * 1000)) * total;
      for (const c of cands) { r -= weightOf(c); if (r <= 0) return c; }
      return cands[cands.length - 1];
    }
    const out = [];
    for (const s of segments) {
      const a = rm.mapClamp(s.start), b = rm.mapClamp(s.end), kept = b - a;
      if (kept <= o.maxShot || s.cutaway || s.reaction) { out.push(s); continue; }
      // fewest cutaways that bring every remaining piece under maxShot
      const n = Math.max(1, Math.ceil((kept - o.maxShot) / (o.maxShot + o.len)));
      const step = kept / (n + 1);
      let cur = s.start;
      let made = 0;
      for (let k = 1; k <= Math.max(1, n); k++) {
        const c0 = a + step * k - o.len / 2, c1 = c0 + o.len;
        if (c0 <= a + 0.5 || c1 >= b - 0.5) continue;
        const to = pick(s.cam, c0);
        if (to === null) break;
        const t0 = unmap(c0), t1 = unmap(c1);
        if (t0 <= cur || t1 <= t0) continue;
        out.push(Object.assign({}, s, { start: cur, end: t0 }));
        out.push({ start: t0, end: t1, cam: to, speaker: null, cutaway: true });
        cur = t1; made++;
      }
      out.push(Object.assign({}, s, { start: cur, end: s.end }));
    }
    const merged = [];
    for (const s of out) {
      const last = merged[merged.length - 1];
      if (last && last.cam === s.cam) last.end = s.end; else merged.push(Object.assign({}, s));
    }
    return merged;
  }

  // ── punch-in zooms ──────────────────────────────────────────────
  // Alternate between normal and punched-in framing on consecutive
  // pieces so jump cuts read as intentional. `pieces` are {start,end}
  // in ORIGINAL sequence time (kept segments, or kept ∩ shots).
  // opts: scale (%), every (1 = alternate), minLen (s)
  function zoomRanges(pieces, opts) {
    const o = Object.assign({ scale: 115, every: 1, minLen: 0.8 }, opts);
    const out = [];
    let n = 0;
    for (const p of pieces) {
      if (p.end - p.start < o.minLen) continue;
      if (n % (o.every + 1) === o.every) out.push({ start: p.start, end: p.end, scale: o.scale });
      n++;
    }
    return out;
  }

  // Intersect kept segments with camera shots so zoom alternation
  // restarts at each camera change (a punch-in right after an angle
  // change would look like a mistake).
  function piecesForZoom(keep, segments) {
    if (!segments || !segments.length) return keep.slice();
    const out = [];
    let lastCam = null;
    for (const k of keep) {
      for (const s of segments) {
        const a = Math.max(k.start, s.start), b = Math.min(k.end, s.end);
        if (b - a <= 1e-6) continue;
        out.push({ start: a, end: b, cam: s.cam, reset: s.cam !== lastCam });
        lastCam = s.cam;
      }
    }
    return out;
  }

  function zoomRangesPerShot(pieces, opts) {
    const o = Object.assign({ scale: 115, every: 1, minLen: 0.8 }, opts);
    const out = [];
    let n = 0;
    for (const p of pieces) {
      if (p.reset) n = 0;
      if (p.end - p.start >= o.minLen) {
        if (n % (o.every + 1) === o.every) out.push({ start: p.start, end: p.end, scale: o.scale });
        n++;
      }
    }
    return out;
  }

  // ── transcript helpers ──────────────────────────────────────────
  const DEFAULT_FILLERS = ['um', 'uh', 'uhm', 'umm', 'uhh', 'erm', 'er', 'ah', 'ahh', 'hmm', 'hm', 'mm', 'mhm', 'eh'];

  function normWord(w) { return String(w).toLowerCase().replace(/[^a-z0-9']/g, ''); }

  // ── context-aware filler detection ──────────────────────────────
  // Words that, right before "you know" / "I mean", make it a real
  // question or statement ("do you know", "what I mean").
  const YK_GENUINE_PREV = new Set(['do', 'did', 'does', "don't", 'dont', "didn't", 'didnt', "doesn't", 'doesnt', 'if',
    'would', "wouldn't", 'could', "couldn't", 'will', "won't", 'can', "can't", 'should', 'whether', 'ever', 'never',
    'what', 'as', 'how', 'might', 'may', 'must', 'already', 'all', 'everything', 'anything', 'nothing', 'who', 'where',
    'thing']);   // "next thing you know" is an idiom, not a filler
  // Words that, right after "you know" with no pause, make it a real verb
  // ("you know him", "you know how to").
  const YK_GENUINE_NEXT = new Set(['what', 'how', 'who', 'where', 'when', 'why', 'that', 'this', 'these', 'those',
    'him', 'her', 'them', 'it', 'me', 'us', 'the', 'a', 'an', 'my', 'his', 'their', 'your', 'our', 'about', 'if',
    'whether', 'anything', 'everything', 'nothing', 'something', 'someone', 'somebody', 'anyone', 'anybody',
    'exactly', 'enough', 'better', 'yourself', 'more', 'too', 'each']);
  const IM_GENUINE_PREV = new Set(['what', 'that', 'which', 'do', 'did', 'if', 'whatever']);
  const IM_GENUINE_NEXT = new Set(['it', 'to', 'that', 'this', 'what', 'business', 'well', 'no', 'any']);
  const LIKE_GENUINE_PREV = new Set(['i', 'you', 'we', 'they', 'he', 'she', 'would', "i'd", "you'd", "we'd", "they'd",
    'looks', 'look', 'looked', 'feel', 'feels', 'felt', 'sound', 'sounds', 'seems', 'seem', 'nothing', 'something',
    'anything', 'more', 'much', "didn't", "don't", "doesn't", 'really', 'actually', 'not', 'likes', 'liked', 'what']);
  // Deliberate doubles that are emphasis, not stutters
  const REPEAT_OK = new Set(['very', 'really', 'so', 'no', 'yeah', 'yes', 'bye', 'ha', 'haha', 'okay', 'ok', 'go',
    'more', 'much', 'again', 'far', 'long', 'many', 'too', 'wait', 'that', 'had', 'hey', 'oh', 'well', 'now', 'come', 'right']);

  // Curse words. Intensifier forms ("fucking", "damn") can almost always be
  // dropped without breaking the sentence; other forms usually carry the
  // meaning ("I don't give a fuck", "he fucked up").
  const CURSE_INTENSIFIERS = new Set(['fucking', 'fuckin', "fuckin'", 'effing', 'freaking', 'friggin', 'frigging',
    'damn', 'goddamn', 'goddamned', 'damned', 'bloody', 'motherfucking', 'shitty', 'fricking', 'frickin']);
  const CURSE_WORDS = new Set(['fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'motherfucker', 'motherfuckers', 'shit',
    'shits', 'shitting', 'bullshit', 'horseshit', 'dammit', 'damnit', 'goddammit', 'bitch', 'bitches', 'bitching',
    'ass', 'asshole', 'assholes', 'bastard', 'bastards', 'crap', 'dick', 'dicks', 'piss', 'pissed', 'jesus', 'christ']);
  // Interjection-only words: "jesus"/"christ" only count when set off.
  const CURSE_INTERJECTION_ONLY = new Set(['jesus', 'christ']);
  function isCensored(raw) { return /\w\*+\w*/.test(raw); }   // Whisper sometimes writes "f***ing"

  // words: [{ s, e, w }] (w keeps Whisper's punctuation, e.g. "know,")
  // opts: { single:[..], youKnow, iMean, like, repeats, custom:['sort of'],
  //         pad, closeGap }
  // -> candidates [{ i0, i1, start, end, text, kind, conf, on, context, key }]
  //    `on` is the suggested default; conf < 0.6 means "please review".
  function findFillers(words, opts) {
    const o = Object.assign({ single: DEFAULT_FILLERS, youKnow: true, iMean: true, like: false, repeats: true, curse: 'off',
                              custom: [], pad: 0.03, closeGap: true }, opts);
    const n = words.length;
    const tok = i => (i >= 0 && i < n ? normWord(words[i].w) : '');
    const raw = i => (i >= 0 && i < n ? String(words[i].w).trim() : '');
    const punctAfter = i => /[,.!?;:…-]$/.test(raw(i));
    const gapBefore = i => (i > 0 ? words[i].s - words[i - 1].e : 9);
    const gapAfter = i => (i + 1 < n ? words[i + 1].s - words[i].e : 9);
    const sentenceStart = i => i === 0 || /[.!?]$/.test(raw(i - 1));
    const openBefore = i => sentenceStart(i) || punctAfter(i - 1) || gapBefore(i) >= 0.25;
    const openAfter = i => i === n - 1 || punctAfter(i) || gapAfter(i) >= 0.25;
    const single = new Set((o.single || []).map(normWord).filter(Boolean));
    const custom = (o.custom || []).map(p => String(p).toLowerCase().split(/\s+/).map(normWord).filter(Boolean)).filter(p => p.length);

    const out = [];
    const taken = new Uint8Array(n);
    const add = (i0, i1, kind, conf, why) => {
      for (let k = i0; k <= i1; k++) if (taken[k]) return;
      for (let k = i0; k <= i1; k++) taken[k] = 1;
      out.push({ i0, i1, kind, conf, why, on: conf >= 0.6 });
    };

    for (let i = 0; i < n; i++) {
      const t = tok(i);
      if (!t && !/-$/.test(raw(i))) continue;
      // um / uh ...
      if (single.has(t)) { add(i, i, 'filler', 0.95, 'filler sound'); continue; }
      // y'know as one token
      if (o.youKnow && (t === "y'know" || t === 'yknow' || t === 'ya')) {
        if (t !== 'ya' || tok(i + 1) === 'know') { add(i, t === 'ya' ? i + 1 : i, 'you know', 0.85, "y'know"); continue; }
      }
      // "you know"
      if (o.youKnow && t === 'you' && tok(i + 1) === 'know' && !punctAfter(i)) {
        const prev = tok(i - 1), next = tok(i + 2);
        const before = openBefore(i), after = openAfter(i + 1);
        let conf, why;
        if (YK_GENUINE_PREV.has(prev) && !punctAfter(i - 1)) { conf = 0.1; why = '"' + prev + ' you know" — real question'; }
        else if (/\?$/.test(raw(i + 1)) && tok(i + 2) === '' ) { conf = 0.8; why = 'tag at the end'; }
        else if (tok(i + 2) === 'what' && /\?$/.test(raw(i + 2))) { conf = 0.2; why = '"you know what?" — idiom'; }
        else if (before && after) { conf = 0.9; why = 'set off by pauses/commas'; }
        else if (after && !YK_GENUINE_NEXT.has(next)) { conf = 0.75; why = 'trailing aside'; }
        else if (YK_GENUINE_NEXT.has(next) && !after) { conf = 0.15; why = '"you know ' + next + '" — real verb'; }
        else if (before) { conf = 0.6; why = 'leading aside'; }
        else { conf = 0.35; why = 'unclear — runs into the sentence'; }
        add(i, i + 1, 'you know', conf, why);
        continue;
      }
      // "I mean"
      if (o.iMean && t === 'i' && tok(i + 1) === 'mean' && !punctAfter(i)) {
        const prev = tok(i - 1), next = tok(i + 2);
        const before = openBefore(i), after = openAfter(i + 1);
        let conf, why;
        if (IM_GENUINE_PREV.has(prev) && !punctAfter(i - 1)) { conf = 0.1; why = '"' + prev + ' I mean" — literal'; }
        else if (IM_GENUINE_NEXT.has(next) && !after) { conf = 0.15; why = '"I mean ' + next + '" — literal'; }
        else if (before && after) { conf = 0.85; why = 'set off by pauses/commas'; }
        else if (before) { conf = 0.65; why = 'starts a sentence'; }
        else { conf = 0.35; why = 'unclear'; }
        add(i, i + 1, 'I mean', conf, why);
        continue;
      }
      // "like" -- only when clearly set off (very ambiguous otherwise)
      if (o.like && t === 'like') {
        const prev = tok(i - 1);
        if (LIKE_GENUINE_PREV.has(prev) && !punctAfter(i - 1)) continue;
        const before = openBefore(i), after = openAfter(i);
        if (before && after) add(i, i, 'like', 0.75, 'set off by pauses/commas');
        else if (tok(i + 1) === 'like') add(i, i, 'like', 0.7, '"like like"');
        else if (after && punctAfter(i)) add(i, i, 'like', 0.55, '"like," aside');
        continue;
      }
      // curse words: 'filler' = only when removable, 'all' = every one
      if (o.curse && o.curse !== 'off') {
        const r = raw(i);
        const intens = CURSE_INTENSIFIERS.has(t) || (isCensored(r) && /ing\W*$/i.test(r));
        const curse = intens || CURSE_WORDS.has(t) || isCensored(r);
        if (curse) {
          const before = openBefore(i), after = openAfter(i);
          // "oh shit" / "holy shit" interjection pairs
          const pairStart = (tok(i - 1) === 'oh' || tok(i - 1) === 'holy') && !punctAfter(i - 1) && openBefore(i - 1);
          let conf, why;
          if (CURSE_INTERJECTION_ONLY.has(t) && !(before && after)) { /* "jesus" as a name */ }
          else if (intens && !after && tok(i + 1)) { conf = 0.85; why = 'intensifier — sentence reads fine without it'; }
          else if (before && after) { conf = 0.8; why = 'interjection set off by pauses/commas'; }
          else if (pairStart && after) { conf = 0.8; why = 'interjection'; }
          else { conf = o.curse === 'all' ? 0.5 : 0.2; why = 'carries the meaning — cutting will likely break the sentence'; }
          if (conf != null) {
            const i0 = pairStart && conf >= 0.8 ? i - 1 : i;
            const before0 = out.length;
            add(i0, i, 'curse', conf, why);
            // 'all' mode: cut even the risky ones, but leave them amber
            if (o.curse === 'all' && out.length > before0) out[out.length - 1].on = true;
            continue;
          }
        }
      }
      // stutters: "I- I", "the the"
      if (o.repeats) {
        if (/-$/.test(raw(i)) && i + 1 < n && gapAfter(i) < 0.6) { add(i, i, 'stutter', 0.85, 'cut-off word'); continue; }
        if (t && t === tok(i + 1) && !REPEAT_OK.has(t) && gapAfter(i) < 0.6 && !/[.!?]$/.test(raw(i))) {
          add(i, i, 'repeat', 0.8, 'repeated "' + t + '"'); continue;
        }
      }
      // custom phrases (user opted in, so on by default)
      for (const p of custom) {
        let ok = true;
        for (let k = 0; k < p.length; k++) if (tok(i + k) !== p[k]) { ok = false; break; }
        if (ok) { add(i, i + p.length - 1, 'custom', 0.7, 'your phrase'); break; }
      }
    }

    // Whisper sometimes stamps talking it couldn't follow as one long
    // "Mm-hmm" (seen: 12.5 s for "-hmm"). Nobody says a filler that long, and
    // the words around such a stamp are unreliable too: leave them in.
    const dur = i => words[i].e - words[i].s;
    const broken = i => i >= 0 && i < n && dur(i) > 2;
    for (const c of out) {
      const nw = c.i1 - c.i0 + 1, span = words[c.i1].e - words[c.i0].s;
      let bad = span > 1.25 + 0.55 * (nw - 1) ? span : 0;
      for (let k = c.i0 - 2; k <= c.i1 + 2 && !bad; k++) if (broken(k)) bad = dur(k);
      if (bad) { c.on = false; c.conf = Math.min(c.conf, 0.2); c.suspect = true; c.why = 'word timing looks wrong (' + bad.toFixed(1) + ' s) — check before cutting'; }
    }

    // regions + context
    for (const c of out) {
      const prevEnd = c.i0 > 0 ? words[c.i0 - 1].e : 0;
      const nextStart = c.i1 + 1 < n ? words[c.i1 + 1].s : words[c.i1].e + 1;
      c.start = Math.max(prevEnd, words[c.i0].s - o.pad);
      c.end = Math.min(nextStart, words[c.i1].e + o.pad);
      // "crazy, [you know], and" leaves two pauses; drop the one after
      if (o.closeGap && c.i1 + 1 < n && nextStart - c.end < 1.5) c.end = Math.max(c.end, nextStart - 0.06);
      c.text = words.slice(c.i0, c.i1 + 1).map(w => String(w.w).trim()).join(' ');
      const pre = words.slice(Math.max(0, c.i0 - 5), c.i0).map(w => String(w.w).trim()).join(' ');
      const post = words.slice(c.i1 + 1, c.i1 + 6).map(w => String(w.w).trim()).join(' ');
      c.context = { pre, post };
      c.key = Math.round(words[c.i0].s * 100) + ':' + c.kind;
    }
    return out.filter(c => c.end > c.start).sort((a, b) => a.start - b.start);
  }

  // Edited-timeline time -> original time, for cuts found on an edit that
  // get re-applied to the original. pieces: the edit's clips on one track
  // [{ start, end, inPoint, path, speed }]; flat: the original's clips on
  // that track. A range is mapped piece by piece: a cut that touches an
  // earlier cut must not grow over everything the two pieces skip. When a
  // file plays twice in the original, the occurrence nearest the last
  // mapped spot wins.
  function rangeMapper(pieces, flat) {
    const ps = pieces.slice().sort((a, b) => a.start - b.start);
    let last = null;
    const toSrc = (path, m) => {
      const cs = flat.filter(c => c.path === path && m >= c.inPoint - 1e-6 && m < c.inPoint + (c.end - c.start) + 1e-6).map(c => c.start + (m - c.inPoint));
      if (!cs.length) return null;
      return last == null ? cs[0] : cs.reduce((x, y) => (Math.abs(y - last) < Math.abs(x - last) ? y : x));
    };
    return {
      range(s, e) {
        const out = [];
        for (const p of ps) {
          if (p.end <= s + 1e-6) continue;
          if (p.start >= e - 1e-6) break;
          const a = Math.max(s, p.start), b = Math.min(e, p.end), sp = p.speed || 1;
          const x = toSrc(p.path, p.inPoint + (a - p.start) * sp);
          if (x == null) continue;
          last = x;
          const prev = out[out.length - 1];
          if (prev && Math.abs(prev.end - x) < 1e-3) prev.end = x + (b - a) * sp;
          else out.push({ start: x, end: x + (b - a) * sp });
        }
        return out;
      }
    };
  }

  // Whisper's word times are often a couple of tenths off, both ways. A
  // filler cut that follows them can eat the next word's first syllable
  // ("uh, Edinburgh" -> "burgh") or leave a scrap of the filler in ("um" at
  // 224.80-225.27 stamped 225.08-225.16: the first 0.3 s stayed). Check the
  // audio: each edge goes to the dip between the filler's sound and its
  // neighbour's. r: { start, end, s, e (the filler word), prev, next
  // ({ s, e, n: letters } of the neighbouring words; without them an edge
  // only ever moves inwards; with them it may move out over the filler's
  // own sound, never into a neighbour) }; env: dB per hop of the speakers' mics.
  // Returns new { start, end }.
  function trimCutToSpeech(r, env, hop, opts) {
    const o = Object.assign({ rise: 9, margin: 0.03, look: 0.35, reach: 0.4 }, opts);
    if (!env || !env.length) return { start: r.start, end: r.end };
    const H = t => Math.max(0, Math.min(env.length - 1, Math.round(t / hop)));
    const s = r.s != null ? r.s : r.end, e = r.e != null ? r.e : r.start;
    // a neighbour keeps at least this much of itself (about 30 ms a letter)
    const least = w => Math.max(0.1, 0.03 * (w.n || 4)) - 0.05;
    const peak = (a, b) => { let p = -200; for (let h = Math.max(0, a); h <= Math.min(env.length - 1, b); h++) if (env[h] > p) p = env[h]; return p; };
    const W = Math.round(o.look / hop);
    let start = r.start, end = r.end;
    // end: quietest point between the filler and the cut end, then the first
    // rise of the next word after it
    {
      const a = H(Math.max(r.start, e - 0.1)), b = H(r.end + 0.05);
      let m = a; for (let h = a; h <= b; h++) if (env[h] < env[m]) m = h;
      let found = false;
      for (let h = m + 1; h <= H(r.end + o.look); h++) {
        if (env[h] > env[m] + o.rise) { end = Math.min(end, Math.max(m * hop, h * hop - o.margin)); found = true; break; }
      }
      // no dip there and the filler is still sounding at the cut end: its
      // tail runs past Whisper's time. Go on to the dip after it.
      if (r.next && !(found && peak(m - W, m) - env[m] >= o.rise) && peak(a, b) - env[m] < o.rise) {
        const b2 = H(Math.min(e + o.reach, r.next.s - 0.02));        // never past the next word's start
        let m2 = b; for (let h = b; h <= b2; h++) if (env[h] < env[m2]) m2 = h;
        if (m2 > b && peak(m2 - W, m2) - env[m2] >= o.rise) {
          let tail = m2; while (tail > a && env[tail - 1] <= env[m2] + o.rise) tail--;      // where the filler's sound ended
          let next = -1; for (let h = m2 + 1; h <= m2 + W; h++) if (env[h] > env[m2] + o.rise) { next = h; break; }
          let e2 = Math.max(r.end, tail * hop + o.margin);
          if (next >= 0) e2 = Math.min(e2, Math.max(tail * hop, next * hop - o.margin));
          end = Math.max(end, e2);
        }
      }
    }
    // start: quietest point between the previous word and the filler, then
    // back to where the previous word's sound ended
    {
      const a = H(r.start - 0.05), b = H(Math.min(r.end, s + 0.1));
      let m = b; for (let h = b; h >= a; h--) if (env[h] < env[m]) m = h;
      // a dip only if the filler rises again after it; a point on the
      // filler's own fade-out is not one (the loud part before it is the
      // filler, not the previous word)
      const dip = peak(m, m + W) - env[m] >= o.rise;
      if (dip) for (let h = m - 1; h >= H(r.start - o.look); h--) {
        if (env[h] > env[m] + o.rise) { start = Math.max(start, Math.min(m * hop, (h + 1) * hop + o.margin)); break; }
      }
      // no dip there: the filler began before Whisper's time. Go back to
      // the dip in front of it.
      if (r.prev && !dip) {
        const a2 = H(Math.max(s - o.reach, r.prev.s + least(r.prev)));
        let m2 = a; for (let h = a; h >= a2; h--) if (env[h] < env[m2]) m2 = h;
        // the previous word must be over by that dip: its sound sits in
        // front of it, or it started too long ago to still be going
        let run = 0; for (let h = m2 - 1; h >= m2 - W && h >= 0; h--) { if (env[h] > env[m2] + o.rise) run++; else if (run) break; }
        const over = run * hop >= least(r.prev) + 0.05 || r.prev.s + 0.08 * (r.prev.n || 4) + 0.2 < m2 * hop;
        if (m2 < a && over && peak(m2, m2 + W) - env[m2] >= o.rise) {
          let on = m2; while (on < b && env[on + 1] <= env[m2] + o.rise) on++;               // where the filler's sound begins
          let prev = -1; for (let h = m2 - 1; h >= m2 - W; h--) if (env[h] > env[m2] + o.rise) { prev = h; break; }
          let s2 = Math.min(r.start, (on + 1) * hop - o.margin);
          if (prev >= 0) s2 = Math.max(s2, Math.min((on + 1) * hop, (prev + 1) * hop + o.margin));
          start = Math.min(start, s2);
        }
      }
    }
    return end - start >= 0.05 ? { start, end } : { start: r.start, end: r.end };
  }

  // words: [{ s, e, w }] ; returns removal regions
  function fillerRegions(words, list, pad) {
    const set = new Set((list && list.length ? list : DEFAULT_FILLERS).map(normWord).filter(Boolean));
    const p = pad == null ? 0.03 : pad;
    const out = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!set.has(normWord(w.w))) continue;
      const prevEnd = i > 0 ? words[i - 1].e : 0;
      const nextStart = i + 1 < words.length ? words[i + 1].s : w.e + 1;
      out.push({ start: Math.max(prevEnd, w.s - p), end: Math.min(nextStart, w.e + p) });
    }
    return mergeRegions(out.filter(r => r.end > r.start));
  }

  // Map transcript words through a ripple edit; words mostly inside a
  // removed region are dropped.
  function remapWords(words, remap) {
    if (!remap) return words.slice();
    const out = [];
    for (const w of words) {
      const mid = (w.s + w.e) / 2;
      if (remap.inside(mid)) continue;
      const s = remap.mapClamp(w.s), e = remap.mapClamp(w.e);
      if (e - s > 0.01) out.push(Object.assign({}, w, { s, e }));
    }
    return out;
  }

  // Does this word continue the previous one without a space? Whisper marks
  // it ("sp": false); older transcripts get a guess: "-hmm", "'Brien",
  // ".5", "%", "n't" ...
  function glued(w, prev) {
    if (!prev) return false;
    if (w.sp === false) return true;
    if (w.sp === true) return false;
    const t = String(w.w).trim(), p = String(prev.w).trim();
    return /^(-|'|\u2019|%|n't\b)/.test(t) && /[A-Za-z0-9]$/.test(p) || /^\.\d/.test(t) && /\d$/.test(p) || /^\.[A-Za-z]\.?$/.test(t) && /^[A-Z]$/.test(p);
  }

  // Group words into caption cues.
  // opts: maxChars (per line), lines (1|2), maxDur (s), gap (s pause
  //       that forces a new cue), upper (bool), stripPunct (bool)
  function buildCaptions(words, opts) {
    const o = Object.assign({ maxChars: 32, lines: 1, maxDur: 4, gap: 0.6,
                              upper: false, stripPunct: false, minDur: 0.5 }, opts);
    const limit = o.maxChars * o.lines;
    const cues = [];
    let cur = null;
    const flush = () => { if (cur && cur.words.length) cues.push(cur); cur = null; };
    let prevW = null;
    for (const w of words) {
      let text = String(w.w).trim().replace(/\u2019/g, "'");
      if (!text) continue;
      if (o.stripPunct) text = text.replace(/[.,!?;:"]/g, '');
      if (o.upper) text = text.toUpperCase();
      if (!text) continue;
      // a piece of the previous word ("Mm" + "-hmm") never starts a new cue
      if (cur && glued(w, prevW)) { cur.text += text; cur.end = w.e; cur.words[cur.words.length - 1] += text; prevW = w; continue; }
      prevW = w;
      if (cur) {
        const newLen = cur.text.length + 1 + text.length;
        const pause = w.s - cur.end;
        if (newLen > limit || w.e - cur.start > o.maxDur || pause > o.gap) flush();
      }
      if (!cur) cur = { start: w.s, end: w.e, text: text, words: [text] };
      else { cur.text += ' ' + text; cur.end = w.e; cur.words.push(text); }
      if (/[.!?]$/.test(String(w.w).trim())) flush();
    }
    flush();
    // Line-wrap, enforce min duration without overlapping the next cue
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (o.lines > 1 && c.text.length > o.maxChars) c.text = wrapTwo(c.words);
      const next = cues[i + 1];
      if (c.end - c.start < o.minDur) c.end = Math.min(c.start + o.minDur, next ? next.start : Infinity);
      delete c.words;
    }
    return cues;
  }

  const DANGLERS = new Set(['a', 'an', 'the', 'i', 'to', 'of', 'and', 'or', 'but', 'in', 'on', 'at', 'with', 'for', 'my', 'your', 'his', 'her', 'their', 'our', 'is', 'was', "i'm", 'so', 'that']);
  function wrapTwo(words) {
    const full = words.join(' ');
    let best = full, bestScore = Infinity;
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
      let score = Math.abs(a.length - b.length);
      if (DANGLERS.has(normWord(words[i - 1]))) score += 12;      // "...went to the / store"
      if (/[,.!?;:]$/.test(words[i - 1])) score -= 6;              // break after punctuation
      if (score < bestScore) { bestScore = score; best = a + '\n' + b; }
    }
    return best;
  }

  function srtTime(t) {
    const ms = Math.max(0, Math.round(t * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60;
    const s = Math.floor(ms / 1000) % 60, f = ms % 1000;
    const p = (n, w) => String(n).padStart(w, '0');
    return p(h, 2) + ':' + p(m, 2) + ':' + p(s, 2) + ',' + p(f, 3);
  }

  function toSRT(cues) {
    return cues.map((c, i) => (i + 1) + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + c.text + '\n')
               .join('\n');
  }

  // ── multi-speaker subtitles ─────────────────────────────────────
  // perTrack: { trackId: [{ s, e, w, p }] } -- each mic transcribed on its own
  // env:      { trackId: dB per hop } loudness of each track
  // A mic also hears the other people (bleed). Words heard far below that
  // mic's own speech level are bleed, and when two mics transcribed the same
  // word at the same moment the quieter copy goes. -> [{ s, e, w, spk }]
  function speakerWords(perTrack, env, hop, opts) {
    const o = Object.assign({ bleedDb: 18 }, opts);
    const ids = Object.keys(perTrack);
    const norm = {};
    ids.forEach(id => { norm[id] = env && env[id] ? percentile(env[id], 95, -90) : 0; });
    const level = (id, s, e) => {
      if (!env || !env[id]) return 0;
      const a = Math.max(0, Math.floor(s / hop)), b = Math.min(env[id].length, Math.ceil(e / hop) + 1);
      let acc = 0, n = 0;
      for (let h = a; h < b; h++) { acc += Math.pow(10, env[id][h] / 10); n++; }
      return n ? 10 * Math.log10(acc / n + 1e-12) - norm[id] : -99;
    };
    let all = [];
    ids.forEach(id => (perTrack[id] || []).forEach(w => {
      if (String(w.w).trim()) all.push(Object.assign({}, w, { spk: id, lvl: level(id, w.s, w.e) }));
    }));
    all = all.filter(w => w.lvl > -o.bleedDb).sort((a, b) => a.s - b.s);
    const drop = new Set();
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length && all[j].s < all[i].e + 0.15; j++) {
        const a = all[i], b = all[j];
        if (a.spk === b.spk || drop.has(i) || drop.has(j)) continue;
        if (normWord(a.w) && normWord(a.w) === normWord(b.w)) drop.add(a.lvl >= b.lvl ? j : i);
      }
    }
    const kept = all.filter((w, i) => !drop.has(i)).map(w => ({ s: w.s, e: w.e, w: w.w, p: w.p, sp: w.sp, spk: w.spk }));
    return smoothSpeakers(kept);
  }

  // Choosing the louder mic word by word sometimes hands one or two words
  // of a sentence to someone else ("james: I" / "nick: don't understand
  // it"). A short run that leads straight into another speaker's
  // lowercase continuation goes to them; a short run sandwiched inside one
  // speaker's sentence goes back to that speaker.
  function smoothSpeakers(words) {
    const runs = [];
    words.forEach((w, i) => { const r = runs[runs.length - 1]; if (r && r.spk === w.spk) { r.b = i; } else runs.push({ spk: w.spk, a: i, b: i }); });
    const txt = i => String(words[i].w).trim();
    const lowerStart = i => /^[a-z]/.test(txt(i)) && !/^i('|$)/.test(txt(i));
    const ends = i => /[.!?]["']?$/.test(txt(i));
    for (let k = 0; k < runs.length; k++) {
      const r = runs[k], n = r.b - r.a + 1;
      if (n > 2 || words[r.b].e - words[r.a].s > 1.2) continue;
      const prev = runs[k - 1], next = runs[k + 1];
      const gapNext = next ? words[next.a].s - words[r.b].e : 9, gapPrev = prev ? words[r.a].s - words[prev.b].e : 9;
      // overlapping in time = a real interjection, not a misassigned fragment
      if (gapPrev < -0.05 || gapNext < -0.05) continue;
      let to = null;
      if (prev && next && prev.spk === next.spk && gapPrev < 0.6 && gapNext < 0.6 && !ends(prev.b)) to = next.spk;
      else if (next && gapNext < 0.4 && !ends(r.b) && lowerStart(next.a)) to = next.spk;
      else if (prev && gapPrev < 0.4 && !ends(prev.b) && lowerStart(r.a)) to = prev.spk;
      if (to && to !== r.spk) { for (let i = r.a; i <= r.b; i++) words[i].spk = to; r.spk = to; }
    }
    return words;
  }

  // Tidy subtitle text: "i" -> "I", capitals at sentence starts and where
  // a new speaker starts, find -> replace fixes. words: [{ w, spk }]
  function tidyWords(words, opts) {
    const o = Object.assign({ replace: [] }, opts);
    let prev = null;
    return words.map(w0 => {
      const w = Object.assign({}, w0);
      let t = String(w.w).trim().replace(/\u2019/g, "'");
      t = t.replace(/^i('(m|ve|ll|d|s))?([,.!?;:]?)$/i, (m0, ap, x, p) => 'I' + (ap ? "'" + x.toLowerCase() : '') + (p || ''));
      const glue = glued(w, prev);
      const start = !glue && (!prev || /[.!?]["']?$/.test(String(prev.w).trim()) ||
                    (prev.spk !== w.spk && (w.s - prev.e > 1 || /[.!?,]["']?$/.test(String(prev.w).trim()))));
      if (start && /^[a-z]/.test(t)) t = t[0].toUpperCase() + t.slice(1);
      w.w = t;
      prev = w;
      return w;
    }).map(w => {
      for (const [a, b] of o.replace) if (a) w.w = w.w.replace(new RegExp('^' + a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[,.!?;:]?$)', 'i'), b);
      return w;
    });
  }

  // One subtitle file for several speakers. Each speaker's words become
  // one-line cues; cues never overlap: when two people talk at once both
  // lines share one cue (style 'dash': "- line" per speaker, 'names':
  // "NAME: line", 'none': plain), otherwise the earlier cue is trimmed or
  // the later one waits. A speaker's back-to-back lines pair up into
  // two-line cues. Then minimum duration and reading speed (cps) are met
  // where the gap to the next cue allows.
  // words: [{ s, e, w, spk }]; opts: buildCaptions opts + style, names
  // { spk: label }, minGap, minDur, cps, lines (1|2)
  function buildSpeakerCues(words, opts) {
    const o = Object.assign({ style: 'dash', names: {}, minGap: 0.084, minDur: 0.8, cps: 17,
                              maxChars: 42, lines: 2, maxDur: 6 }, opts);
    const bySpk = {};
    words.forEach(w => (bySpk[w.spk] = bySpk[w.spk] || []).push(w));
    let cues = [];
    Object.keys(bySpk).forEach(spk => {
      buildCaptions(bySpk[spk], Object.assign({}, o, { lines: 1, minDur: 0 }))
        .forEach(c => cues.push({ start: c.start, end: c.end, parts: [{ spk, text: c.text }] }));
    });
    cues.sort((a, b) => a.start - b.start || a.end - b.end);
    // 1 · no overlaps
    const out = [];
    for (const c of cues) {
      const last = out[out.length - 1];
      if (last && c.start < last.end + o.minGap) {
        const overlap = c.start < last.end;
        if (overlap && last.parts.length === 1 && last.parts[0].spk !== c.parts[0].spk && o.lines > 1 &&
            Math.max(last.end, c.end) - last.start <= o.maxDur + 1.5) {
          last.parts.push(c.parts[0]); last.end = Math.max(last.end, c.end);
          continue;
        }
        if (c.start - o.minGap - last.start >= Math.min(o.minDur, last.end - last.start)) last.end = Math.min(last.end, c.start - o.minGap);
        else { const d = last.end + o.minGap - c.start; c.start += d; c.end = Math.max(c.end + 0, c.start + Math.min(o.minDur, c.end - c.start + d)); }
      }
      out.push(c);
    }
    // 2 · a speaker's consecutive one-liners pair up into two-line cues
    const paired = [];
    for (const c of out) {
      const last = paired[paired.length - 1];
      if (o.lines > 1 && last && last.parts.length === 1 && c.parts.length === 1 && last.parts[0].spk === c.parts[0].spk &&
          !last.pair && c.start - last.end <= 0.5 && c.end - last.start <= o.maxDur) {
        last.parts[0] = { spk: last.parts[0].spk, text: last.parts[0].text + '\n' + c.parts[0].text };
        last.end = c.end; last.pair = true;
        continue;
      }
      paired.push(c);
    }
    // 3 · text
    const label = spk => o.names[spk] || String(spk);
    const colorOf = spk => (o.colors && o.colors[spk]) || null;
    const paint = (spk, text) => colorOf(spk) ? '<font color="' + colorOf(spk) + '">' + text + '</font>' : text;
    // c.lines: [{ spk, text }] (markers included, no colour) -- what the
    // coloured exporters (YTT, SAMI) draw; c.text is the plain-SRT version
    let prevSpk = null;
    paired.forEach(c => {
      if (c.parts.length > 1) {
        c.lines = c.parts.map(p => ({ spk: p.spk, text: o.style === 'dash' ? '- ' + p.text : o.style === 'names' ? label(p.spk) + ': ' + p.text : p.text }));
        prevSpk = null;
      } else {
        const p = c.parts[0];
        const lines = p.text.split('\n');
        if (o.style === 'names' && p.spk !== prevSpk) lines[0] = label(p.spk) + ': ' + lines[0];
        c.lines = lines.map(t => ({ spk: p.spk, text: t }));
        prevSpk = p.spk;
      }
      c.text = c.lines.map(l => o.style === 'colors' ? paint(l.spk, l.text) : l.text).join('\n');
      c.speakers = c.parts.map(p => p.spk);
    });
    // 4 · minimum duration + reading speed, never into the next cue
    for (let i = 0; i < paired.length; i++) {
      const c = paired[i], next = paired[i + 1];
      const need = Math.max(o.minDur, c.text.replace(/<[^>]+>/g, '').replace(/\n/g, '').length / o.cps);
      if (c.end - c.start < need) c.end = Math.min(c.start + need, next ? next.start - o.minGap : Infinity);
      if (next && c.end > next.start - o.minGap) c.end = Math.max(c.start + 0.04, next.start - o.minGap);
      delete c.parts; delete c.pair;
    }
    return paired;
  }

  // ── coughs & co ─────────────────────────────────────────────────
  // perTrack: { track: [{ s, e, label, score }] } found on each mic; env:
  // { track: dB per hop }. A cough is heard on every mic: it belongs to the
  // mic where it is loudest (relative to that mic's own speech level).
  // "over" = someone else is talking during it, so it must not be cut --
  // only that mic gets muted. -> [{ s, e, label, score, track, over }]
  function attributeSounds(perTrack, env, hop, opts) {
    const o = Object.assign({ talkDb: -14, talkShare: 0.3 }, opts);
    const ids = Object.keys(env || {});
    const norm = {}; ids.forEach(id => { norm[id] = percentile(env[id], 95, -90); });
    const lvl = (id, s, e) => {
      const x = env[id]; if (!x) return -99;
      const a = Math.max(0, Math.floor(s / hop)), b = Math.min(x.length, Math.ceil(e / hop) + 1);
      let acc = 0, n = 0; for (let h = a; h < b; h++) { acc += Math.pow(10, x[h] / 10); n++; }
      return n ? 10 * Math.log10(acc / n + 1e-12) - norm[id] : -99;
    };
    const all = [];
    Object.keys(perTrack).forEach(t => (perTrack[t] || []).forEach(ev => all.push(Object.assign({}, ev, { track: t, lvl: lvl(t, ev.s, ev.e) }))));
    all.sort((a, b) => b.lvl - a.lvl);
    const kept = [];
    for (const ev of all) {
      // a louder copy of the same sound on another mic already won
      if (kept.some(k => k.s < ev.e + 0.3 && ev.s < k.e + 0.3)) continue;
      // another mic is clearly louder here: we only heard it through bleed
      if (ids.some(id => id !== ev.track && lvl(id, ev.s, ev.e) > ev.lvl + 6)) continue;
      kept.push(ev);
    }
    return kept.map(ev => {
      let over = false;
      ids.forEach(id => {
        if (id === ev.track || !env[id]) return;
        const a = Math.max(0, Math.floor(ev.s / hop)), b = Math.min(env[id].length, Math.ceil(ev.e / hop));
        let talk = 0;
        for (let h = a; h < b; h++) if (env[id][h] - norm[id] > o.talkDb) talk++;
        if (b > a && talk / (b - a) >= o.talkShare) over = true;
      });
      return { s: ev.s, e: ev.e, label: ev.label, score: ev.score, track: ev.track, over };
    }).sort((a, b) => a.s - b.s);
  }

  // ── coloured subtitle files ─────────────────────────────────────
  const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const linesOf = c => c.lines || String(c.text).replace(/<[^>]+>/g, '').split('\n').map(t => ({ spk: (c.speakers || [])[0], text: t }));

  // YouTube timed text (srv3, saved as .ytt -- YouTube accepts it and keeps
  // the colours). One pen per speaker; lines of one cue in one <p>.
  // colors: { spk: '#RRGGBB' }
  function toYTT(cues, colors) {
    const spks = Object.keys(colors || {});
    const pen = spk => Math.max(0, spks.indexOf(String(spk))) + 1;
    const head = ['<?xml version="1.0" encoding="utf-8"?>', '<timedtext format="3">', '<head>']
      .concat(spks.map((s, i) => '<pen id="' + (i + 1) + '" fc="' + colors[s] + '" fo="254" et="3" ec="#000000"/>'))
      .concat(['<ws id="1" ju="2"/>', '<wp id="1" ap="7" ah="50" av="95"/>', '</head>', '<body>']);
    const body = cues.map(c => {
      const t = Math.round(c.start * 1000), dur = Math.max(1, Math.round((c.end - c.start) * 1000));
      // a no-break space ends every line but the last and a zero-width space
      // opens every later span: some YouTube players drop the line break
      // between coloured spans and would otherwise glue the words together
      const ls = linesOf(c);
      const inner = ls.map((l, k) => '<s p="' + pen(l.spk) + '">' + (k ? '\u200B' : '') + xmlEsc(l.text) + (k < ls.length - 1 ? '\u00A0' : '') + '</s>').join('\n');
      return '<p t="' + t + '" d="' + dur + '" wp="1" ws="1">' + inner + '</p>';
    });
    return head.concat(body, ['</body>', '</timedtext>', '']).join('\n');
  }

  // SAMI (.smi): every cue is a SYNC; a blank SYNC clears the screen when
  // the next cue doesn't follow right away (else the text would hang on).
  function toSAMI(cues, colors, opts) {
    const o = Object.assign({ title: 'Subtitles', lang: 'en-US' }, opts);
    const out = ['<SAMI>', '<HEAD>', '<TITLE>' + xmlEsc(o.title) + '</TITLE>', '<STYLE TYPE="text/css">', '<!--',
      'P { margin-left: 8pt; margin-right: 8pt; margin-bottom: 2pt; margin-top: 2pt; text-align: center;',
      '    font-size: 20pt; font-family: Arial, sans-serif; font-weight: normal; color: #FFFFFF; }',
      '.SUBTTL { Name: Subtitles; lang: ' + o.lang + '; SAMIType: CC; }', '-->', '</STYLE>', '</HEAD>', '<BODY>'];
    cues.forEach((c, i) => {
      const inner = linesOf(c).map(l => {
        const col = colors && colors[l.spk];
        return col ? '<font color="' + col + '">' + xmlEsc(l.text) + '</font>' : xmlEsc(l.text);
      }).join('<br>');
      out.push('<SYNC Start=' + Math.round(c.start * 1000) + '><P Class=SUBTTL>' + inner + '</P></SYNC>');
      const next = cues[i + 1];
      if (!next || next.start - c.end > 0.001) out.push('<SYNC Start=' + Math.round(c.end * 1000) + '><P Class=SUBTTL>&nbsp;</P></SYNC>');
    });
    return out.concat(['</BODY>', '</SAMI>', '']).join('\n');
  }

  // ── summary stats ───────────────────────────────────────────────
  function stats(remove, duration, segments) {
    const r = mergeRegions(remove);
    const removed = r.reduce((a, x) => a + x.end - x.start, 0);
    const out = { cuts: r.length, removed, newDuration: duration - removed,
                  pct: duration > 0 ? removed / duration * 100 : 0 };
    if (segments && segments.length) {
      out.shots = segments.length;
      out.avgShot = duration / segments.length;
    }
    return out;
  }

  function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    if (h) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }

  return {
    FLOOR_DB, DEFAULT_FILLERS,
    percentile, maxEnvelope, smoothEnv, snap, mergeRegions, clampRegions, keepFromRemove, makeRemap,
    autoThreshold, findSilence, findSpeakerSegments, enforceMinShotAfterCuts, forceCutaways,
    zoomRanges, piecesForZoom, zoomRangesPerShot,
    findFillers, fillerRegions, trimCutToSpeech, rangeMapper, remapWords, buildCaptions, toSRT, srtTime, speakerWords, buildSpeakerCues, smoothSpeakers, tidyWords, glued, toYTT, toSAMI, attributeSounds,
    stats, fmtDur
  };
});
