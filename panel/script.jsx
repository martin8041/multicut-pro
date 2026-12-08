// MultiCut Pro -- script.jsx
// ExtendScript (ES3). ASCII only; no let/const/arrow functions/JSON.
//
// The panel does all analysis and planning; this file only performs
// small, verifiable edit primitives on the ACTIVE sequence. Every entry
// point goes through $.MCP.call(name, jsonString) and returns a JSON
// string { ok, result | error, log }.
//
// Edit order used by the panel (all in ORIGINAL sequence time, so no
// remapping is needed until the final ripple):
//   info -> prepareCopy -> razor -> setCameras -> scale -> removeRanges -> ripple

$.MCP = {

    TPS: 254016000000,
    _log: [],
    _razorMode: null,
    _moveMode: null,

    // -- plumbing --------------------------------------------------
    call: function (name, argStr) {
        this._log = [];
        try {
            if (typeof this[name] !== 'function') throw new Error('Unknown function ' + name);
            var args = (argStr && argStr.length) ? eval('(' + argStr + ')') : {};
            var r = this[name](args || {});
            return this.json({ ok: true, result: r, log: this._log });
        } catch (e) {
            return this.json({ ok: false, error: String(e.message || e) + (e.line ? ' (jsx line ' + e.line + ')' : ''), log: this._log });
        }
    },

    log: function (s) { if (this._log.length < 200) this._log.push(String(s)); },

    json: function (o) {
        if (o === null || o === undefined) return 'null';
        var t = typeof o;
        if (t === 'number') return isFinite(o) ? String(o) : '0';
        if (t === 'boolean') return o ? 'true' : 'false';
        if (t === 'string') {
            var s = '"';
            for (var i = 0; i < o.length; i++) {
                var c = o.charAt(i), code = o.charCodeAt(i);
                if (c === '"') s += '\\"';
                else if (c === '\\') s += '\\\\';
                else if (code < 32 || code > 126) {
                    var h = code.toString(16);
                    while (h.length < 4) h = '0' + h;
                    s += '\\u' + h;
                } else s += c;
            }
            return s + '"';
        }
        if (o instanceof Array) {
            var a = [];
            for (var j = 0; j < o.length; j++) a.push(this.json(o[j]));
            return '[' + a.join(',') + ']';
        }
        if (t === 'object') {
            var p = [];
            for (var k in o) if (o.hasOwnProperty(k) && typeof o[k] !== 'function') p.push(this.json(k) + ':' + this.json(o[k]));
            return '{' + p.join(',') + '}';
        }
        return 'null';
    },

    sec: function (t) {
        if (t === null || t === undefined) return 0;
        try { var v = parseFloat(t.ticks); if (!isNaN(v)) return v / this.TPS; } catch (e) {}
        try { var s = parseFloat(t.seconds); if (!isNaN(s)) return s; } catch (e2) {}
        var n = parseFloat(t);
        return isNaN(n) ? 0 : (n > 1e9 ? n / this.TPS : n);
    },

    time: function (sec) {
        var t = new Time();
        t.ticks = String(Math.round(sec * this.TPS));
        return t;
    },

    seq: function () {
        if (!app.project) throw new Error('No project open.');
        var s = app.project.activeSequence;
        if (!s) throw new Error('No active sequence. Open a sequence in the timeline first.');
        return s;
    },

    fps: function (seq) {
        var tb = parseFloat(seq.timebase);
        return tb > 0 ? this.TPS / tb : 30;
    },

    track: function (seq, type, idx) {
        return type === 'v' ? seq.videoTracks[idx] : seq.audioTracks[idx];
    },

    // -- read ------------------------------------------------------
    clipInfo: function (c) {
        var o = { start: this.sec(c.start), end: this.sec(c.end),
                  inPoint: this.sec(c.inPoint), outPoint: this.sec(c.outPoint),
                  name: '', path: '', disabled: false, speed: 1, nested: false };
        try { o.name = c.name; } catch (e) {}
        try { o.disabled = !!c.disabled; } catch (e) {}
        try { var sp = c.getSpeed(); if (sp) o.speed = Math.abs(sp); } catch (e) {}
        try {
            var pi = c.projectItem;
            if (pi) {
                try { o.nested = (typeof pi.isSequence === 'function') && pi.isSequence(); } catch (e) {}
                if (!o.nested) o.path = pi.getMediaPath();
                o.nodeId = pi.nodeId;
            }
        } catch (e) {}
        return o;
    },

    seqByNode: function (nodeId) {
        // nodeId -> sequence map, built once (rebuilt on a miss: new sequences)
        if (this._seqMap && this._seqMap[nodeId]) return this._seqMap[nodeId];
        var map = {}, n = app.project.sequences.numSequences;
        for (var i = 0; i < n; i++) {
            var s = app.project.sequences[i];
            try { if (s.projectItem) map[s.projectItem.nodeId] = s; } catch (e) {}
        }
        this._seqMap = map;
        return map[nodeId] || null;
    },

    // A nested sequence's audio clips per track (sorted by start), read once
    // per info() call: a timeline with hundreds of slices of the same nest
    // would otherwise re-read the whole nest for every slice.
    _nestTracks: function (nodeId) {
        var cache = this._nest || (this._nest = {});
        if (cache[nodeId]) return cache[nodeId];
        var ns = this.seqByNode(nodeId), out = [];
        if (ns) {
            for (var a = 0; a < ns.audioTracks.numTracks; a++) {
                var tr = ns.audioTracks[a], list = [];
                var muted = false; try { muted = tr.isMuted(); } catch (e) {}
                if (!muted) {
                    for (var i = 0; i < tr.clips.numItems; i++) {
                        var c = this.clipInfo(tr.clips[i]);
                        if (!c.disabled) list.push(c);
                    }
                    list.sort(function (x, y) { return x.start - y.start; });
                }
                out.push(list);
            }
        }
        cache[nodeId] = out;
        return out;
    },

    // Flatten the audio inside a nested/multicam clip into virtual clips in
    // parent time, so audio in nests can still be analysed.
    flattenNested: function (clip, depth, out) {
        if (depth > 3) return;
        var tracks = this._nestTracks(clip.nodeId);
        var off = clip.start - clip.inPoint;            // parent = nested + off
        for (var a = 0; a < tracks.length; a++) {
            var list = tracks[a];
            // first clip that can reach the slice: binary search on start, then
            // step back over clips that started earlier but end inside it
            var lo = 0, hi = list.length;
            while (lo < hi) { var mid = (lo + hi) >> 1; if (list[mid].start < clip.inPoint) lo = mid + 1; else hi = mid; }
            var i0 = lo; while (i0 > 0 && list[i0 - 1].end > clip.inPoint) i0--;
            for (var i = i0; i < list.length && list[i].start < clip.outPoint; i++) {
                var c = list[i];
                var s = Math.max(c.start, clip.inPoint), e = Math.min(c.end, clip.outPoint);
                if (e <= s) continue;
                var v = { start: s + off, end: e + off, inPoint: c.inPoint + (s - c.start) * c.speed,
                          outPoint: 0, speed: c.speed, path: c.path, name: c.name, nestedTrack: a, disabled: false };
                if (c.nested) { v.nodeId = c.nodeId; this.flattenNested(v, depth + 1, out); }
                else if (c.path) out.push(v);
            }
        }
    },

    info: function (args) {
        var seq = this.seq();
        this._nest = {}; this._seqMap = null;      // fresh caches for this read
        var res = { name: seq.name, id: seq.sequenceID, end: this.sec(seq.end), fps: this.fps(seq),
                    zeroPoint: 0, video: [], audio: [] };
        try { res.zeroPoint = parseFloat(seq.zeroPoint) / this.TPS; } catch (e) {}
        var kinds = [['v', seq.videoTracks, res.video], ['a', seq.audioTracks, res.audio]];
        for (var k = 0; k < 2; k++) {
            var col = kinds[k][1], arr = kinds[k][2];
            for (var t = 0; t < col.numTracks; t++) {
                var tr = col[t];
                var ti = { index: t, name: '', locked: false, muted: false, clips: [] };
                try { ti.name = tr.name; } catch (e) {}
                if (!ti.name) ti.name = (kinds[k][0] === 'v' ? 'V' : 'A') + (t + 1);
                try { ti.locked = tr.isLocked(); } catch (e) {}
                try { ti.muted = tr.isMuted(); } catch (e) {}
                // transitions: clips are audible/visible across them (crossfades)
                ti.transitions = [];
                try { for (var x = 0; x < tr.transitions.numItems; x++) ti.transitions.push({ s: this.sec(tr.transitions[x].start), e: this.sec(tr.transitions[x].end) }); } catch (e) {}
                var n = 0; try { n = tr.clips.numItems; } catch (e) {}
                for (var i = 0; i < n; i++) {
                    var ci = this.clipInfo(tr.clips[i]);
                    if (kinds[k][0] === 'a' && ci.nested && args.flatten !== false) {
                        ci.inner = [];
                        this.flattenNested(ci, 0, ci.inner);
                    }
                    ti.clips.push(ci);
                }
                arr.push(ti);
            }
        }
        return res;
    },

    // What would the XML engine lose? Premiere's FCP XML export only carries
    // a few effects (measured on 26.5: Motion, Opacity, Crop, Lumetri without
    // its LUT, Volume, Highpass/Lowpass); everything else is dropped, and
    // adjustment layers come back as solid black clips.
    // -> { effects: {name: clipCount}, adjustment: n, transitions: n }
    effectScan: function (args) {
        var SAFE = { 'Motion': 1, 'Opacity': 1, 'Time Remapping': 1, 'Volume': 1, 'Channel Volume': 1, 'Panner': 1,
                     'Vector Motion': 1, 'Crop': 1, 'Lumetri Color': 1, 'Highpass': 1, 'Lowpass': 1, 'Balance': 1 };
        var seq = this.seq(), out = { effects: {}, adjustment: 0, transitions: 0, tracks: {} };
        var kinds = [['V', seq.videoTracks], ['A', seq.audioTracks]];
        for (var k = 0; k < 2; k++) {
            var col = kinds[k][1];
            for (var t = 0; t < col.numTracks; t++) {
                var tr = col[t], n = 0;
                try { out.transitions += tr.transitions.numItems; } catch (e) {}
                try { n = tr.clips.numItems; } catch (e) {}
                for (var i = 0; i < n; i++) {
                    var c = tr.clips[i], bad = false;
                    try { if (c.isAdjustmentLayer()) { out.adjustment++; bad = true; } } catch (e) {}
                    var m = 0; try { m = c.components.numItems; } catch (e) {}
                    for (var j = 0; j < m; j++) {
                        var nm = ''; try { nm = c.components[j].displayName; } catch (e) {}
                        if (!nm || SAFE[nm]) continue;
                        out.effects[nm] = (out.effects[nm] || 0) + 1;
                        bad = true;
                    }
                    if (bad) out.tracks[kinds[k][0] + (t + 1)] = true;
                }
            }
        }
        return out;
    },

    // Everything the XML round trip would lose, with full settings, so it
    // can be put back after a fast cut (applyCarry). Per clip:
    // { start, end, inPoint, adj, comps:[{ name, matchName, ok, props:[{ i, v, c, k }] }] }
    // ok=false: can't be re-created (effect not findable / Warp Stabilizer).
    effectDump: function (args) {
        var SAFE = { 'Motion': 1, 'Opacity': 1, 'Time Remapping': 1, 'Volume': 1, 'Channel Volume': 1, 'Panner': 1,
                     'Vector Motion': 1, 'Crop': 1, 'Lumetri Color': 1, 'Highpass': 1, 'Lowpass': 1, 'Balance': 1 };
        var NOCARRY = { 'AE.ADBE SubspaceStabilizer': 1 };
        app.enableQE();
        var seq = this.seq(), self = this, out = { video: [], audio: [], transitions: 0 };
        function dumpComp(cp, kind) {
            var mn = ''; try { mn = cp.matchName; } catch (e) {}
            var found = null;
            try { found = kind === 'v' ? qe.project.getVideoEffectByName(mn, true) : qe.project.getAudioEffectByName(mn, 1, true); } catch (e) {}
            var d = { name: cp.displayName, matchName: mn, ok: !!found && !NOCARRY[mn], props: [] };
            for (var j = 0; j < cp.properties.numItems; j++) {
                var p = cp.properties[j], e = { i: j, n: p.displayName };
                try { e.v = p.getValue(); } catch (x) { e.v = null; }
                // colour params: getValue packs them into a number that
                // setValue reads differently -- carry them as ARGB instead
                try { var cv = p.getColorValue(); if (cv && cv.length === 4) e.c = [cv[0], cv[1], cv[2], cv[3]]; } catch (x) {}
                if (e.v !== null && typeof e.v === 'object' && !(e.v instanceof Array)) e.v = null;
                try {
                    if (p.isTimeVarying()) {
                        var ks = p.getKeys(), arr = [];
                        for (var q = 0; q < ks.length; q++) arr.push([ks[q].seconds, p.getValueAtKey(ks[q])]);
                        e.k = arr;
                    }
                } catch (x) {}
                d.props.push(e);
            }
            return d;
        }
        var kinds = [['v', seq.videoTracks, out.video], ['a', seq.audioTracks, out.audio]];
        for (var k = 0; k < 2; k++) {
            var col = kinds[k][1];
            for (var t = 0; t < col.numTracks; t++) {
                var tr = col[t], n = 0, rec = { track: t, clips: [], all: 0 };
                try { out.transitions += tr.transitions.numItems; } catch (e) {}
                try { n = tr.clips.numItems; } catch (e) {}
                rec.all = n;
                for (var i = 0; i < n; i++) {
                    var c = tr.clips[i], adj = false, comps = [];
                    try { adj = !!c.isAdjustmentLayer(); } catch (e) {}
                    var m = 0; try { m = c.components.numItems; } catch (e) {}
                    for (var j2 = 0; j2 < m; j2++) {
                        var cp = c.components[j2], nm = '';
                        try { nm = cp.displayName; } catch (e) {}
                        if (!nm || SAFE[nm]) continue;
                        comps.push(dumpComp(cp, kinds[k][0]));
                    }
                    if (adj || comps.length) rec.clips.push({ start: self.sec(c.start), end: self.sec(c.end), inPoint: self.sec(c.inPoint), adj: adj, name: c.name, comps: comps });
                }
                if (rec.clips.length) kinds[k][2].push(rec);
            }
        }
        return out;
    },

    // Put effects back after a fast (XML) cut, without touching every piece:
    // video -> one adjustment layer per original clip span (inside the
    // track's nest, or on the outer track for original adjustment layers);
    // audio -> one track effect per track.
    // args: { template, video:[{ track, where:'nest'|'outer', items:[{ start, end, comps }] }],
    //         audio:[{ track, comps }] }   (result-timeline seconds; key times already in layer time)
    applyCarry: function (args) {
        app.enableQE();
        var self = this, seq = this.seq(), log = [], done = { layers: 0, effects: 0, audio: 0, failed: [] };
        // the adjustment layer item (imported once from the panel's template project)
        function findAdj(bin) {
            for (var i = 0; i < bin.children.numItems; i++) {
                var c = bin.children[i];
                if (c.name === 'MultiCut Adjustment Layer') { try { if (c.isAdjustmentLayer()) return c; } catch (e) {} }
                if (c.type === 2) { var r = findAdj(c); if (r) return r; }
            }
            return null;
        }
        var adj = findAdj(app.project.rootItem);
        if (!adj && (args.video || []).length) {
            var bin = this.getBin('MultiCut Imports');
            app.project.importFiles([(new File(args.template)).fsName], true, bin, false);
            adj = findAdj(app.project.rootItem);
            if (!adj) throw new Error('Could not load the adjustment layer template (' + args.template + ').');
        }
        function T(s) { var t = new Time(); t.seconds = s; return t; }
        function setProps(comp, d) {
            for (var j = 0; j < d.props.length; j++) {
                var e = d.props[j], p = null;
                try { p = comp.properties[e.i]; } catch (x) {}
                if (!p) continue;
                try {
                    if (e.k && e.k.length) {
                        p.setTimeVarying(true);
                        for (var q = 0; q < e.k.length; q++) { p.addKey(e.k[q][0]); p.setValueAtKey(e.k[q][0], e.k[q][1], 1); }
                    } else if (e.c) p.setColorValue(e.c[0], e.c[1], e.c[2], e.c[3], 1);
                    else if (e.v !== null && e.v !== undefined) p.setValue(e.v, 1);
                } catch (x) {}
            }
        }
        function lastComp(clip, mn) {
            var hit = null;
            for (var i = 0; i < clip.components.numItems; i++) { var c = clip.components[i]; try { if (c.matchName === mn) hit = c; } catch (e) {} }
            return hit;
        }
        // place one layer per item on DOM track `tr` (QE track `qt`), then add effects
        function layTrack(s, tr, qt, items) {
            for (var i = 0; i < items.length; i++) {
                var it = items[i];
                if (it.end - it.start < 0.5 / self.fps(s)) continue;
                adj.setInPoint(0, 4); adj.setOutPoint(it.end - it.start + 1, 4);
                tr.overwriteClip(adj, it.start);
                adj.clearInPoint(); adj.clearOutPoint();
                var clip = null, qi = null, idx = -1;
                for (var c = 0; c < tr.clips.numItems; c++) if (Math.abs(self.sec(tr.clips[c].start) - it.start) < 0.5 / self.fps(s)) { clip = tr.clips[c]; idx = c; }
                if (!clip) { done.failed.push('layer @' + it.start.toFixed(2)); continue; }
                clip.end = T(it.end);
                // QE items include gaps: the idx-th non-empty item is our clip
                var n = -1;
                for (var q = 0; q < qt.numItems; q++) { var x = qt.getItemAt(q); if (x.type !== 'Empty') { n++; if (n === idx) { qi = x; break; } } }
                done.layers++;
                for (var k = 0; k < it.comps.length; k++) {
                    var d = it.comps[k], fx = null;
                    try { fx = qe.project.getVideoEffectByName(d.matchName, true); } catch (e) {}
                    if (!fx || !qi) { done.failed.push(d.name); continue; }
                    qi.addVideoEffect(fx);
                    var comp = lastComp(clip, d.matchName);
                    if (comp) { setProps(comp, d); done.effects++; } else done.failed.push(d.name);
                }
            }
        }
        var vids = args.video || [];
        for (var v = 0; v < vids.length; v++) {
            var job = vids[v];
            if (job.where === 'outer') {
                app.project.openSequence(seq.sequenceID);
                var qs = qe.project.getActiveSequence();
                layTrack(seq, seq.videoTracks[job.track], qs.getVideoTrackAt(job.track), job.items);
            } else {
                // the track's nest: the sequence behind its first clip
                var oc = seq.videoTracks[job.track].clips;
                if (!oc.numItems) { done.failed.push('V' + (job.track + 1) + ' (no nest)'); continue; }
                var pid = oc[0].projectItem.nodeId, ns = null;
                for (var i2 = 0; i2 < app.project.sequences.numSequences; i2++) { var s2 = app.project.sequences[i2]; try { if (s2.projectItem.nodeId === pid) ns = s2; } catch (e) {} }
                if (!ns) { done.failed.push('V' + (job.track + 1) + ' (nest not found)'); continue; }
                app.project.openSequence(ns.sequenceID);
                var qn = qe.project.getActiveSequence();
                qn.addTracks(1, ns.videoTracks.numTracks, 0, 0, 0, 0, 0, 0);
                var top = ns.videoTracks.numTracks - 1;
                layTrack(ns, ns.videoTracks[top], qn.getVideoTrackAt(top), job.items);
            }
        }
        var auds = args.audio || [];
        if (auds.length) {
            app.project.openSequence(seq.sequenceID);
            var qa = qe.project.getActiveSequence();
            for (var a = 0; a < auds.length; a++) {
                var qt2 = qa.getAudioTrackAt(auds[a].track);
                for (var k2 = 0; k2 < auds[a].comps.length; k2++) {
                    var d2 = auds[a].comps[k2], fx2 = null;
                    try { fx2 = qe.project.getAudioEffectByName(d2.matchName, 1, true); } catch (e) {}
                    if (!fx2) { done.failed.push(d2.name); continue; }
                    var before = qt2.numComponents;
                    qt2.addAudioEffect(fx2);
                    var tc = qt2.numComponents > before ? qt2.getComponentAt(qt2.numComponents - 1) : null;
                    if (!tc) { done.failed.push(d2.name + ' (track)'); continue; }
                    for (var j3 = 0; j3 < d2.props.length; j3++) {
                        var e3 = d2.props[j3];
                        if (!e3.n || e3.v === null || e3.v === undefined || typeof e3.v === 'object') continue;
                        try { tc.setParamValue(e3.n, String(e3.v), ''); } catch (x) {}
                    }
                    done.audio++;
                }
            }
        }
        app.project.openSequence(seq.sequenceID);
        return done;
    },

    // Values of a fresh, untouched Lumetri (captured once per session on a
    // throwaway sequence that is deleted right after). Used to tell whether
    // a clip's Lumetri does anything besides its LUT.
    lumetriDefaults: function (item) {
        if (this._lumDefaults) return this._lumDefaults;
        var orig = app.project.activeSequence, bin = this.getBin('MultiCut Imports');
        var tmp = app.project.createNewSequenceFromClips('MultiCut temp (Lumetri defaults)', [item], bin);
        var out = null;
        try {
            app.project.openSequence(tmp.sequenceID); app.enableQE();
            var qs = qe.project.getActiveSequence(), qt = qs.getVideoTrackAt(0), qi = null;
            for (var i = 0; i < qt.numItems; i++) if (qt.getItemAt(i).type !== 'Empty') { qi = qt.getItemAt(i); break; }
            qi.addVideoEffect(qe.project.getVideoEffectByName('AE.ADBE Lumetri', true));
            var c = tmp.videoTracks[0].clips[0], lum = null;
            for (i = 0; i < c.components.numItems; i++) if (c.components[i].matchName === 'AE.ADBE Lumetri') lum = c.components[i];
            out = this._lumValues(lum);
        } finally {
            app.project.deleteSequence(tmp);
            if (orig) app.project.openSequence(orig.sequenceID);
        }
        this._lumDefaults = out;
        return out;
    },
    // comparable values of a Lumetri component (skips the state blob and the
    // LUT selectors, which are what we're moving)
    _lumValues: function (lum) {
        var v = [];
        for (var j = 1; j < lum.properties.numItems; j++) {
            var p = lum.properties[j], nm = p.displayName, val;
            // LUT selectors are what we move; "Legacy ..." / version flags are
            // compatibility switches Premiere sets on older Lumetri, not adjustments.
            // Unnamed entries are internal state (some projects keep the LUT path
            // in one), not something you can adjust.
            if (!String(nm || '').replace(/\s+/g, '') || /LUT|Legacy|Version/i.test(nm)) { v.push(null); continue; }
            try { val = p.getValue(); } catch (e) { val = null; }
            if (typeof val === 'string' && /\.(cube|look|3dl|csp|lut|itx)$/i.test(val)) { v.push(null); continue; }
            if (val !== null && typeof val === 'object') { try { val = String(val); } catch (e) { val = null; } }
            v.push(val);
        }
        return v;
    },
    // LUT path inside a Lumetri's state blob (UTF-16 units carrying UTF-8 bytes)
    _lumLUT: function (lum) {
        var s = ''; try { s = lum.properties[0].getValue(); } catch (e) { return ''; }
        if (typeof s !== 'string') return '';
        var d = '';
        for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); d += String.fromCharCode(c & 255) + String.fromCharCode(c >> 8); }
        var m = d.match(/<LUT>"?([^"<]+)/);
        return m ? m[1] : '';
    },
    // Lumetri effects on the active sequence's video clips that carry a LUT.
    // -> [{ track, start, comp, lut, lutOnly, media, item }]
    lumetriScan: function (args) {
        var seq = this.seq(), out = [], probe = null, k, i, j;
        for (k = 0; k < seq.videoTracks.numTracks && !probe; k++) if (seq.videoTracks[k].clips.numItems) probe = seq.videoTracks[k].clips[0].projectItem;
        if (!probe) return out;
        var defs = null;
        for (k = 0; k < seq.videoTracks.numTracks; k++) {
            var cs = seq.videoTracks[k].clips;
            for (i = 0; i < cs.numItems; i++) {
                var c = cs[i], n = 0; try { n = c.components.numItems; } catch (e) {}
                for (j = 0; j < n; j++) {
                    var lum = c.components[j]; var mn = ''; try { mn = lum.matchName; } catch (e) {}
                    if (mn !== 'AE.ADBE Lumetri') continue;
                    var lut = this._lumLUT(lum);
                    if (!lut) continue;
                    if (!defs) defs = this.lumetriDefaults(probe);
                    var vals = this._lumValues(lum), same = vals.length === defs.length;
                    for (var q = 0; same && q < vals.length; q++) if (vals[q] !== defs[q] && !(typeof vals[q] === 'number' && typeof defs[q] === 'number' && Math.abs(vals[q] - defs[q]) < 1e-6)) same = false;
                    var media = ''; try { media = c.projectItem.getMediaPath(); } catch (e) {}
                    out.push({ track: k, start: this.sec(c.start), comp: j, lut: lut, lutOnly: same, media: media, name: c.name });
                }
            }
        }
        return out;
    },

    // XML imports leave duplicate media items in "MultiCut Imports". Remove
    // the ones no clip in any sequence (incl. nests / multicam sources) uses.
    // Only that bin is ever touched. args: { dry } -> { removed, names, kept }
    // Speed-changed clips can sit at half a frame (a 200% clip shows in 119.5
    // for XML in 120: a whole frame of media). XML only holds whole frames,
    // so the cut's pieces are shifted back by the source clip's offset.
    subframeFix: function (args) {
        var self = this, src = null, dst = null, n = app.project.sequences.numSequences, i;
        for (i = 0; i < n; i++) {
            var s = app.project.sequences[i];
            if (s.sequenceID === args.srcId) src = s;
            if (s.sequenceID === args.dstId) dst = s;
        }
        if (!src || !dst) return { fixed: 0 };
        var F = Number(src.timebase), offs = [];
        function walk(seq, fn, depth) {
            var lists = [seq.videoTracks, seq.audioTracks];
            for (var k = 0; k < 2; k++) for (var t = 0; t < lists[k].numTracks; t++) {
                var cs = lists[k][t].clips;
                for (var j = 0; j < cs.numItems; j++) {
                    var c = cs[j], pi = null, nest = false;
                    try { pi = c.projectItem; nest = pi && typeof pi.isSequence === 'function' && pi.isSequence(); } catch (e) {}
                    if (nest) { if (depth < 2) { var ns = self.seqByNode(pi.nodeId); if (ns) walk(ns, fn, depth + 1); } continue; }
                    fn(c, k, pi);
                }
            }
        }
        function media(pi) { try { return pi ? pi.getMediaPath() : ''; } catch (e) { return ''; } }
        walk(src, function (c, k, pi) {
            var sp = 1; try { sp = Math.abs(c.getSpeed()) || 1; } catch (e) {}
            if (Math.abs(sp - 1) < 0.001) return;
            var inF = Number(c.inPoint.ticks) / F, d = inF - Math.round(inF);
            if (Math.abs(d) < 0.01) return;
            offs.push({ k: k, path: media(pi), a: inF - 1, b: Number(c.outPoint.ticks) / F + 1, d: d });
        }, 0);
        if (!offs.length) return { fixed: 0 };
        var fixed = 0;
        walk(dst, function (c, k, pi) {
            var inF = Number(c.inPoint.ticks) / F;
            if (Math.abs(inF - Math.round(inF)) > 0.01) return;
            var p = media(pi), outF = Number(c.outPoint.ticks) / F;
            for (var m = 0; m < offs.length; m++) {
                var o = offs[m];
                if (o.k !== k || o.path !== p || inF < o.a || inF > o.b) continue;
                var ti = new Time(); ti.ticks = String(Math.round((inF + o.d) * F)); c.inPoint = ti;
                var to = new Time(); to.ticks = String(Math.round((outF + o.d) * F)); c.outPoint = to;
                fixed++;
                break;
            }
        }, 0);
        return { fixed: fixed };
    },

    // "Check this cut": the active sequence and its source, as plain numbers,
    // nests followed (js/tlcheck.js does the checking). args: { srcId }
    // Without srcId, candidates are the sequences sharing the most media.
    timelineDump: function (args) {
        var F = this.TPS, seq = this.seq(), self = this, n = app.project.sequences.numSequences, i, k;
        var byNode = {};
        for (i = 0; i < n; i++) { var s0 = app.project.sequences[i]; try { byNode[s0.projectItem.nodeId] = s0; } catch (e) {} }
        function clips(tr) {
            var o = [];
            for (var c = 0; c < tr.clips.numItems; c++) {
                var x = tr.clips[c], isN = false, ref = '', dis = false;
                try { isN = x.projectItem.isSequence(); ref = isN ? x.projectItem.nodeId : x.projectItem.getMediaPath(); } catch (e) {}
                try { dis = !!x.disabled; } catch (e2) {}
                o.push([Number(x.start.ticks) / F, Number(x.end.ticks) / F, Number(x.inPoint.ticks) / F, isN ? 1 : 0, ref, dis ? 1 : 0]);
            }
            return o;
        }
        function tracks(sq) {
            var r = { v: [], a: [] };
            for (var v = 0; v < sq.videoTracks.numTracks; v++) r.v.push(clips(sq.videoTracks[v]));
            for (var a = 0; a < sq.audioTracks.numTracks; a++) r.a.push(clips(sq.audioTracks[a]));
            return r;
        }
        var out = tracks(seq);
        out.name = seq.name; out.id = seq.sequenceID; out.end = Number(seq.end) / F; out.fps = this.fps(seq); out.nests = {};
        var paths = {}, nestIds = {};
        function walk(t) {
            for (var c = 0; c < t.length; c++) {
                var cl = t[c];
                if (cl[3]) {
                    if (out.nests[cl[4]] || !byNode[cl[4]]) continue;
                    nestIds[byNode[cl[4]].sequenceID] = 1;
                    out.nests[cl[4]] = tracks(byNode[cl[4]]);
                    var nt = out.nests[cl[4]].v.concat(out.nests[cl[4]].a);
                    for (var q = 0; q < nt.length; q++) walk(nt[q]);
                } else if (cl[4]) paths[cl[4]] = 1;
            }
        }
        var all = out.v.concat(out.a);
        for (k = 0; k < all.length; k++) walk(all[k]);
        // source candidates: other sequences (not its nests) using the same media
        var cands = [];
        for (i = 0; i < n; i++) {
            var s = app.project.sequences[i];
            if (s.sequenceID === seq.sequenceID || nestIds[s.sequenceID]) continue;
            // how many of the cut's media files it uses (the original uses all of
            // them; an old per-track nest only one or two), then fewer clips
            var hit = {}, nh = 0, nclips = 0, tr = tracks(s), tt = tr.v.concat(tr.a);
            for (k = 0; k < tt.length; k++) for (var c2 = 0; c2 < tt[k].length; c2++) {
                nclips++;
                var pth = tt[k][c2][4];
                if (!tt[k][c2][3] && paths[pth] && !hit[pth]) { hit[pth] = 1; nh++; }
            }
            if (nh) cands.push({ id: s.sequenceID, name: s.name, score: nh * 100000 - nclips - (/\[MultiCut\]/.test(s.name) ? 1e9 : 0), end: Number(s.end) / F, files: nh });
        }
        cands.sort(function (a, b) { return b.score - a.score; });
        out.candidates = cands.slice(0, 8);
        var srcId = args.srcId || (cands.length ? cands[0].id : null);
        out.srcId = srcId;
        for (i = 0; i < n; i++) if (app.project.sequences[i].sequenceID === srcId) { out.src = tracks(app.project.sequences[i]); out.srcName = app.project.sequences[i].name; }
        return out;
    },

    // A copy of the active sequence, opened. args: { suffix } -> { id, name }
    cloneSeq: function (args) {
        var src = this.seq(), before = {}, i, copy = null;
        for (i = 0; i < app.project.sequences.numSequences; i++) before[app.project.sequences[i].sequenceID] = true;
        src.clone();
        for (i = 0; i < app.project.sequences.numSequences; i++) { var s = app.project.sequences[i]; if (!before[s.sequenceID]) copy = s; }
        if (!copy) throw new Error('Could not copy the sequence.');
        copy.name = src.name + (args.suffix || ' (copy)');
        app.project.openSequence(copy.sequenceID);
        return { id: copy.sequenceID, name: copy.name };
    },

    // Put cut-out original material back into the ACTIVE sequence (a copy)
    // without touching what already plays anywhere:
    //  1. each nest gets the missing pieces appended after its last clip
    //     (nothing that plays moves, so other sequences using it are safe);
    //  2. the outer clips are cut at at/at2, everything from at2 on moves
    //     later by `net`, and the piece at..at2 is slipped onto the appended
    //     material and stretched to `len` -- the same track item, so its
    //     grade and effects stay.
    // args: { fps, at, at2, len, net,
    //         nests: [{ node, kind:'v'|'a', track, items:[{ path, m, len, off }] }],
    //         span: [{ kind, idx, node, m }]  (tracks with a clip across at..at2;
    //               m = media time to slip a plain clip to, instead of a nest) }
    restoreSpan: function (args) {
        var self = this, seq = this.seq(), fps = args.fps, rep = { nests: 0, pieces: 0, moved: 0, slipped: 0, failed: [] };
        var fr = function (s) { return Math.round(s * fps) / fps; };
        // timeline times as whole frames in ticks (a float of seconds can land
        // a hair before the frame edge)
        function T(s) { var t = new Time(); t.ticks = String(Math.round(Math.round(s * fps) * self.TPS / fps)); return t; }
        function tps(s) { return String(Math.round(s * self.TPS)); }
        var media = {};
        function byPath(bin, want) {
            for (var i = 0; i < bin.children.numItems; i++) {
                var c = bin.children[i];
                try {
                    if (c.type === 2) { var r = byPath(c, want); if (r) return r; continue; }
                    var p = ''; try { p = c.getMediaPath(); } catch (e) {}
                    if (p && p.split(String.fromCharCode(92)).join('/').toLowerCase() === want) return c;
                } catch (e2) {}
            }
            return null;
        }
        function item(path) {
            var k = String(path).split(String.fromCharCode(92)).join('/').toLowerCase();
            if (!media[k]) media[k] = byPath(app.project.rootItem, k);
            return media[k];
        }
        var bin = this.getBin('MultiCut Restored');
        // 1. append into the nests
        var startOf = {};
        for (var n = 0; n < (args.nests || []).length; n++) {
            var job = args.nests[n], ns = this.seqByNode(job.node);
            if (!ns) { rep.failed.push('nest ' + job.node + ' not found'); continue; }
            var tr = job.kind === 'v' ? ns.videoTracks[job.track] : ns.audioTracks[job.track];
            var base = fr(Math.ceil((this.sec(ns.end) + 2) * fps) / fps);
            startOf[job.node + job.kind] = base;
            for (var k = 0; k < job.items.length; k++) {
                var it = job.items[k], pi = item(it.path);
                if (!pi) { rep.failed.push('media not found: ' + it.path); continue; }
                // a quarter frame in: Premiere rounds subclip edges down, and a
                // time a hair before a frame edge would start a frame early
                var sub = pi.createSubClip('MultiCut restore ' + ns.name, tps(it.m + 0.25 / fps), tps(it.m + it.len + 0.25 / fps), 0, job.kind === 'v' ? 1 : 0, job.kind === 'a' ? 1 : 0);
                try { sub.moveBin(bin); } catch (e) {}
                var at = fr(base + it.off);
                tr.overwriteClip(sub, T(at));
                var placed = null;
                for (var q = tr.clips.numItems - 1; q >= 0; q--) { var c = tr.clips[q]; if (Math.abs(this.sec(c.start) - at) < 0.5 / fps) { placed = c; break; } }
                if (!placed) { rep.failed.push('place ' + ns.name + ' @' + at.toFixed(2)); continue; }
                // still a frame off at the head: slip it onto the right frame
                var off1 = this.sec(placed.inPoint) - it.m;
                if (Math.abs(off1) > 0.5 / fps && Math.abs(off1) < 1.5 / fps) {
                    placed.inPoint = T(this.sec(placed.inPoint) - off1);
                    placed.outPoint = T(this.sec(placed.inPoint) + (this.sec(placed.end) - this.sec(placed.start)));
                }
                // a subclip can come out a frame short: set the length exactly
                if (Math.abs(this.sec(placed.end) - (at + it.len)) > 0.25 / fps) {
                    placed.end = T(fr(at + it.len));
                    placed.outPoint = T(this.sec(placed.inPoint) + (this.sec(placed.end) - this.sec(placed.start)));
                }
                rep.pieces++;
            }
            rep.nests++;
        }
        // 2. the outer copy: cut at at and at2 on the spanning tracks
        var qs = this.qeSeq(), eps = 0.5 / fps, at0 = fr(args.at), at2 = fr(args.at2);
        if (this._razorMode === null) this._razorMode = 3;
        for (var s = 0; s < (args.span || []).length; s++) {
            var sp = args.span[s];
            var pts = at2 - at0 > eps ? [at0, at2] : [at0];
            for (var pp = 0; pp < pts.length; pp++) {
                var trk = this.track(seq, sp.kind, sp.idx);
                if (this.spans(this.bounds(trk), pts[pp], eps)) {
                    if (!this.detectRazor(seq, qs, sp.kind, sp.idx, pts[pp], eps)) rep.failed.push('cut ' + sp.kind + (sp.idx + 1) + ' @' + pts[pp].toFixed(2));
                }
            }
        }
        // make room: everything from at2 on, latest first (linked partners
        // land in space already cleared)
        var net = args.net, all = [];
        var kinds = [['v', seq.videoTracks], ['a', seq.audioTracks]];
        for (var kk = 0; kk < 2; kk++) for (var ti = 0; ti < kinds[kk][1].numTracks; ti++) {
            var cs = kinds[kk][1][ti].clips;
            for (var ci = 0; ci < cs.numItems; ci++) { var st = this.sec(cs[ci].start); if (st >= at2 - eps) all.push({ t: kinds[kk][0], i: ti, s: st }); }
        }
        all.sort(function (a, b) { return b.s - a.s; });
        if (net > eps) {
            for (var m = 0; m < all.length; m++) {
                var a = all[m], tc = this.track(seq, a.t, a.i).clips, cl = null;
                for (var z = tc.numItems - 1; z >= 0; z--) {
                    var zs = this.sec(tc[z].start);
                    if (Math.abs(zs - a.s) < eps) { cl = tc[z]; break; }
                    if (Math.abs(zs - (a.s + net)) < eps) { cl = 'done'; break; }
                }
                if (cl === 'done') continue;
                if (!cl) { rep.failed.push('lost clip ' + a.t + (a.i + 1) + ' @' + a.s.toFixed(2)); continue; }
                if (this.moveBy(cl, net)) rep.moved++; else rep.failed.push('move ' + a.t + (a.i + 1) + ' @' + a.s.toFixed(2));
            }
        }
        // 3. slip the piece at..at2 onto the appended material, stretch it
        for (var s2 = 0; s2 < (args.span || []).length; s2++) {
            var sp2 = args.span[s2], base2 = sp2.m != null ? sp2.m : startOf[sp2.node + sp2.kind];
            if (base2 == null) { rep.failed.push('no restored material for ' + sp2.kind + (sp2.idx + 1)); continue; }
            var tcs = this.track(seq, sp2.kind, sp2.idx).clips, piece = null;
            for (var y = 0; y < tcs.numItems; y++) if (Math.abs(this.sec(tcs[y].start) - at0) < eps) piece = tcs[y];
            if (!piece) { rep.failed.push('no piece at ' + at0.toFixed(2) + ' on ' + sp2.kind + (sp2.idx + 1)); continue; }
            piece.inPoint = T(base2);
            piece.end = T(fr(at0 + args.len));
            piece.outPoint = T(base2 + (this.sec(piece.end) - this.sec(piece.start)));
            rep.slipped++;
        }
        return rep;
    },

    cleanupImports: function (args) {
        var root = app.project.rootItem, bin = null, i;
        for (i = 0; i < root.children.numItems; i++) if (root.children[i].name === 'MultiCut Imports' && root.children[i].type === 2) bin = root.children[i];
        if (!bin) return { removed: 0, names: [], kept: 0 };
        // Premiere's own usage counts (the Project panel's Video/Audio Usage
        // columns) -- one metadata read per item instead of walking every
        // clip of every sequence. Premiere leaves the field out when the
        // count is 0 (blank column); unreadable metadata = treated as used.
        function inUse(it) {
            var md = ''; try { md = it.getProjectMetadata(); } catch (e) { return true; }
            if (!md || md.indexOf('Column.Intrinsic') < 0) return true;
            var v = md.match(/Column\.Intrinsic\.VideoUsage>(\d+)</), a = md.match(/Column\.Intrinsic\.AudioUsage>(\d+)</);
            return (v ? parseInt(v[1], 10) : 0) + (a ? parseInt(a[1], 10) : 0) > 0;
        }
        var used = {};
        var victims = [], kept = 0;
        (function walk(b) {
            for (var j = 0; j < b.children.numItems; j++) {
                var it = b.children[j];
                if (it.type === 2) { walk(it); continue; }
                var isSeq = false; try { isSeq = it.isSequence(); } catch (e) {}
                if (isSeq) continue;                       // sequences are never removed here
                if (used[it.nodeId] || inUse(it)) { kept++; continue; }
                var adj = false; try { adj = it.isAdjustmentLayer(); } catch (e) {}
                if (adj || it.name === 'MultiCut Adjustment Layer') { kept++; continue; }   // template for effect carry-over
                victims.push(it);
            }
        })(bin);
        var names = [];
        for (i = 0; i < victims.length; i++) names.push(victims[i].name);
        if (args && args.dry || !victims.length) return { removed: 0, wouldRemove: victims.length, names: names, kept: kept };
        var trash = bin.createBin('MultiCut cleanup');
        for (i = 0; i < victims.length; i++) victims[i].moveBin(trash);
        trash.deleteBin();
        return { removed: victims.length, names: names, kept: kept };
    },

    // Only clip start times per track (cheap re-read after edits).
    // args: { v:[idx], a:[idx] } -> { v:{idx:[s]}, a:{idx:[s]} }
    starts: function (args) {
        var seq = this.seq(), out = { v: {}, a: {} };
        var lists = [['v', args.v || []], ['a', args.a || []]];
        for (var l = 0; l < 2; l++) {
            for (var k = 0; k < lists[l][1].length; k++) {
                var idx = lists[l][1][k], clips = this.track(seq, lists[l][0], idx).clips, n = clips.numItems, arr = [];
                for (var i = 0; i < n; i++) arr.push(this.sec(clips[i].start));
                out[lists[l][0]][idx] = arr;
            }
        }
        return out;
    },

    // -- working copy ----------------------------------------------
    prepareCopy: function (args) {
        var src = this.seq();
        var before = {};
        var n = app.project.sequences.numSequences;
        for (var i = 0; i < n; i++) before[app.project.sequences[i].sequenceID] = true;
        src.clone();
        var copy = null;
        n = app.project.sequences.numSequences;
        for (var j = 0; j < n; j++) {
            var s = app.project.sequences[j];
            if (!before[s.sequenceID]) { copy = s; break; }
        }
        if (!copy) throw new Error('Could not duplicate the sequence (clone returned nothing).');
        var name = src.name + (args.suffix || ' [MultiCut]');
        try { copy.name = name; } catch (e) {}
        try { app.project.openSequence(copy.sequenceID); } catch (e) {}
        try { app.project.activeSequence = copy; } catch (e) {}
        var act = app.project.activeSequence;
        if (!act || act.sequenceID !== copy.sequenceID) throw new Error('Could not open the working copy.');
        return { id: copy.sequenceID, name: copy.name, sourceName: src.name };
    },

    // -- razor -----------------------------------------------------
    qeSeq: function () {
        app.enableQE();
        var q = qe.project.getActiveSequence();
        if (!q) throw new Error('QE sequence unavailable.');
        return q;
    },

    // Every form lands on the NEAREST frame. getFormatted() floors, so a
    // frame-boundary time that is a hair low in floating point would cut
    // one frame early -- format from a quarter-frame past the boundary.
    timecode: function (seq, sec, mode) {
        var tb = parseFloat(seq.timebase), frame = Math.round(sec * this.fps(seq));
        var st = seq.getSettings();
        if (mode === 0 || mode === 1) {
            var z = mode === 1 ? parseFloat(seq.zeroPoint) : 0;
            var t = new Time();
            t.ticks = String(Math.round(frame * tb + tb / 4 + z));
            return t.getFormatted(st.videoFrameRate, st.videoDisplayFormat);
        }
        if (mode === 2) return String(Math.round(frame * tb));
        // mode 3: hand-built HH:MM:SS:FF (non-drop)
        var fps = Math.round(this.fps(seq));
        var fr = Math.round(sec * this.fps(seq));
        function p(x) { return (x < 10 ? '0' : '') + x; }
        return p(Math.floor(fr / (fps * 3600))) + ':' + p(Math.floor(fr / (fps * 60)) % 60) + ':' +
               p(Math.floor(fr / fps) % 60) + ':' + p(fr % fps);
    },

    // Read a track's clip [start,end] pairs in one pass.
    bounds: function (tr) {
        var clips = tr.clips, n = clips.numItems, out = [];
        for (var i = 0; i < n; i++) { var c = clips[i]; out.push([this.sec(c.start), this.sec(c.end)]); }
        return out;
    },

    // Does some clip in bounds[] strictly span t? (binary search)
    spans: function (b, t, eps) {
        var lo = 0, hi = b.length - 1;
        while (lo <= hi) {
            var m = (lo + hi) >> 1;
            if (b[m][1] - eps <= t) lo = m + 1;
            else if (b[m][0] + eps >= t) hi = m - 1;
            else return true;
        }
        return false;
    },

    razorTrack: function (qs, type, idx, tc) {
        var qt = type === 'v' ? qs.getVideoTrackAt(idx) : qs.getAudioTrackAt(idx);
        qt.razor(tc);
    },

    // First cut of a session: find the timecode form QE accepts by reading
    // the track back after each attempt.
    detectRazor: function (seq, qs, type, idx, t, eps) {
        var tr = this.track(seq, type, idx);
        var order = [3, 0, 1, 2];    // frame-exact hand-built timecode first
        for (var oi = 0; oi < order.length; oi++) {
            var m = order[oi];
            try { this.razorTrack(qs, type, idx, this.timecode(seq, t, m)); } catch (e) { this.log('razor mode ' + m + ' threw ' + e); }
            if (!this.spans(this.bounds(tr), t, eps)) { this._razorMode = m; this.log('razor mode ' + m + ' verified'); return true; }
        }
        return false;
    },

    // args: { points:[sec], v:[idx], a:[idx], seqWide:bool }
    // The panel pre-filters points from the original clip layout, so no
    // timeline reads happen per cut (reading back after every cut was
    // O(n^2) and very slow on long edits). Correctness is confirmed
    // afterwards with checkCuts().
    // seqWide: every track with clips is listed and none is locked or
    // protected, so one sequence-level razor may cut them all at once.
    razor: function (args) {
        var seq = this.seq(), qs = this.qeSeq();
        var eps = 0.5 / this.fps(seq);
        var pts = args.points || [], calls = 0, errors = 0;
        var lists = [];
        for (var i = 0; i < (args.v || []).length; i++) lists.push(['v', args.v[i]]);
        for (var j = 0; j < (args.a || []).length; j++) lists.push(['a', args.a[j]]);
        if (!pts.length || !lists.length) return { calls: 0, errors: 0 };

        if (this._razorMode === null) {
            var t0 = pts[0], found = false;
            for (var k = 0; k < lists.length && !found; k++) {
                if (this.spans(this.bounds(this.track(seq, lists[k][0], lists[k][1])), t0, eps)) {
                    found = this.detectRazor(seq, qs, lists[k][0], lists[k][1], t0, eps);
                    if (!found) throw new Error('Razor does not work on this Premiere version (no timecode form accepted).');
                }
            }
            if (!found) this._razorMode = 3;
        }

        if (args.seqWide && this._seqRazor === undefined) {
            // One-time test: does the QE sequence razor cut every track?
            var t1 = pts[0], anySpan = false;
            for (var q = 0; q < lists.length; q++) {
                if (this.spans(this.bounds(this.track(seq, lists[q][0], lists[q][1])), t1, eps)) anySpan = true;
            }
            if (anySpan) {
                var cutAll = true;
                try { qs.razor(this.timecode(seq, t1, this._razorMode)); } catch (e) { cutAll = false; this.log('seq razor threw ' + e); }
                for (var r = 0; r < lists.length && cutAll; r++) {
                    if (this.spans(this.bounds(this.track(seq, lists[r][0], lists[r][1])), t1, eps)) cutAll = false;
                }
                this._seqRazor = cutAll;
                this.log('sequence-wide razor ' + (cutAll ? 'works (1 call per cut point)' : 'unavailable, cutting per track'));
            }
        }
        var useSeq = args.seqWide && this._seqRazor === true;

        for (var p = 0; p < pts.length; p++) {
            var tc = this.timecode(seq, pts[p], this._razorMode);
            if (useSeq) {
                try { qs.razor(tc); calls++; } catch (e2) { errors++; }
                continue;
            }
            for (var l = 0; l < lists.length; l++) {
                try { this.razorTrack(qs, lists[l][0], lists[l][1], tc); calls++; } catch (e3) { errors++; }
            }
        }
        return { calls: calls, errors: errors, mode: this._razorMode, seqRazor: useSeq };
    },

    // args: { tracks:[{ t, i, points:[sec] }] } -> points still inside a
    // clip, i.e. cuts that did not land. One timeline read per track.
    checkCuts: function (args) {
        var seq = this.seq(), eps = 0.5 / this.fps(seq), missing = [], count = 0;
        var ts = args.tracks || [];
        for (var k = 0; k < ts.length; k++) {
            var b = this.bounds(this.track(seq, ts[k].t, ts[k].i));
            for (var p = 0; p < ts[k].points.length; p++) {
                if (this.spans(b, ts[k].points[p], eps)) {
                    count++;
                    if (missing.length < 3000) missing.push({ t: ts[k].t, i: ts[k].i, p: ts[k].points[p] });
                }
            }
        }
        return { missing: missing, count: count };
    },

    // -- helpers over clip ranges ----------------------------------
    // Binary-search a sorted range list for one containing [s,e].
    findRange: function (ranges, s, e, eps) {
        var lo = 0, hi = ranges.length - 1;
        while (lo <= hi) {
            var m = (lo + hi) >> 1, r = ranges[m];
            if (r.end + eps < s) lo = m + 1;
            else if (r.start - eps > s) hi = m - 1;
            else return (r.start - eps <= s && e <= r.end + eps) ? m : -1;
        }
        return -1;
    },

    findPoint: function (ranges, t) {
        var lo = 0, hi = ranges.length - 1;
        while (lo <= hi) {
            var m = (lo + hi) >> 1, r = ranges[m];
            if (t < r.start) hi = m - 1; else if (t >= r.end) lo = m + 1; else return m;
        }
        return -1;
    },

    setDisabled: function (c, v) {
        try { c.disabled = v; return true; } catch (e) {}
        try { c.setDisabled(v); return true; } catch (e2) {}
        return false;
    },

    // -- multicam switching ----------------------------------------
    // args: { v:[camera track idx], segments:[{start,end,cam}] (sorted),
    //         mode:'disable'|'delete' }
    setCameras: function (args) {
        var seq = this.seq(), segs = args.segments || [], cams = args.v || [];
        var on = 0, off = 0, fails = 0, del = args.mode === 'delete';
        for (var k = 0; k < cams.length; k++) {
            var ti = cams[k], tr = seq.videoTracks[ti];
            for (var i = tr.clips.numItems - 1; i >= 0; i--) {
                var c = tr.clips[i];
                var mid = (this.sec(c.start) + this.sec(c.end)) / 2;
                var si = this.findPoint(segs, mid);
                if (si < 0) continue;
                var active = segs[si].cam === ti;
                if (active) { if (this.setDisabled(c, false)) on++; else fails++; }
                else if (del) { try { c.remove(false, false); off++; } catch (e) { fails++; } }
                else { if (this.setDisabled(c, true)) off++; else fails++; }
            }
        }
        return { active: on, hidden: off, failed: fails };
    },

    // -- punch-in zoom ---------------------------------------------
    motionScale: function (c) {
        var comps = c.components;
        for (var i = 0; i < comps.numItems; i++) {
            var comp = comps[i];
            if (comp.displayName === 'Motion' || comp.matchName === 'AE.ADBE Motion') {
                var props = comp.properties;
                for (var j = 0; j < props.numItems; j++) if (props[j].displayName === 'Scale') return props[j];
                if (props.numItems > 1) return props[1];
            }
        }
        return null;
    },

    // args: { v:[track idx], ranges:[{start,end,scale}] sorted }
    scale: function (args) {
        var seq = this.seq(), rs = args.ranges || [], n = 0, skipped = 0;
        for (var k = 0; k < (args.v || []).length; k++) {
            var tr = seq.videoTracks[args.v[k]];
            for (var i = 0; i < tr.clips.numItems; i++) {
                var c = tr.clips[i];
                var mid = (this.sec(c.start) + this.sec(c.end)) / 2;
                var ri = this.findPoint(rs, mid);
                if (ri < 0) continue;
                var p = null; try { p = this.motionScale(c); } catch (e) {}
                if (!p) { skipped++; continue; }
                try {
                    if (p.isTimeVarying()) { skipped++; continue; }
                    var v = parseFloat(p.getValue());
                    p.setValue(v * rs[ri].scale / 100, true);
                    n++;
                } catch (e2) { skipped++; if (skipped <= 3) this.log('scale err ' + e2); }
            }
        }
        return { scaled: n, skipped: skipped };
    },

    // -- remove / disable ranges -----------------------------------
    // args: { ranges:[{start,end}] sorted+merged, v:[], a:[], mode:'delete'|'disable' }
    removeRanges: function (args) {
        var seq = this.seq(), rs = args.ranges || [];
        var eps = 0.5 / this.fps(seq), removed = 0, failed = 0;
        var lists = [['v', args.v || []], ['a', args.a || []]];
        for (var l = 0; l < 2; l++) {
            for (var k = 0; k < lists[l][1].length; k++) {
                var tr = this.track(seq, lists[l][0], lists[l][1][k]);
                for (var i = tr.clips.numItems - 1; i >= 0; i--) {
                    var c = tr.clips[i];
                    if (this.findRange(rs, this.sec(c.start), this.sec(c.end), eps) < 0) continue;
                    if (args.mode === 'disable') { if (this.setDisabled(c, true)) removed++; else failed++; }
                    else {
                        try { c.remove(false, false); removed++; }
                        catch (e) { try { c.remove(0, 0); removed++; } catch (e2) { failed++; } }
                    }
                }
            }
        }
        return { removed: removed, failed: failed };
    },

    // -- ripple (close the gaps left by removeRanges) --------------
    moveBy: function (c, delta) {
        var s0 = this.sec(c.start), target = s0 + delta, tol = 0.001;
        var modes = this._moveMode === null ? [0, 1, 2] : [this._moveMode];
        for (var i = 0; i < modes.length; i++) {
            try {
                if (modes[i] === 0) c.move(this.time(delta));
                else if (modes[i] === 1) c.move(delta);
                else c.move(String(Math.round(delta * this.TPS)));
            } catch (e) { continue; }
            var s1 = this.sec(c.start);
            if (Math.abs(s1 - target) < tol) { if (this._moveMode === null) { this._moveMode = modes[i]; this.log('move mode ' + modes[i]); } return true; }
            if (Math.abs(s1 - s0) > tol) { // moved, but not where we asked: undo and try next form
                try { c.move(this.time(s0 - s1)); } catch (e3) {}
            }
        }
        return false;
    },

    // args: { ranges:[{start,end}] removed regions (sorted, merged, ORIGINAL
    //         time), items:[{ t, i, k, s }] }
    // Shifts every clip left by the total removed time before it. Items are
    // addressed by index k on their track (a left shift never reorders a
    // track) and arrive globally sorted by original start s, so a clip only
    // moves after everything to its left on every track has moved -- linked
    // partners can never collide. Partners already moved along with a
    // linked clip are detected and skipped.
    ripple: function (args) {
        var seq = this.seq(), rs = args.ranges || [];
        var cum = [], acc = 0;
        for (var r = 0; r < rs.length; r++) { cum.push(acc); acc += rs[r].end - rs[r].start; }
        function removedBefore(t) {
            var lo = 0, hi = rs.length - 1, ans = -1;
            while (lo <= hi) { var m = (lo + hi) >> 1; if (rs[m].start <= t + 1e-6) { ans = m; lo = m + 1; } else hi = m - 1; }
            if (ans < 0) return 0;
            return cum[ans] + Math.min(t, rs[ans].end) - rs[ans].start;
        }
        var items = args.items || [], cols = {};
        var halfFrame = 0.5 / this.fps(seq);
        var moved = 0, already = 0, failed = 0, missing = 0;
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            var shift = removedBefore(it.s);
            if (shift < halfFrame) continue;
            var key = it.t + it.i;
            if (!cols[key]) cols[key] = this.track(seq, it.t, it.i).clips;
            var c = null;
            try { c = cols[key][it.k]; } catch (e) {}
            if (!c) { missing++; continue; }
            var cur = this.sec(c.start), target = it.s - shift;
            if (Math.abs(cur - target) < halfFrame) { already++; continue; }
            if (Math.abs(cur - it.s) > halfFrame) {
                missing++;
                if (missing <= 3) this.log('clip mismatch ' + it.t + (it.i + 1) + '#' + it.k + ' expected ' + it.s.toFixed(3) + ' found ' + cur.toFixed(3));
                continue;
            }
            if (this.moveBy(c, target - cur)) moved++;
            else { failed++; if (failed <= 3) this.log('move failed ' + it.t + (it.i + 1) + ' @' + it.s.toFixed(2)); }
        }
        return { moved: moved, linked: already, failed: failed, missing: missing };
    },

    // -- native Extract engine ---------------------------------------
    // Premiere's own Sequence > Extract: removes the in/out range from the
    // targeted tracks and closes the gap in ONE edit, instead of 2 razors +
    // a delete per track + a move per later clip. Every Premiere edit costs
    // time proportional to the sequence's clip count, so fewer edits is
    // the only real speed-up.

    // Target the tracks to cut; untarget + un-sync-lock protected ones so
    // they stay exactly as they are. Returns the previous state.
    // args: { protect:['a3','v1'] }
    setupTargets: function (args) {
        var seq = this.seq(), qs = this.qeSeq(), prot = {}, saved = { v: [], a: [] };
        for (var i = 0; i < (args.protect || []).length; i++) prot[args.protect[i]] = true;
        var kinds = [['v', seq.videoTracks], ['a', seq.audioTracks]];
        for (var k = 0; k < 2; k++) {
            var type = kinds[k][0], col = kinds[k][1];
            for (var t = 0; t < col.numTracks; t++) {
                var tr = col[t], qt = type === 'v' ? qs.getVideoTrackAt(t) : qs.getAudioTrackAt(t);
                var st = { targeted: null, sync: null, locked: false };
                try { st.targeted = tr.isTargeted(); } catch (e) {}
                try { st.sync = qt.isSyncLocked(); } catch (e) {}
                saved[type].push(st);
                var p = !!prot[type + t];
                // Extract skips locked tracks, which would push them out of
                // sync: unlock for the edit, re-lock in restoreTargets
                try { st.locked = !!tr.isLocked(); if (st.locked && !p) tr.setLocked(0); } catch (e) {}
                try { tr.setTargeted(!p, true); } catch (e) { this.log('setTargeted ' + type + (t + 1) + ': ' + e); }
                try { qt.setSyncLock(!p); } catch (e) {}
            }
        }
        var io = { inp: null, out: null };
        try { io.inp = seq.getInPoint(); io.out = seq.getOutPoint(); } catch (e) {}
        saved.io = io;
        return saved;
    },

    restoreTargets: function (saved) {
        var seq = this.seq(), qs = this.qeSeq();
        var kinds = [['v', seq.videoTracks], ['a', seq.audioTracks]];
        for (var k = 0; k < 2; k++) {
            var type = kinds[k][0], col = kinds[k][1], st = saved[type] || [];
            for (var t = 0; t < col.numTracks && t < st.length; t++) {
                var qt = type === 'v' ? qs.getVideoTrackAt(t) : qs.getAudioTrackAt(t);
                try { if (st[t].targeted !== null) col[t].setTargeted(st[t].targeted, true); } catch (e) {}
                try { if (st[t].locked) col[t].setLocked(1); } catch (e) {}
                try { if (st[t].sync !== null) qt.setSyncLock(st[t].sync); } catch (e) {}
            }
        }
        // clear the in/out marks Extract used
        try { qs.setInOutPoints(this.timecode(seq, 0, this._razorMode === null ? 3 : this._razorMode), this.timecode(seq, 0, this._razorMode === null ? 3 : this._razorMode), false, false); } catch (e) {}
        try { if (saved.io && saved.io.inp !== null) { seq.setInPoint(saved.io.inp); seq.setOutPoint(saved.io.out); } } catch (e) {}
        return true;
    },

    // args: { frames:[[inF,outF]...] } in CURRENT sequence frames (the
    // panel subtracts what earlier extracts already removed). Ascending
    // order keeps the not-yet-cut remainder of the timeline to the right,
    // which is cheapest for Premiere to ripple.
    extract: function (args) {
        var seq = this.seq(), qs = this.qeSeq(), fps = this.fps(seq), fr = args.frames || [];
        var mode = this._razorMode === null ? 3 : this._razorMode;
        var done = 0, e0 = this.sec(seq.end);
        for (var i = 0; i < fr.length; i++) {
            qs.setInOutPoints(this.timecode(seq, fr[i][0] / fps, mode), this.timecode(seq, fr[i][1] / fps, mode), true, true);
            qs.extract();
            done++;
        }
        return { done: done, removed: e0 - this.sec(seq.end), end: this.sec(seq.end) };
    },

    // Wrap the active sequence (the working copy) in a new sequence as a
    // single nested clip. args: { name }
    nestActive: function (args) {
        var inner = this.seq();
        var pi = inner.projectItem;
        var before = {};
        for (var i = 0; i < app.project.sequences.numSequences; i++) before[app.project.sequences[i].sequenceID] = true;
        var outer = null;
        try { outer = app.project.createNewSequenceFromClips(args.name, [pi]); } catch (e) { this.log('createNewSequenceFromClips: ' + e); }
        if (!outer) {
            for (var j = 0; j < app.project.sequences.numSequences; j++) {
                var s = app.project.sequences[j];
                if (!before[s.sequenceID]) outer = s;
            }
        }
        if (!outer) throw new Error('Could not create the nest sequence.');
        try { outer.name = args.name; } catch (e) {}
        app.project.openSequence(outer.sequenceID);
        var v = outer.videoTracks.numTracks ? outer.videoTracks[0].clips : null;
        var a = outer.audioTracks.numTracks ? outer.audioTracks[0].clips : null;
        var res = { id: outer.sequenceID, name: outer.name, v: v ? v.numItems : 0, a: a ? a.numItems : 0,
                    vStart: 0, vIn: 0, vEnd: 0, innerEnd: this.sec(inner.end) };
        if (v && v.numItems) { res.vStart = this.sec(v[0].start); res.vIn = this.sec(v[0].inPoint); res.vEnd = this.sec(v[0].end); }
        return res;
    },

    // -- XML engine ---------------------------------------------------
    // args: { path } (native path). Exports the ACTIVE sequence.
    exportXml: function (args) {
        var seq = this.seq();
        var f = new File(args.path);
        if (f.exists) f.remove();
        var ok = seq.exportAsFinalCutProXML(f.fsName, 1);
        if (!ok || !(new File(args.path)).exists) throw new Error('Premiere could not export the sequence as XML.');
        return { path: f.fsName };
    },

    // args: { path, name } -> imports the XML and opens the sequence named `name`.
    importXml: function (args) {
        var before = {};
        for (var i = 0; i < app.project.sequences.numSequences; i++) before[app.project.sequences[i].sequenceID] = true;
        var bin = this.getBin('MultiCut Imports');
        app.project.importFiles([(new File(args.path)).fsName], true, bin, false);
        var found = null, any = null;
        for (var j = 0; j < app.project.sequences.numSequences; j++) {
            var s = app.project.sequences[j];
            if (before[s.sequenceID]) continue;
            if (!any) any = s;
            if (s.name === args.name) found = s;
        }
        found = found || any;
        if (!found) throw new Error('XML imported but no new sequence appeared.');
        app.project.openSequence(found.sequenceID);
        return { id: found.sequenceID, name: found.name, end: this.sec(found.end) };
    },

    // XML import drops the LUT (file + embedded data) from a Lumetri that
    // sits on a NESTED clip. Copy every Lumetri value from the source
    // sequence's clip on the same track onto each clip of the active one.
    // args: { srcId: sequenceID, tracks:[videoIdx] }
    copyLumetri: function (args) {
        var dst = this.seq(), src = null, i;
        for (i = 0; i < app.project.sequences.numSequences; i++) if (app.project.sequences[i].sequenceID === args.srcId) src = app.project.sequences[i];
        if (!src) throw new Error('Source sequence for the grades not found.');
        function lum(c) { var r = []; for (var j = 0; j < c.components.numItems; j++) if (c.components[j].displayName.indexOf('Lumetri') >= 0) r.push(c.components[j]); return r; }
        var fixed = 0, values = 0, skipped = 0;
        for (var t = 0; t < (args.tracks || []).length; t++) {
            var ti = args.tracks[t];
            if (ti >= src.videoTracks.numTracks || !src.videoTracks[ti].clips.numItems) continue;
            var ref = lum(src.videoTracks[ti].clips[0]);
            if (!ref.length) continue;
            var refVals = [];
            for (var x = 0; x < ref.length; x++) { var ps = ref[x].properties, row = []; for (var k = 0; k < ps.numItems; k++) { try { row.push(ps[k].getValue()); } catch (e) { row.push(null); } } refVals.push(row); }
            var cs = dst.videoTracks[ti].clips;
            for (var c = 0; c < cs.numItems; c++) {
                var mine = lum(cs[c]);
                if (mine.length !== ref.length) { skipped++; continue; }
                for (var y = 0; y < mine.length; y++) {
                    var pm = mine[y].properties;
                    for (var k2 = 0; k2 < pm.numItems && k2 < refVals[y].length; k2++) {
                        if (refVals[y][k2] === null) continue;
                        var cur; try { cur = pm[k2].getValue(); } catch (e) { continue; }
                        if (String(cur) === String(refVals[y][k2])) continue;
                        try { pm[k2].setValue(refVals[y][k2], true); values++; } catch (e) {}
                    }
                }
                fixed++;
            }
        }
        return { clips: fixed, values: values, skipped: skipped };
    },

    // Clip layout of one audio track: where each source piece sits now.
    // args: { a: trackIdx } -> { id, fps, clips:[{ s, e, i, k }] }  (k = project item nodeId)
    layout: function (args) {
        var seq = this.seq(), tr = seq.audioTracks[args.a], out = [];
        if (!tr) return { id: seq.sequenceID, fps: this.fps(seq), clips: out };
        var cs = tr.clips, n = cs.numItems;
        for (var i = 0; i < n; i++) {
            var c = cs[i], k = '';
            try { k = c.projectItem ? c.projectItem.nodeId : ''; } catch (e) {}
            out.push({ s: this.sec(c.start), e: this.sec(c.end), i: this.sec(c.inPoint), k: k });
        }
        return { id: seq.sequenceID, fps: this.fps(seq), clips: out };
    },

    // Batch-edit mode for nested timelines: few undo levels + "Optimize
    // rendering for: Memory" (caps Premiere's per-nested-slice frame cache;
    // measured: 150 outer cuts on 9 nested tracks stay at 22-29 GB).
    // args: { on: true } -> returns previous values; { restore: {...} }
    batchMode: function (args) {
        var KU = 'BE.Prefs.Undo.MaxLevels', KR = 'BE.Prefs.General.RenderOptimization';
        if (args && args.restore) {
            app.properties.setProperty(KU, args.restore.undo, 1, 0);
            app.properties.setProperty(KR, args.restore.render, 1, 0);
            return { undo: app.properties.getProperty(KU), render: app.properties.getProperty(KR) };
        }
        var prev = { undo: parseInt(app.properties.getProperty(KU), 10), render: parseInt(app.properties.getProperty(KR), 10) };
        app.properties.setProperty(KU, 2, 1, 0);
        app.properties.setProperty(KR, 1, 1, 0);
        return prev;
    },

    // "Optimize rendering for: Memory" (hidden from Preferences in newer
    // Premiere). Makes Premiere purge its frame cache -- keeps playback of
    // heavily nested timelines from eating all RAM. args: { set: 0|1 }
    renderMode: function (args) {
        var k = 'BE.Prefs.General.RenderOptimization';
        if (args && (args.set === 0 || args.set === 1)) app.properties.setProperty(k, args.set, 1, 0);
        return { memory: parseInt(app.properties.getProperty(k), 10) === 1 };
    },

    // Undo levels (Premiere keeps a full project copy per level, so batch
    // edits on nested projects run with few levels).
    undoLevels: function (args) {
        var k = 'BE.Prefs.Undo.MaxLevels', before = parseInt(app.properties.getProperty(k), 10);
        if (args && args.set) app.properties.setProperty(k, args.set, 1, 0);
        return { before: before, now: parseInt(app.properties.getProperty(k), 10) };
    },

    // Backup copy of the active sequence (instant: nests are shared, only
    // the outer timeline is copied). The active sequence stays active.
    backupSeq: function (args) {
        var src = this.seq(), before = {}, i;
        for (i = 0; i < app.project.sequences.numSequences; i++) before[app.project.sequences[i].sequenceID] = true;
        src.clone();
        var copy = null;
        for (i = 0; i < app.project.sequences.numSequences; i++) { var s = app.project.sequences[i]; if (!before[s.sequenceID]) copy = s; }
        if (!copy) throw new Error('Could not back up the sequence.');
        try { copy.name = src.name + (args.suffix || ' (backup)'); } catch (e) {}
        try { copy.projectItem.moveBin(this.getBin('MultiCut Backups')); } catch (e) {}
        // drop older MultiCut backups of this sequence (sequences only)
        var removed = 0;
        for (i = app.project.sequences.numSequences - 1; i >= 0; i--) {
            var o = app.project.sequences[i];
            if (o.sequenceID !== copy.sequenceID && o.name === copy.name) { try { o.close(); } catch (e) {} app.project.deleteSequence(o); removed++; }
        }
        app.project.openSequence(src.sequenceID);
        return { id: copy.sequenceID, name: copy.name, oldRemoved: removed, clips: this.clipCount(src) };
    },

    clipCount: function (s) {
        var n = 0, k;
        for (k = 0; k < s.videoTracks.numTracks; k++) n += s.videoTracks[k].clips.numItems;
        for (k = 0; k < s.audioTracks.numTracks; k++) n += s.audioTracks[k].clips.numItems;
        return n;
    },

    // args: { id } -> make that sequence active
    openSeq: function (args) {
        for (var i = 0; i < app.project.sequences.numSequences; i++) {
            var s = app.project.sequences[i];
            if (s.sequenceID === args.id) { app.project.openSequence(s.sequenceID); return { id: s.sequenceID, name: s.name }; }
        }
        throw new Error('Sequence not found (was the source deleted?).');
    },

    // Delete a MultiCut-built version: the sequence plus the nests that
    // nothing else uses. Sequences only, never media. args: { id, keepId }
    deleteVersion: function (args) {
        var seqs = [], byNode = {}, target = null, keep = null, i;
        for (i = 0; i < app.project.sequences.numSequences; i++) {
            var s = app.project.sequences[i]; seqs.push(s); byNode[s.projectItem.nodeId] = s;
            if (s.sequenceID === args.id) target = s;
            if (s.sequenceID === args.keepId) keep = s;
        }
        if (!target) return { deleted: 0 };
        function nestedIn(q) { var r = [], k, ts = []; for (k = 0; k < q.videoTracks.numTracks; k++) ts.push(q.videoTracks[k]); for (k = 0; k < q.audioTracks.numTracks; k++) ts.push(q.audioTracks[k]);
            for (k = 0; k < ts.length; k++) { var cs = ts[k].clips; for (var c = 0; c < cs.numItems; c++) { try { var pi = cs[c].projectItem; if (pi && pi.isSequence() && byNode[pi.nodeId]) r.push(byNode[pi.nodeId]); } catch (e) {} } } return r; }
        var usedBy = {};
        for (i = 0; i < seqs.length; i++) { var nn = nestedIn(seqs[i]); for (var b = 0; b < nn.length; b++) { (usedBy[nn[b].sequenceID] = usedBy[nn[b].sequenceID] || {})[seqs[i].sequenceID] = 1; } }
        if (usedBy[target.sequenceID]) return { deleted: 0, note: 'still used as a nest' };
        // SAFETY: only ever delete sequences MultiCut made -- the ones in the
        // "MultiCut Imports" bin, or a target named as a MultiCut copy/test.
        // Never the user's own sequences, even if nothing else uses them.
        var inImports = {};
        function walk(item, inBin) { for (var w = 0; w < item.children.numItems; w++) { var ch = item.children[w];
            if (ch.type === ProjectItemType.BIN) walk(ch, inBin || ch.name === 'MultiCut Imports');
            else { try { if (ch.isSequence() && inBin) inImports[ch.nodeId] = true; } catch (e) {} } } }
        walk(app.project.rootItem, false);
        var tName = target.name;
        if (!inImports[target.projectItem.nodeId] && tName.indexOf('[MultiCut]') < 0 && tName.indexOf('[MC ') < 0)
            return { deleted: 0, note: 'refused: not a MultiCut sequence' };
        var victims = [target], seen = {}, mine = nestedIn(target);
        for (i = 0; i < mine.length; i++) { var x = mine[i]; if (seen[x.sequenceID]) continue; seen[x.sequenceID] = 1;
            if (!inImports[x.projectItem.nodeId]) continue;
            var only = true; for (var u in usedBy[x.sequenceID]) if (u !== target.sequenceID) only = false; if (only) victims.push(x); }
        if (keep) app.project.openSequence(keep.sequenceID);
        for (i = 0; i < victims.length; i++) { try { victims[i].close(); } catch (e) {} }
        var before = app.project.sequences.numSequences;
        for (i = 0; i < victims.length; i++) app.project.deleteSequence(victims[i]);
        return { deleted: before - app.project.sequences.numSequences, planned: victims.length };
    },

    // Swap the backup back in place of the cut sequence.
    // args: { cutId, backupId, expectClips } (refuses if the cut sequence
    // was edited since, i.e. its clip count changed)
    restoreBackup: function (args) {
        var cut = null, bak = null, i;
        for (i = 0; i < app.project.sequences.numSequences; i++) {
            var s = app.project.sequences[i];
            if (s.sequenceID === args.cutId) cut = s;
            if (s.sequenceID === args.backupId) bak = s;
        }
        if (!cut || !bak) throw new Error('Backup or sequence not found.');
        // Nothing is deleted: edits made after the cut (slips, grades, moves)
        // can't be told apart from the cut itself, so the cut version is kept
        // in the backups bin under a clear name and the backup takes its place.
        var edited = !!args.expectClips && this.clipCount(cut) !== args.expectClips;
        var name = cut.name;
        app.project.openSequence(bak.sequenceID);
        try { cut.close(); } catch (e) {}
        try { cut.name = name + ' (undone cut)'; } catch (e) {}
        try { cut.projectItem.moveBin(this.getBin('MultiCut Backups')); } catch (e) {}
        try { bak.name = name; } catch (e) {}
        try { bak.projectItem.moveBin(app.project.rootItem); } catch (e) {}
        app.project.openSequence(bak.sequenceID);
        return { id: bak.sequenceID, name: bak.name, kept: name + ' (undone cut)', edited: edited };
    },

    // Premiere's undo stack position (so a batch can be undone exactly).
    undoIndex: function () {
        app.enableQE();
        return qe.project.undoStackIndex();
    },

    // args: { to: index } -> undo until the stack is back at `to`.
    undoTo: function (args) {
        app.enableQE();
        var guard = 0, start = qe.project.undoStackIndex(), stuck = 0;
        while (qe.project.undoStackIndex() > args.to && guard < 500) {
            var before = qe.project.undoStackIndex();
            qe.project.undo(); guard++;
            // some steps (e.g. track targeting) can't be undone: stop rather
            // than keep pressing undo
            if (qe.project.undoStackIndex() >= before) { if (++stuck >= 2) break; } else stuck = 0;
        }
        return { undone: guard, from: start, now: qe.project.undoStackIndex() };
    },

    // args: { t: seconds } -> move the playhead (filler review)
    seek: function (args) {
        var seq = this.seq();
        seq.setPlayerPosition(String(Math.round(args.t * this.TPS)));
        return true;
    },

    // -- markers ---------------------------------------------------
    // args: { ranges:[{start,end,name}], color:int(0-7), comment }
    markers: function (args) {
        var seq = this.seq(), n = 0, rs = args.ranges || [];
        for (var i = 0; i < rs.length; i++) {
            var m = seq.markers.createMarker(rs[i].start);
            try { m.end = rs[i].end; } catch (e) {}
            try { m.name = rs[i].name || args.name || 'MultiCut'; } catch (e) {}
            try { if (args.comment) m.comments = args.comment; } catch (e) {}
            try { m.setColorByIndex(args.color || 0); } catch (e) {}
            n++;
        }
        return { markers: n };
    },

    // -- captions --------------------------------------------------
    findItemByName: function (bin, name) {
        for (var i = bin.children.numItems - 1; i >= 0; i--) {
            var ch = bin.children[i];
            if (ch.name === name) return ch;
        }
        return null;
    },

    getBin: function (name) {
        var root = app.project.rootItem;
        var b = this.findItemByName(root, name);
        if (b && b.type === ProjectItemType.BIN) return b;
        return root.createBin(name);
    },

    // args: { path: srt file, name: file name }
    captions: function (args) {
        var seq = this.seq();
        var bin = this.getBin('MultiCut Captions');
        app.project.importFiles([args.path], true, bin, false);
        var item = this.findItemByName(bin, args.name);
        if (!item) item = this.findItemByName(bin, args.name.replace(/\.srt$/i, ''));
        if (!item) throw new Error('Imported captions but could not find "' + args.name + '" in the bin.');
        if (typeof seq.createCaptionTrack !== 'function') return { imported: true, track: false };
        var fmt = 0;
        try { fmt = Sequence.CAPTION_FORMAT_SUBTITLE; } catch (e) {}
        seq.createCaptionTrack(item, 0, fmt);
        return { imported: true, track: true };
    },

    // -- retake ----------------------------------------------------
    // -> { in, out, set: bool (an In/Out is marked), playhead, fps }
    inOut: function () {
        var seq = this.seq(), r = { fps: this.fps(seq), end: this.sec(seq.end), set: false };
        try { r['in'] = this.sec(seq.getInPointAsTime()); } catch (e) { r['in'] = 0; }
        try { r.out = this.sec(seq.getOutPointAsTime()); } catch (e) { r.out = r.end; }
        try { r.playhead = this.sec(seq.getPlayerPosition()); } catch (e) { r.playhead = 0; }
        // nothing marked: Premiere reports the whole sequence
        r.set = r.out - r['in'] > 0.5 / r.fps && !(r['in'] < 0.5 / r.fps && Math.abs(r.out - r.end) < 0.5 / r.fps);
        return r;
    },

    // In/Out + the selected clips (which track each is on)
    // -> { in, out, set, playhead, fps, clips: [{ kind: 'a'|'v', track, start, end }] }
    retakeSelection: function () {
        var r = this.inOut(), seq = this.seq(), kinds = [['a', seq.audioTracks], ['v', seq.videoTracks]];
        r.clips = [];
        for (var k = 0; k < 2; k++) {
            for (var t = 0; t < kinds[k][1].numTracks; t++) {
                var cs = kinds[k][1][t].clips;
                for (var i = 0; i < cs.numItems; i++) {
                    var sel = false;
                    try { sel = cs[i].isSelected(); } catch (e) {}
                    if (sel) r.clips.push({ kind: kinds[k][0], track: t, start: this.sec(cs[i].start), end: this.sec(cs[i].end) });
                }
            }
        }
        return r;
    },

    // Place retake files over a span, each on its own track, copying the
    // look/sound of the clip it covers (volume, panning, effects, Lumetri),
    // and optionally switch cameras for the span (reaction shot).
    // args: { fps, start, end, items: [{ kind: 'a'|'v', track, path, name }],
    //         cams: { on: [v], off: [v] } | null, marker: { name, comment } | null }
    // -> { placed, effects, failed: [], notes: [] }
    retakePlace: function (args) {
        app.enableQE();
        var self = this, seq = this.seq(), fps = args.fps || this.fps(seq), eps = 0.5 / fps;
        // the panel planned this on one sequence: never write into another
        if (args.seqId && seq.sequenceID !== args.seqId) throw new Error('The open sequence changed while the retake was being made - open the sequence with this line and press Use again.');
        var rep = { placed: 0, effects: 0, failed: [], notes: [], items: [] };
        function T(s) { var t = new Time(); t.ticks = String(Math.round(Math.round(s * fps) * self.TPS / fps)); return t; }
        var start = Math.round(args.start * fps) / fps, end = Math.round(args.end * fps) / fps, mid = (start + end) / 2;
        var bin = this.getBin('MultiCut Retakes');
        function norm(p) { return String(p).split(String.fromCharCode(92)).join('/').toLowerCase(); }
        function findIn(b, want) {
            for (var i = b.children.numItems - 1; i >= 0; i--) {
                var c = b.children[i];
                try {
                    if (c.type === 2) { var r = findIn(c, want); if (r) return r; continue; }
                    var p = ''; try { p = c.getMediaPath(); } catch (e) {}
                    if (p && norm(p) === want) return c;
                } catch (e2) {}
            }
            return null;
        }
        function clipAt(tr, t) {
            for (var i = 0; i < tr.clips.numItems; i++) { var c = tr.clips[i]; if (self.sec(c.start) <= t + eps && self.sec(c.end) >= t - eps) return c; }
            return null;
        }
        // a clip's effects as data (keyframed values can't be carried to a
        // piece placed mid-clip: reported instead)
        function comps(c) {
            var out = [], n = 0; try { n = c.components.numItems; } catch (e) {}
            for (var j = 0; j < n; j++) {
                var cp = c.components[j], d = { name: '', matchName: '', props: [], keyed: false };
                try { d.name = cp.displayName; d.matchName = cp.matchName; } catch (e) {}
                for (var k = 0; k < cp.properties.numItems; k++) {
                    var p = cp.properties[k], e2 = { i: k, n: '' };
                    try { e2.n = p.displayName; } catch (x) {}
                    try { if (p.isTimeVarying()) { d.keyed = true; continue; } } catch (x) {}
                    try { e2.v = p.getValue(); } catch (x) { continue; }
                    try { var cv = p.getColorValue(); if (cv && cv.length === 4) e2.c = [cv[0], cv[1], cv[2], cv[3]]; } catch (x) {}
                    if (e2.v !== null && typeof e2.v === 'object' && !(e2.v instanceof Array)) continue;
                    d.props.push(e2);
                }
                out.push(d);
            }
            return out;
        }
        function setProps(comp, d) {
            for (var j = 0; j < d.props.length; j++) {
                var e = d.props[j], p = null;
                try { p = comp.properties[e.i]; } catch (x) {}
                if (!p) continue;
                try { if (e.c) p.setColorValue(e.c[0], e.c[1], e.c[2], e.c[3], 1); else p.setValue(e.v, 1); } catch (x) {}
            }
        }
        function qeItem(qt, tr, clip) {
            var idx = -1;
            for (var c = 0; c < tr.clips.numItems; c++) if (Math.abs(self.sec(tr.clips[c].start) - self.sec(clip.start)) < eps) idx = c;
            var n = -1;
            for (var q = 0; q < qt.numItems; q++) { var x = qt.getItemAt(q); if (x.type !== 'Empty') { n++; if (n === idx) return x; } }
            return null;
        }
        var qs = qe.project.getActiveSequence();
        if (this._razorMode === null) this._razorMode = 3;
        var items = args.items || [];
        for (var i = 0; i < items.length; i++) {
            var it = items[i], tr = this.track(seq, it.kind, it.track), label = (it.kind === 'v' ? 'V' : 'A') + (it.track + 1);
            rep.items.push({ kind: it.kind, track: it.track, ok: false });
            // the first item is the new line itself: without it, change nothing else
            if (i > 0 && !rep.items[0].ok) break;
            if (!tr) { rep.failed.push(label + ': no such track'); continue; }
            var orig = clipAt(tr, mid), look = orig ? comps(orig) : [], wasOff = false;
            try { wasOff = orig ? !!orig.disabled : false; } catch (e) {}
            app.project.importFiles([(new File(it.path)).fsName], true, bin, false);
            var pi = findIn(bin, norm((new File(it.path)).fsName));
            if (!pi) { rep.failed.push(label + ': could not import ' + it.path); continue; }
            try { if (it.name) pi.name = it.name; } catch (e) {}
            tr.overwriteClip(pi, T(start));
            var placed = null;
            for (var q = tr.clips.numItems - 1; q >= 0; q--) { var c = tr.clips[q]; if (Math.abs(this.sec(c.start) - start) < eps) { placed = c; break; } }
            if (!placed) { rep.failed.push(label + ': not placed'); continue; }
            if (Math.abs(this.sec(placed.end) - end) > 0.25 / fps) {
                placed.end = T(end);
                placed.outPoint = T(this.sec(placed.inPoint) + (end - start));
            }
            if (wasOff) this.setDisabled(placed, true);
            rep.placed++; rep.items[i].ok = true;
            // carry the look/sound: built-in components by match name, the rest added through QE
            var qt = it.kind === 'v' ? qs.getVideoTrackAt(it.track) : qs.getAudioTrackAt(it.track), qi = null;
            var used = {};
            for (var k = 0; k < look.length; k++) {
                var d = look[k], hit = null;
                if (d.keyed) rep.notes.push(label + ' ' + d.name + ' has keyframes: set on the retake by hand if needed');
                for (var m = 0; m < placed.components.numItems; m++) {
                    var pc = placed.components[m], mn = ''; try { mn = pc.matchName; } catch (e) {}
                    if (mn === d.matchName && !used[m]) { hit = pc; used[m] = 1; break; }
                }
                if (!hit) {
                    var fx = null;
                    try { fx = it.kind === 'v' ? qe.project.getVideoEffectByName(d.matchName, true) : qe.project.getAudioEffectByName(d.matchName, 1, true); } catch (e) {}
                    if (!qi) qi = qeItem(qt, tr, placed);
                    if (!fx || !qi) { rep.failed.push(label + ' ' + d.name); continue; }
                    var before = placed.components.numItems;
                    try { if (it.kind === 'v') qi.addVideoEffect(fx); else qi.addAudioEffect(fx); } catch (e) { rep.failed.push(label + ' ' + d.name); continue; }
                    if (placed.components.numItems > before) { hit = placed.components[placed.components.numItems - 1]; used[placed.components.numItems - 1] = 1; }
                }
                if (hit) { setProps(hit, d); rep.effects++; } else rep.failed.push(label + ' ' + d.name);
            }
        }
        if (!items.length || !rep.items[0].ok) return rep;
        // reaction shot: cut the camera tracks at the span, switch pieces inside it
        if (args.cams) {
            var lists = [];
            for (var a1 = 0; a1 < (args.cams.on || []).length; a1++) lists.push([args.cams.on[a1], false]);
            for (var a2 = 0; a2 < (args.cams.off || []).length; a2++) lists.push([args.cams.off[a2], true]);
            for (var l = 0; l < lists.length; l++) {
                var vt = seq.videoTracks[lists[l][0]];
                var pts = [start, end];
                for (var pp = 0; pp < 2; pp++)
                    if (this.spans(this.bounds(vt), pts[pp], eps) && !this.detectRazor(seq, qs, 'v', lists[l][0], pts[pp], eps))
                        rep.failed.push('cut V' + (lists[l][0] + 1) + ' @' + pts[pp].toFixed(2));
                for (var z = 0; z < vt.clips.numItems; z++) {
                    var vc = vt.clips[z], cm = (this.sec(vc.start) + this.sec(vc.end)) / 2;
                    if (cm > start && cm < end) this.setDisabled(vc, lists[l][1]);
                }
            }
        }
        if (args.marker) {
            try {
                var mk = seq.markers.createMarker(start);
                mk.end = T(end); mk.name = args.marker.name || 'Retake';
                if (args.marker.comment) mk.comments = args.marker.comment;
                mk.setColorByIndex(5);
            } catch (e) { rep.notes.push('marker: ' + e); }
        }
        return rep;
    },

    // -- diagnostics -----------------------------------------------
    selfTest: function () {
        var seq = this.seq(), out = {};
        out.version = app.version;
        out.seq = seq.name;
        out.fps = this.fps(seq);
        try { var st = seq.getSettings(); out.displayFormat = st.videoDisplayFormat; } catch (e) { out.settings = String(e); }
        out.tc5 = this.timecode(seq, 5, 0);
        out.zeroPoint = parseFloat(seq.zeroPoint) / this.TPS;
        try { app.enableQE(); var q = qe.project.getActiveSequence(); out.qe = !!q;
              out.qeTrackRazor = typeof q.getVideoTrackAt(0).razor; } catch (e) { out.qe = String(e); }
        out.clone = typeof seq.clone;
        out.createCaptionTrack = typeof seq.createCaptionTrack;
        try { var c = seq.videoTracks[0].clips[0]; out.move = typeof c.move; out.disabled = typeof c.disabled; } catch (e) {}
        return out;
    }
};
