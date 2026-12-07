// MultiCut Pro -- FCP7 XML (xmeml) edit engine.
// Takes Premiere's own XML export of the sequence, applies the edit plan
// (ripple-remove regions, camera enable/disable) by splitting clipitems,
// and returns new XML for Premiere to import. Everything inside a
// clipitem (Lumetri, audio levels, markers...) is cloned untouched.
(function (root) {
  'use strict';

  const TPS = 254016000000;

  function kids(el, tag) { const out = []; for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (!tag || c.tagName === tag) out.push(c); return out; }
  function kid(el, tag) { for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (c.tagName === tag) return c; return null; }
  function num(el, tag, def) { const k = kid(el, tag); const v = k ? parseFloat(k.textContent) : NaN; return isNaN(v) ? def : v; }
  function setText(el, tag, val) {
    let k = kid(el, tag);
    if (!k) { k = el.ownerDocument.createElement(tag); el.appendChild(k); }
    k.textContent = String(val);
  }

  function rateOf(el) {
    const r = kid(el, 'rate');
    if (!r) return null;
    const tb = num(r, 'timebase', 0), ntsc = (kid(r, 'ntsc') || {}).textContent === 'TRUE';
    return tb ? (ntsc ? tb * 1000 / 1001 : tb) : null;
  }

  function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }

  // Removed regions (frames, sorted/merged) -> remap helpers in frames.
  function frameRemap(removeF) {
    const cum = [];
    let acc = 0;
    removeF.forEach(r => { cum.push(acc); acc += r[1] - r[0]; });
    function idx(f) { let lo = 0, hi = removeF.length - 1, a = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (removeF[m][0] <= f) { a = m; lo = m + 1; } else hi = m - 1; } return a; }
    return {
      total: acc,
      inside(f) { const i = idx(f); return i >= 0 && f < removeF[i][1]; },
      map(f) { const i = idx(f); if (i < 0) return f; return f - (cum[i] + Math.min(f, removeF[i][1]) - removeF[i][0]); }
    };
  }

  // plan: { fps, remove:[{start,end}] (s), segments:[{start,end,cam}] (s),
  //         camTracks:[v idx], inactive:'disable'|'delete',
  //         protect:['a3','v1'], name }
  function transform(xmlText, plan) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    const err = doc.getElementsByTagName('parsererror')[0];
    if (err) throw new Error('XML parse error: ' + err.textContent.slice(0, 200));
    const seq = kid(doc.documentElement, 'sequence');
    if (!seq) throw new Error('No <sequence> in exported XML.');
    const fps = rateOf(seq) || plan.fps;
    const F = t => Math.round(t * fps);

    const removeF = [];
    plan.remove.map(r => [F(r.start), F(r.end)]).filter(r => r[1] > r[0]).sort((a, b) => a[0] - b[0])
      .forEach(r => { const l = removeF[removeF.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else removeF.push(r); });
    const rm = frameRemap(removeF);
    const segF = (plan.segments || []).map(s => ({ a: F(s.start), b: F(s.end), cam: s.cam }));
    const camSet = new Set(plan.camTracks || []);
    const protect = new Set(plan.protect || []);
    const stats = { clips: 0, pieces: 0, dropped: 0, disabled: 0, transitionsDropped: 0, muted: 0, bleeps: 0 };
    // Bleep / mute regions: audio pieces underneath are disabled (silent)
    const muteF = [];
    (plan.mute || []).map(r => [F(r.start), F(r.end)]).filter(r => r[1] > r[0]).sort((x, y) => x[0] - y[0])
      .forEach(r => { const l = muteF[muteF.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else muteF.push(r); });
    function inMute(f) {
      let lo = 0, hi = muteF.length - 1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (f < muteF[m][0]) hi = m - 1; else if (f >= muteF[m][1]) lo = m + 1; else return true; }
      return false;
    }

    // Per-track mutes (a cough while someone else talks): only that audio
    // track's pieces there are disabled. plan.trackMute: { idx: [regions] }
    const trackMuteF = {};
    Object.keys(plan.trackMute || {}).forEach(k => {
      const arr = [];
      plan.trackMute[k].map(r => [F(r.start), F(r.end)]).filter(r => r[1] > r[0]).sort((p, q) => p[0] - q[0])
        .forEach(r => { const l = arr[arr.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else arr.push(r); });
      if (arr.length) trackMuteF[k] = arr;
    });
    const inTrackMute = (idx, f) => (trackMuteF[idx] || []).some(r => f >= r[0] && f < r[1]);

    // Every boundary a clip may need to be split at, per track kind.
    function cutPoints(a, b, kind, idx, pidx) {
      if (pidx == null) pidx = idx;
      const pts = new Set();
      if (!protect.has(kind + pidx)) removeF.forEach(r => { if (r[0] > a && r[0] < b) pts.add(r[0]); if (r[1] > a && r[1] < b) pts.add(r[1]); });
      if (kind === 'v' && camSet.has(idx)) segF.forEach(s => { if (s.a > a && s.a < b) pts.add(s.a); });
      if (kind === 'a' && !protect.has(kind + pidx)) muteF.forEach(r => { if (r[0] > a && r[0] < b) pts.add(r[0]); if (r[1] > a && r[1] < b) pts.add(r[1]); });
      if (kind === 'a' && trackMuteF[pidx]) trackMuteF[pidx].forEach(r => { if (r[0] > a && r[0] < b) pts.add(r[0]); if (r[1] > a && r[1] < b) pts.add(r[1]); });
      return Array.from(pts).sort((x, y) => x - y);
    }
    function camAt(f) {
      let lo = 0, hi = segF.length - 1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (f < segF[m].a) hi = m - 1; else if (f >= segF[m].b) lo = m + 1; else return segF[m].cam; }
      return null;
    }

    const media = kid(seq, 'media');
    // A clip's first <file>/<sequence>/<multiclip> carries the FULL
    // definition -- for a nest that can be the whole nested edit (tens of
    // MB). Detach those before splitting so pieces clone only a short
    // reference; each definition goes back once, at its first remaining use.
    const defs = detachDefs(media);
    const origOf = new Map();  // piece element -> original clip id
    const idMap = {};          // old clip id -> [{a, id}] pieces (for links)
    const pending = [];        // pieces whose links need fixing
    const trackLists = [];

    ['video', 'audio'].forEach(kindName => {
      const kind = kindName[0];
      const sect = media && kid(media, kindName);
      if (!sect) return;
      // Premiere exports a stereo clip as two mono clips on two tracks, so its
      // XML can have more audio tracks than the timeline. A track whose every
      // clip is the twin (same file, same place) of a clip on an earlier
      // track is that track's other channel: it gets the same track number
      // as Premiere shows ("Don't cut", per-mic mutes).
      const premOf = [];
      if (kind === 'a') {
        const sig = c => [num(c, 'start', 0), num(c, 'end', 0), num(c, 'in', 0), num(c, 'out', 0), (kid(c, 'file') || { getAttribute: () => '' }).getAttribute('id')].join('|');
        const seen = [];
        let p = -1;
        kids(sect, 'track').forEach((tr, i) => {
          const cs = kids(tr, 'clipitem'), sigs = cs.map(sig);
          const twinOf = cs.length ? seen.findIndex(set => sigs.every(x => set.has(x))) : -1;
          premOf[i] = twinOf >= 0 ? premOf[twinOf] : ++p;
          seen[i] = new Set(sigs);
        });
      }
      kids(sect, 'track').forEach((track, idx) => {
        trackLists.push({ kind, idx, track });
        const pidx = kind === 'a' && premOf[idx] != null ? premOf[idx] : idx;     // the number Premiere shows
        const prot = protect.has(kind + pidx);
        const items = kids(track).filter(e => e.tagName === 'clipitem' || e.tagName === 'generatoritem' || e.tagName === 'transitionitem');
        // Clips next to a transition carry start/end = -1 and in/out that
        // include the transition handle. Resolve each edge to the edit point
        // (where the cut sits without the transition); kept transitions are
        // re-encoded after splitting.
        const edge = new Map();      // clip -> { a, inF } / { b, outF } overrides
        const trs = [];              // { item, ts, te, E, prev, next }
        items.forEach((it, k) => {
          if (it.tagName !== 'transitionitem') return;
          const ts = num(it, 'start', 0), te = num(it, 'end', 0);
          const al = (kid(it, 'alignment') || {}).textContent || 'center';
          const E = al === 'start-black' || al === 'start' ? ts : al === 'end-black' || al === 'end' ? te : Math.round((ts + te) / 2);
          const prev = al !== 'start-black' && items[k - 1] && items[k - 1].tagName !== 'transitionitem' ? items[k - 1] : null;
          const next = al !== 'end-black' && items[k + 1] && items[k + 1].tagName !== 'transitionitem' ? items[k + 1] : null;
          trs.push({ item: it, ts, te, E, prev, next });
          if (prev && num(prev, 'end', 0) < 0) { const e = edge.get(prev) || {}; e.b = E; e.outF = num(prev, 'out', 0) - (te - E); edge.set(prev, e); }
          if (next && num(next, 'start', 0) < 0) { const e = edge.get(next) || {}; e.a = E; e.inF = num(next, 'in', 0) + (E - ts); edge.set(next, e); }
        });
        const piecesOf = new Map();  // original clip -> its pieces, in order
        items.forEach(item => {
          if (item.tagName === 'transitionitem') return;   // handled below
          if ((plan.drop || []).some(d => d.kind === kind && d.idx === idx && Math.abs(d.startF - num(item, 'start', -1)) <= 1)) {
            track.removeChild(item); stats.droppedForCarry = (stats.droppedForCarry || 0) + 1; return;
          }
          stats.clips++;
          const ed = edge.get(item) || {};
          let a = ed.a != null ? ed.a : num(item, 'start', 0), b = ed.b != null ? ed.b : num(item, 'end', 0);
          const inF = ed.inF != null ? ed.inF : num(item, 'in', 0), outF = ed.outF != null ? ed.outF : num(item, 'out', 0);
          if (a < 0 && b >= 0) a = b - (outF - inF);
          if (b < 0 && a >= 0) b = a + (outF - inF);
          // Speed changes come as a Time Remap filter whose in/out are in
          // clip (timeline) frames -- 1:1 with the timeline, even when
          // Premiere's rounding leaves out-in a frame off end-start.
          const remapped = kids(item, 'filter').some(f => { const e = kid(f, 'effect'); return e && ((kid(e, 'effectid') || {}).textContent === 'timeremap' || (kid(e, 'name') || {}).textContent === 'Time Remap'); });
          const ratio = b > a ? (outF - inF) / (b - a) : 1;
          const speed = remapped || Math.abs(ratio - 1) < 0.01 ? 1 : ratio;
          // Reversed clips: in/out count forward in a mirrored domain (file
          // length - media frame), so pieces split like any clip; only their
          // Time Remap keyframes are written the other way round (below).
          const reversed = remapped && kids(item, 'filter').some(f => {
            let rev = false;
            f.querySelectorAll('parameter').forEach(p => { if ((kid(p, 'parameterid') || {}).textContent === 'reverse' && (kid(p, 'value') || {}).textContent === 'TRUE') rev = true; });
            return rev;
          });
          // Time Remap curve (when = clip frame -> value = media frame).
          // Premiere writes keyframes at the file ends plus the clip's own
          // edges and derives speed from those, so every piece gets a curve
          // with keyframes at ITS edges.
          let graph = null;
          if (remapped) kids(item, 'filter').forEach(f => f.querySelectorAll('parameter').forEach(p => {
            if ((kid(p, 'parameterid') || {}).textContent !== 'graphdict') return;
            const ks = kids(p, 'keyframe').map(k => ({ el: k, w: num(k, 'when', 0), v: num(k, 'value', 0) })).sort((x, y) => x.w - y.w);
            if (ks.length >= 2) graph = { param: p, ks };
          }));
          const gAt = w => {
            const ks = graph.ks; let i = 0;
            while (i < ks.length - 2 && ks[i + 1].w <= w) i++;
            const k0 = ks[i], k1 = ks[i + 1];
            return k1.w === k0.w ? k0.v : k0.v + (w - k0.w) * (k1.v - k0.v) / (k1.w - k0.w);
          };
          // when for a given value (reversed curves are keyed by value)
          const wAt = v => {
            const ks = graph.ks;
            for (let i = 0; i < ks.length - 1; i++) {
              const lo = Math.min(ks[i].v, ks[i + 1].v), hi = Math.max(ks[i].v, ks[i + 1].v);
              if (v >= lo && v <= hi && ks[i + 1].v !== ks[i].v) return ks[i].w + (v - ks[i].v) * (ks[i + 1].w - ks[i].w) / (ks[i + 1].v - ks[i].v);
            }
            return null;
          };
          // Constant forward speed: the exact line through the file-start
          // keyframe (Premiere rounds the clip-edge keyframe values).
          let gExact = null;
          if (graph && !reversed) {
            let sp = null;
            kids(item, 'filter').forEach(f => f.querySelectorAll('parameter').forEach(p => { if ((kid(p, 'parameterid') || {}).textContent === 'speed') sp = parseFloat((kid(p, 'value') || {}).textContent); }));
            const k0 = graph.ks[0], kL = graph.ks[graph.ks.length - 1];
            if (sp > 0 && Math.abs(k0.v + (kL.w - k0.w) * sp / 100 - kL.v) <= 1) gExact = w => k0.v + (w - k0.w) * sp / 100;
          }
          const tIn = kid(item, 'pproTicksIn') ? parseFloat(kid(item, 'pproTicksIn').textContent) : null;
          const tOut = kid(item, 'pproTicksOut') ? parseFloat(kid(item, 'pproTicksOut').textContent) : null;
          // ticks belong to the RAW in/out (before transition-edge resolution)
          const rawIn = num(item, 'in', 0), rawOut = num(item, 'out', 0);
          const ticksPerFrame = tIn !== null && tOut !== null && rawOut > rawIn ? (tOut - tIn) / (rawOut - rawIn) : TPS / fps;
          const pts = [a].concat(cutPoints(a, b, kind, idx, pidx)).concat([b]);
          const oldId = item.getAttribute('id');
          const frag = doc.createDocumentFragment();
          idMap[oldId] = [];
          for (let k = 0; k < pts.length - 1; k++) {
            const pa = pts[k], pb = pts[k + 1];
            if (pb <= pa) continue;
            const mid = (pa + pb) / 2;
            if (!prot && rm.inside(mid)) { stats.dropped++; continue; }
            let enabled = null;
            if (kind === 'v' && camSet.has(idx) && segF.length) {
              const cam = camAt(mid);
              if (cam !== null && cam !== idx) {
                if (plan.inactive === 'delete' && !plan.nestTracks) { stats.dropped++; continue; }
                enabled = false; stats.disabled++;
              } else if (cam === idx) enabled = true;
            }
            if (kind === 'a' && !prot && muteF.length && inMute(mid)) { enabled = false; stats.muted++; }
            if (kind === 'a' && trackMuteF[pidx] && inTrackMute(pidx, mid)) { enabled = false; stats.muted++; }
            const piece = item.cloneNode(true);
            const id = pts.length === 2 ? oldId : oldId + '-p' + k;
            piece.setAttribute('id', id);
            const ns = prot ? pa : rm.map(pa), ne = prot ? pb : rm.map(pa) + (pb - pa);
            const pin = Math.round(inF + (pa - a) * speed), pout = Math.round(inF + (pb - a) * speed);
            // Forward speed changes: Premiere writes the out point INCLUSIVE
            // (in + length - 1) when speeding up and exclusive when slowing
            // down (what it exports for the original clips at 200% / 50%);
            // ticks are the curve at in / out -- half a frame outside them when
            // speeding up (Premiere keeps such a clip's in at in - 0.5, e.g.
            // 119.5 for in 120; that half frame is a whole frame of media).
            const fwdRemap = graph && !reversed;
            const g = gExact || gAt;
            const fast = fwdRemap && g(pin + 1) - g(pin) > 1 + 1e-6;
            const outW = fast ? pin + (pb - pa) - 1 : pout;
            setText(piece, 'start', ns); setText(piece, 'end', ne);
            setText(piece, 'in', pin); setText(piece, 'out', outW);
            if (fwdRemap) {
              const ft = TPS / fps;
              const h = fast ? 0.5 : 0;
              if (tIn !== null) setText(piece, 'pproTicksIn', Math.round(Math.max(0, g(pin - h)) * ft));
              if (tOut !== null) setText(piece, 'pproTicksOut', Math.round(g(outW + h) * ft));
            } else {
              if (tIn !== null) setText(piece, 'pproTicksIn', Math.round(tIn + (pin - rawIn) * ticksPerFrame));
              if (tOut !== null) setText(piece, 'pproTicksOut', Math.round(tIn + (pout - rawIn) * ticksPerFrame));
            }
            if (enabled !== null) setText(piece, 'enabled', enabled ? 'TRUE' : 'FALSE');
            if (graph && pts.length > 2) {
              const gp = piece.querySelectorAll('parameter');
              let pg = null;
              gp.forEach(p => { if ((kid(p, 'parameterid') || {}).textContent === 'graphdict') pg = p; });
              const pk = pg ? kids(pg, 'keyframe') : [];
              if (pk.length >= 2) {
                const first = pk[0], last = pk[pk.length - 1];
                const FLAGS = ['speedkfstart', 'speedkfin', 'speedkfout', 'speedkfend'];
                if (reversed) {
                  // reversed: in/out are values; Premiere accepts the first
                  // inner keyframe cloned at both edges
                  const tpl = pk.length > 2 ? pk[1] : first;
                  const mk = (w, v) => { const k = tpl.cloneNode(true); setText(k, 'when', Math.round(w)); setText(k, 'value', Math.round(v)); return k; };
                  const edges = [pout, pin].map(v => [wAt(v), v]);
                  if (edges.every(e => e[0] !== null)) {
                    pk.slice(1, -1).forEach(k => pg.removeChild(k));
                    edges.sort((x, y) => x[0] - y[0]).forEach(e => pg.insertBefore(mk(e[0], e[1]), last));
                  }
                } else {
                  // forward: Premiere's own layout -- file start (speedkfstart),
                  // piece in (speedkfin), piece out (speedkfout), file end (speedkfend)
                  const mk = (w, v, flag) => {
                    const k = first.cloneNode(true);
                    kids(k).forEach(c => { if (FLAGS.indexOf(c.tagName) >= 0) k.removeChild(c); });
                    setText(k, 'when', Math.round(w)); setText(k, 'value', Math.floor(v + 1e-6));
                    const f = doc.createElement(flag); f.textContent = 'TRUE'; k.appendChild(f);
                    return k;
                  };
                  const k0 = graph.ks[0], kL = graph.ks[graph.ks.length - 1];
                  const want = [];
                  if (pin > k0.w) want.push(mk(k0.w, k0.v, 'speedkfstart'));
                  want.push(mk(pin, g(pin), 'speedkfin'), mk(outW, g(outW), 'speedkfout'));
                  if (outW < kL.w) want.push(mk(kL.w, kL.v, 'speedkfend'));
                  pk.forEach(k => pg.removeChild(k));
                  const after = kid(pg, 'interpolation');
                  want.forEach(k => after ? pg.insertBefore(k, after) : pg.appendChild(k));
                }
              }
            }
            idMap[oldId].push({ a: pa, id });
            if (!piecesOf.has(item)) piecesOf.set(item, []);
            piecesOf.get(item).push({ el: piece, pa, pb, inF, ticksPerFrame });
            origOf.set(piece, oldId);
            pending.push(piece);
            frag.appendChild(piece);
            stats.pieces++;
          }
          track.replaceChild(frag, item);
        });
        // Transitions: keep the ones lying wholly inside kept material and
        // give their neighbours back the -1 edge + handle Premiere expects.
        trs.forEach(t => {
          // A cut running through the transition shrinks it to the kept
          // material around its edit point (kept symmetric for centred
          // ones); it only goes when the edit point itself is cut away.
          const al = (kid(t.item, 'alignment') || {}).textContent || 'center';
          let ts = t.ts, te = t.te, crosses = false;
          if (!prot) removeF.forEach(r => {
            if (!(r[0] < te && r[1] > ts)) return;
            // fades from / to black keep what's left of them (like Premiere's Extract)
            if (al === 'start-black' && r[0] <= ts) { ts = r[1]; t.E = ts; return; }
            if (al === 'end-black' && r[1] >= te) { te = r[0]; t.E = te; return; }
            if (r[0] <= t.E && r[1] > t.E) crosses = true;          // edit point removed
            else if (r[1] <= t.E) ts = Math.max(ts, r[1]);
            else te = Math.min(te, r[0]);
          });
          if (al === 'center') { const h = Math.min(t.E - ts, te - t.E); ts = t.E - h; te = t.E + h; }
          if (te - ts < 2) crosses = true;                               // too short to keep
          const lastP = t.prev && piecesOf.get(t.prev) ? piecesOf.get(t.prev).slice(-1)[0] : null;
          const firstP = t.next && piecesOf.get(t.next) ? piecesOf.get(t.next)[0] : null;
          const okPrev = !t.prev || (lastP && lastP.pb === t.E);
          const okNext = !t.next || (firstP && firstP.pa === t.E);
          // (track nests are built from plain start/end pieces: no transitions there)
          if (crosses || !okPrev || !okNext || plan.nestTracks) { track.removeChild(t.item); stats.transitionsDropped++; return; }
          const M = f => prot ? f : rm.map(f);
          if (ts !== t.ts || te !== t.te) stats.transitionsShortened = (stats.transitionsShortened || 0) + 1;
          if (kid(t.item, 'cutPointTicks')) setText(t.item, 'cutPointTicks', Math.round((t.E - ts) * TPS / fps));
          const ns = M(t.E) - (t.E - ts), ne = M(t.E) + (te - t.E);
          setText(t.item, 'start', ns); setText(t.item, 'end', ne);
          // audio transitions also carry their timeline position in ticks
          if (kid(t.item, 'pproTicksIn')) setText(t.item, 'pproTicksIn', Math.round(ns * TPS / fps));
          if (kid(t.item, 'pproTicksOut')) setText(t.item, 'pproTicksOut', Math.round(ne * TPS / fps));
          if (lastP) {
            const o = num(lastP.el, 'out', 0) + (te - t.E);
            setText(lastP.el, 'end', -1); setText(lastP.el, 'out', o);
            if (kid(lastP.el, 'pproTicksOut')) setText(lastP.el, 'pproTicksOut', Math.round(parseFloat(kid(lastP.el, 'pproTicksOut').textContent) + (te - t.E) * lastP.ticksPerFrame));
          }
          if (firstP) {
            const i = num(firstP.el, 'in', 0) - (t.E - ts);
            setText(firstP.el, 'start', -1); setText(firstP.el, 'in', i);
            if (kid(firstP.el, 'pproTicksIn')) setText(firstP.el, 'pproTicksIn', Math.round(parseFloat(kid(firstP.el, 'pproTicksIn').textContent) - (t.E - ts) * firstP.ticksPerFrame));
          }
        });
      });
    });

    // Re-point links at the matching piece of each linked clip.
    pending.forEach(piece => {
      const myId = piece.getAttribute('id');
      const mine = (idMap[origOf.get(piece)] || []).find(p => p.id === myId);
      kids(piece, 'link').forEach(link => {
        const ref = kid(link, 'linkclipref');
        if (!ref) return;
        const list = idMap[ref.textContent];
        const match = list && mine ? list.find(p => p.a === mine.a) : null;
        if (match) ref.textContent = match.id; else piece.removeChild(link);
      });
    });

    // Fix link track/clip indices after splitting.
    const where = {};
    trackLists.forEach(t => { let n = 0; kids(t.track).forEach(e => { if (e.tagName === 'clipitem' || e.tagName === 'generatoritem') where[e.getAttribute('id')] = { ti: t.idx + 1, ci: ++n }; }); });
    pending.forEach(piece => kids(piece, 'link').forEach(link => {
      const w = where[(kid(link, 'linkclipref') || {}).textContent];
      if (w) { setText(link, 'trackindex', w.ti); setText(link, 'clipindex', w.ci); }
    }));

    reattachDefs(media, defs);

    // Optional: wrap each track in its own nest (tidy timeline). Camera
    // switching then happens on the outer slices, and each camera's grade
    // sits once per outer slice instead of on every piece inside.
    if (plan.nestTracks || (plan.nestOnly && plan.nestOnly.length)) nestEachTrack(doc, seq, fps, plan, stats, rm.map(num(seq, 'duration', 0)));

    // Bleep tone on its own new audio track, one clip per muted region.
    if (plan.bleep && muteF.length) {
      const asect = kid(media, 'audio');
      const proto = asect && kids(asect, 'track')[0];
      if (asect && proto) {
        const tr = proto.cloneNode(false);
        tr.setAttribute('premiereTrackType', 'Mono');
        tr.setAttribute('totalExplodedTrackCount', '1');
        tr.setAttribute('currentExplodedTrackIndex', '0');
        const rate = kid(seq, 'rate');
        const el = (tag, text) => { const e = doc.createElement(tag); if (text != null) e.textContent = String(text); return e; };
        const fileFrames = Math.floor(plan.bleep.sec * fps);
        let n = 0;
        muteF.forEach(r => {
          if (rm.inside(r[0]) && rm.inside(r[1] - 1)) return;          // cut out anyway
          const len = Math.min(r[1] - r[0], fileFrames);
          const start = rm.map(r[0]);
          const ci = el('clipitem'); ci.setAttribute('id', 'clipitem-mc-bleep-' + (++n));
          ci.appendChild(el('masterclipid', 'masterclip-mc-bleep'));
          ci.appendChild(el('name', 'MultiCut bleep'));
          ci.appendChild(el('enabled', 'TRUE'));
          ci.appendChild(el('duration', fileFrames));
          ci.appendChild(rate.cloneNode(true));
          ci.appendChild(el('start', start)); ci.appendChild(el('end', start + len));
          ci.appendChild(el('in', 0)); ci.appendChild(el('out', len));
          const f = el('file'); f.setAttribute('id', 'file-mc-bleep');
          if (n === 1) {
            f.appendChild(el('name', plan.bleep.name));
            f.appendChild(el('pathurl', plan.bleep.pathurl));
            f.appendChild(rate.cloneNode(true));
            f.appendChild(el('duration', fileFrames));
            const m = el('media'), au = el('audio'), sc = el('samplecharacteristics');
            sc.appendChild(el('depth', 16)); sc.appendChild(el('samplerate', plan.bleep.rate));
            au.appendChild(sc); au.appendChild(el('channelcount', 1));
            m.appendChild(au); f.appendChild(m);
          }
          ci.appendChild(f);
          const st = el('sourcetrack'); st.appendChild(el('mediatype', 'audio')); st.appendChild(el('trackindex', 1));
          ci.appendChild(st);
          tr.appendChild(ci);
        });
        tr.appendChild(el('enabled', 'TRUE'));
        tr.appendChild(el('locked', 'FALSE'));
        tr.appendChild(el('outputchannelindex', 1));
        if (n) { asect.appendChild(tr); stats.bleeps = n; }
      }
    }

    // Sequence-level bits
    const dur = num(seq, 'duration', 0);
    setText(seq, 'duration', rm.map(dur));
    setText(seq, 'name', plan.name);
    setText(seq, 'uuid', uuid());
    seq.setAttribute('id', 'sequence-mc-' + Date.now());
    kids(seq, 'marker').forEach(m => {
      // a marker inside removed material moves to the cut point (rm.map
      // clamps there) instead of disappearing with the silence
      const i = num(m, 'in', -1);
      if (i >= 0) setText(m, 'in', rm.map(i));
      const o = num(m, 'out', -1);
      if (o >= 0) setText(m, 'out', rm.map(o));
    });

    stats.removedSec = rm.total / fps;
    stats.newDuration = rm.map(dur) / fps;
    return { xml: new XMLSerializer().serializeToString(doc), stats };
  }

  const DEF_TAGS = { file: 1, sequence: 1, multiclip: 1 };
  function topItems(media) {
    const out = [];
    ['video', 'audio'].forEach(k => {
      const sect = media && kid(media, k);
      if (sect) kids(sect, 'track').forEach(t => kids(t).forEach(e => {
        if (e.tagName === 'clipitem' || e.tagName === 'generatoritem') out.push(e);
      }));
    });
    return out;
  }
  function detachDefs(media) {
    const defs = {};
    topItems(media).forEach(item => kids(item).forEach(c => {
      if (!DEF_TAGS[c.tagName] || !c.firstElementChild) return;
      const key = c.tagName + '#' + c.getAttribute('id');
      if (!defs[key]) defs[key] = c;
      item.replaceChild(c.cloneNode(false), c);   // shallow: tag + id only
    }));
    return defs;
  }
  const TPS_ = 254016000000;
  function isLumetri(f) { const e = kid(f, 'effect'); const id = e && kid(e, 'effectid'); return !!id && /lumetri/i.test(id.textContent); }

  // newDur: sequence length AFTER the ripple cuts (the <duration> element
  // is only updated at the very end of transform)
  function nestEachTrack(doc, seq, fps, plan, stats, newDur) {
    const media = kid(seq, 'media');
    const dur = newDur, rate = kid(seq, 'rate'), tc = kid(seq, 'timecode');
    const tpf = TPS_ / fps;
    const vsect = kid(media, 'video'), asect = kid(media, 'audio');
    const vfmt = vsect && kid(vsect, 'format');
    const aHead = asect ? kids(asect).filter(e => e.tagName !== 'track') : [];
    const ser = new XMLSerializer();
    const stamp = Date.now();
    const el = (tag, text) => { const e = doc.createElement(tag); if (text != null) e.textContent = String(text); return e; };
    let uid = 0;
    stats.nests = 0; stats.gradesLifted = 0;
    // partial nesting: links would point into nests -> drop them everywhere
    if (!plan.nestTracks) topItems(media).forEach(ci => kids(ci, 'link').forEach(l => ci.removeChild(l)));
    ['video', 'audio'].forEach(kind => {
      const sect = kind === 'video' ? vsect : asect;
      if (!sect) return;
      kids(sect, 'track').forEach((track, idx) => {
        // nestOnly: just these tracks (effects to re-apply inside their nest)
        if (!plan.nestTracks && !(plan.nestOnly || []).includes(kind[0] + idx)) return;
        const items = kids(track).filter(e => e.tagName === 'clipitem' || e.tagName === 'generatoritem');
        if (!items.length) return;
        const id = 'sequence-mcnest-' + kind[0] + idx + '-' + stamp;
        const first = (kid(items[0], 'name') || {}).textContent || (kind === 'video' ? 'V' : 'A') + (idx + 1);
        const name = first.replace(/\.[A-Za-z0-9]{2,4}$/, '');
        // links point across tracks, which become separate nests
        items.forEach(ci => kids(ci, 'link').forEach(l => ci.removeChild(l)));
        // lift the grade off the pieces when every piece carries the same one
        let grade = [];
        if (kind === 'video' && plan.liftGrades) {
          const sigs = items.map(ci => kids(ci, 'filter').filter(isLumetri).map(f => ser.serializeToString(f)).join(''));
          if (sigs[0] && sigs.every(x => x === sigs[0])) {
            grade = kids(items[0], 'filter').filter(isLumetri).map(f => f.cloneNode(true));
            items.forEach(ci => kids(ci, 'filter').filter(isLumetri).forEach(f => ci.removeChild(f)));
            stats.gradesLifted += items.length * grade.length;
          }
        }
        // what the outer timeline shows: runs of enabled pieces (camera on)
        const runs = [];
        if (kind === 'video') {
          items.forEach(ci => {
            if ((kid(ci, 'enabled') || {}).textContent === 'FALSE') return;
            const a = num(ci, 'start', 0), b = num(ci, 'end', 0), last = runs[runs.length - 1];
            if (last && last[1] === a) last[1] = b; else runs.push([a, b]);
          });
          items.forEach(ci => setText(ci, 'enabled', 'TRUE'));   // full footage inside the nest
        } else runs.push([0, dur]);
        // the nested sequence
        const ns = el('sequence'); ns.setAttribute('id', id);
        ns.appendChild(el('uuid', uuid())); ns.appendChild(el('duration', dur));
        ns.appendChild(rate.cloneNode(true)); ns.appendChild(el('name', name));
        const m = el('media'), v = el('video'), a = el('audio');
        if (vfmt) v.appendChild(vfmt.cloneNode(true));
        aHead.forEach(h => a.appendChild(h.cloneNode(true)));
        m.appendChild(v); m.appendChild(a); ns.appendChild(m);
        if (tc) ns.appendChild(tc.cloneNode(true));
        // outer track: same attributes, slices of the nest
        const ot = track.cloneNode(false);
        runs.forEach((r, i) => {
          const ci = el('clipitem'); ci.setAttribute('id', 'clipitem-mcnest-' + stamp + '-' + (++uid));
          if (kind === 'audio') ci.setAttribute('premiereChannelType', 'mono');
          ci.appendChild(el('masterclipid', 'masterclip-' + id)); ci.appendChild(el('name', name));
          ci.appendChild(el('enabled', 'TRUE')); ci.appendChild(el('duration', dur)); ci.appendChild(rate.cloneNode(true));
          ci.appendChild(el('start', r[0])); ci.appendChild(el('end', r[1]));
          ci.appendChild(el('in', r[0])); ci.appendChild(el('out', r[1]));
          ci.appendChild(el('pproTicksIn', Math.round(r[0] * tpf))); ci.appendChild(el('pproTicksOut', Math.round(r[1] * tpf)));
          if (i === 0) ci.appendChild(ns); else { const ref = doc.createElement('sequence'); ref.setAttribute('id', id); ci.appendChild(ref); }
          if (kind === 'audio') { const st = el('sourcetrack'); st.appendChild(el('mediatype', 'audio')); st.appendChild(el('trackindex', 1)); ci.appendChild(st); }
          grade.forEach(g => ci.appendChild(g.cloneNode(true)));
          ot.appendChild(ci);
        });
        kids(track).filter(e => !/^(clipitem|generatoritem|transitionitem)$/.test(e.tagName)).forEach(e => ot.appendChild(e.cloneNode(true)));
        sect.replaceChild(ot, track);
        // the original track (with its pieces) moves inside the nest
        (kind === 'video' ? v : a).appendChild(track);
        if (kind === 'audio') { const et = el('track'); et.appendChild(el('enabled', 'TRUE')); et.appendChild(el('locked', 'FALSE')); v.appendChild(et); }
        if (!runs.length) stats.emptyTracks = (stats.emptyTracks || 0) + 1;
        stats.nests++;
      });
    });
  }

  function reattachDefs(media, defs) {
    const placed = {};
    topItems(media).forEach(item => kids(item).forEach(c => {
      if (!DEF_TAGS[c.tagName] || c.firstElementChild) return;
      const key = c.tagName + '#' + c.getAttribute('id');
      if (defs[key] && !placed[key]) { item.replaceChild(defs[key], c); placed[key] = true; }
    }));
  }

  root.MCXml = { transform };
})(typeof self !== 'undefined' ? self : this);
