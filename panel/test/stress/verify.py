"""MultiCut stress suite -- verifier.

For every scenario run by run.js it compares the ORIGINAL sequence (src XML,
Premiere's own export) with the RESULT sequence (Premiere's re-export of what
it actually built) at many timeline instants:

  sync      every track at result time N shows the same media moment as the
            same track of the original at origT = remap^-1(N)
            (resolved through nests, Time Remap speed curves and reverse)
  speech    no speech (ground truth) was cut; long silences were removed
  multicam  exactly one camera visible, and it is the planned one
  markers   sequence markers moved with their content / dropped / kept
  fillers   every planted filler cut; speech lost only where a filler was
  bleeps    every planted curse kept in time, its audio muted, a bleep on top
  effects   every piece keeps its original's filters
  trans     transitions kept / dropped

usage: python test/stress/verify.py [S01 S02 ...]     (MC_STRESS_RESULTS=dir to override)
"""
import bisect
import json
import os
import sys
import xml.etree.ElementTree as ET
from urllib.parse import unquote

RES = os.environ.get("MC_STRESS_RESULTS") or os.path.join(os.path.expanduser("~"), "Documents", "MultiCutTests", "results")
TRUTH = json.load(open(os.path.join(os.path.dirname(RES), "media", "truth.json")))
SPEAKERS = {"camA": "A", "micA": "A", "monoA": "A", "cam5994": "A", "camB": "B", "micB": "B", "surroundB": "B",
            "camC": "C", "micC": "C", "cam2997": "C", "room": "ABC"}
BLEEP = "multicut_bleep"
TURNS = {s: sorted((t["s"], t["e"]) for t in TRUTH["turns"] if t["spk"] == s) for s in "ABC"}


def talking(spk, sec):
    for s in spk:
        for a, b in TURNS[s]:
            if a <= sec < b:
                return True
    return False


def txt(e, k, d=None):
    v = e.findtext(k)
    return d if v is None or v == "" else v


def rate(e):
    r = e.find("rate")
    if r is None:
        return None
    tb = float(txt(r, "timebase", 0))
    return tb * 1000 / 1001 if txt(r, "ntsc") == "TRUE" else tb


class Seq:
    """One <sequence>, with nested sequences resolved by id."""

    def __init__(self, el, registry):
        self.el, self.reg = el, registry
        self.id = el.get("id")
        self.name = txt(el, "name", "")
        self.fps = rate(el) or 23.976
        self.dur = float(txt(el, "duration", 0))
        self.tracks = {"video": [], "audio": []}
        media = el.find("media")
        for kind in ("video", "audio"):
            sect = media.find(kind) if media is not None else None
            if sect is None:
                continue
            for t in sect.findall("track"):
                items, last_tr, kids_ = [], None, [c for c in t if c.tag in ("clipitem", "generatoritem", "transitionitem")]
                for k, c in enumerate(kids_):  # document order: clip, transition, clip ...
                    if c.tag == "transitionitem":
                        last_tr = (float(txt(c, "start", 0)), float(txt(c, "end", 0)))
                    else:
                        items.append(Clip(c, self, last_tr))
                        # visible range: edges under a transition sit at its edit point
                        def ep(x):
                            ts, te, al = float(txt(x, "start", 0)), float(txt(x, "end", 0)), txt(x, "alignment", "center")
                            return ts if al in ("start", "start-black") else te if al in ("end", "end-black") else round((ts + te) / 2)
                        cl = items[-1]
                        if txt(c, "start") == "-1" and k > 0 and kids_[k - 1].tag == "transitionitem":
                            cl.vstart = ep(kids_[k - 1])
                        if txt(c, "end") == "-1" and k + 1 < len(kids_) and kids_[k + 1].tag == "transitionitem":
                            cl.vend = ep(kids_[k + 1])
                self.tracks[kind].append({"items": sorted(items, key=lambda x: x.start), "locked": txt(t, "locked") == "TRUE",
                                          "enabled": txt(t, "enabled", "TRUE") == "TRUE",
                                          "trans": [(float(txt(x, "start", 0)), float(txt(x, "end", 0))) for x in t.findall("transitionitem")]})
        self.markers = [(float(txt(m, "in", -1)), float(txt(m, "out", -1)), txt(m, "name", "")) for m in el.findall("marker")]
        ends = [c.end for k in self.tracks for t in self.tracks[k] for c in t["items"]]
        if self.dur <= 0 and ends:
            self.dur = max(ends)      # Premiere sometimes exports <duration>0

    def at_handles(self, kind, ti, f):
        """Like at(), but also counts clip handles under transitions (both
        sides of a dissolve)."""
        if ti >= len(self.tracks[kind]):
            return []
        out = []
        for c in self.tracks[kind][ti]["items"]:
            if c.start <= f < c.end:
                out += [m for m in c.media_at(f, kind) if not m[0].startswith(BLEEP)]
        return out

    def in_transition(self, kind, ti, f):
        return ti < len(self.tracks[kind]) and any(a <= f < b for a, b in self.tracks[kind][ti]["trans"])

    def at(self, kind, ti, f, need_enabled=False):
        """Media moments at frame f on track ti -> list of (file, media_sec)."""
        if ti >= len(self.tracks[kind]):
            return []
        out = []
        for c in self.tracks[kind][ti]["items"]:
            if c.vstart <= f < c.vend:
                if need_enabled and not c.enabled:
                    continue
                # the bleep tone track is MultiCut's own addition (checked under bleeps)
                out += [m for m in c.media_at(f, kind) if not m[0].startswith(BLEEP)]
        return out


class Clip:
    def __init__(self, el, seq, prev_tr=None):
        self.el, self.seq = el, seq
        self.id = el.get("id")
        self.name = txt(el, "name", "")
        self.enabled = txt(el, "enabled", "TRUE") == "TRUE"
        self.start, self.end = float(txt(el, "start", -1)), float(txt(el, "end", -1))
        self.inp, self.out = float(txt(el, "in", 0)), float(txt(el, "out", 0))
        # -1 = edge lies under a transition; in/out then include the handle
        if self.start < 0 and self.end >= 0:
            self.start = self.end - (self.out - self.inp)
        elif self.start < 0 and prev_tr:
            self.start = prev_tr[0]
        if self.end < 0:
            self.end = self.start + (self.out - self.inp)
        self.vstart, self.vend = self.start, self.end
        self.adjust = el.tag == "generatoritem" or "Adjustment" in self.name
        f = el.find("file")
        self.file_id = f.get("id") if f is not None else None
        n = el.find("sequence")
        self.nest_id = n.get("id") if n is not None else None
        mc = el.find("multiclip")
        self.multiclip = mc
        self.filters = [txt(x, "effect/name") or txt(x, "effect/effectid") or "?" for x in el.findall("filter")]
        self.remap = None
        self.reversed = False
        for x in el.findall("filter"):
            for p in x.iter("parameter"):
                if txt(p, "parameterid") == "reverse" and txt(p, "value") == "TRUE":
                    self.reversed = True
            if txt(x, "effect/effectid") == "timeremap" or txt(x, "effect/name") == "Time Remap":
                for p in x.iter("parameter"):
                    if txt(p, "parameterid") == "graphdict":
                        ks = sorted((float(txt(k, "when")), float(txt(k, "value"))) for k in p.findall("keyframe"))
                        if ks:
                            self.remap = ks

    def clip_time(self, f):
        return self.inp + (f - self.start)

    def media_frame(self, f):
        ct = self.clip_time(f)
        if not self.remap:
            return ct
        if self.reversed:
            # in/out run forward in a mirrored domain: value = u, when = media
            for (w0, v0), (w1, v1) in zip(self.remap, self.remap[1:]):
                if min(v0, v1) <= ct <= max(v0, v1) and v1 != v0:
                    return w0 + (ct - v0) * (w1 - w0) / (v1 - v0)
            return ct
        ks = self.remap
        i = bisect.bisect_right([k[0] for k in ks], ct) - 1
        i = max(0, min(i, len(ks) - 2))
        (w0, v0), (w1, v1) = ks[i], ks[i + 1]
        return v0 + (ct - w0) * (v1 - v0) / (w1 - w0) if w1 != w0 else v0

    def media_at(self, f, kind):
        if self.adjust:
            return [("<adjustment>", 0.0)]
        if self.nest_id:
            inner = self.seq.reg.get(self.nest_id)
            if inner is None:
                return [("<nest?%s>" % self.nest_id, 0.0)]
            nf = self.clip_time(f)
            out = []
            for ti in range(len(inner.tracks[kind])):
                out += inner.at(kind, ti, nf, need_enabled=(kind == "video"))
            return out[:1] if kind == "video" else out
        if self.multiclip is not None:
            return [("<multiclip:%s>" % txt(self.multiclip, "name", ""), self.media_frame(f) / self.seq.fps)]
        name = self.seq.reg.files.get(self.file_id, self.name)
        return [(name, self.media_frame(f) / self.seq.fps)]


class Registry(dict):
    def __init__(self, root):
        super().__init__()
        self.files = {}
        for f in root.iter("file"):
            n = f.findtext("name")
            if n:
                self.files[f.get("id")] = n.rsplit(".", 1)[0]
        for s in root.iter("sequence"):
            if s.find("media") is not None:
                self[s.get("id")] = None
        for s in root.iter("sequence"):
            if s.find("media") is not None:
                self[s.get("id")] = Seq(s, self)


def load(path):
    root = ET.parse(path).getroot()
    reg = Registry(root)
    top = root.find("sequence")
    return reg[top.get("id")], reg


def inverse_remap(remove, fps):
    """result seconds -> original seconds, given removed regions (orig s),
    snapped to frames exactly like the engine does."""
    rem = sorted((round(r["start"] * fps) / fps, round(r["end"] * fps) / fps) for r in remove)
    rem = [x for x in rem if x[1] > x[0]]
    merged = []
    for a, b in rem:
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])

    def inv(n):
        t = n
        for a, b in merged:
            if a <= t + 1e-9:
                t += b - a
            else:
                break
        return t

    def inside(t):
        return any(a <= t < b for a, b in merged)

    def fwd(t):
        return t - sum(min(b, t) - a for a, b in merged if a < t)
    return inv, inside, fwd, merged


def same(m1, m2, tol):
    if len(m1) != len(m2):
        return False
    a, b = sorted(m1), sorted(m2)
    return all(x[0] == y[0] and abs(x[1] - y[1]) <= tol for x, y in zip(a, b))


def check(r):
    rep = {"id": r["id"], "fail": [], "warn": [], "info": []}
    if r.get("error"):
        rep["fail"].append("run error: " + r["error"])
        return rep
    src, sreg = load(os.path.join(RES, r["srcXml"]))
    if not r.get("resultXml"):
        rep["fail"].append("no result sequence exported")
        return rep
    res, rreg = load(os.path.join(RES, r["resultXml"]))
    fps = src.fps
    inv, inside, fwd, merged = inverse_remap(r["plan"]["remove"], src.fps)
    removed = sum(b - a for a, b in merged)
    exp_dur = src.dur / fps - removed
    rep["info"].append("orig %.2fs, removed %.2fs in %d regions -> expected %.2fs, result %.2fs" %
                       (src.dur / fps, removed, len(merged), exp_dur, res.dur / fps))
    if abs(exp_dur - res.dur / fps) > 2 / fps:
        rep["fail"].append("duration: expected %.3fs got %.3fs" % (exp_dur, res.dur / fps))

    # ---------- sync: every track, sampled ----------
    tol = 1.5 / fps
    samples = [i * 0.25 for i in range(int(res.dur / fps / 0.25))]
    # densify around cut points (result time)
    for a, b in merged:
        n = fwd(a)
        samples += [n - 1.5 / fps, n + 0.5 / fps, n + 1.5 / fps]
    # sample frame centres so no sample straddles a cut boundary
    samples = sorted(set((int(x * fps) + 0.5) / fps for x in samples if 0 <= x < res.dur / fps - 1 / fps))
    segs0 = r["plan"].get("segments") or []
    def union(seq, kind, f):
        out = set()
        for ti in range(len(seq.tracks[kind])):
            for m in seq.at(kind, ti, f):
                out.add((m[0], round(m[1] * fps)))
        return sorted(out)
    for kind in ("video", "audio"):
        regrouped = len(src.tracks[kind]) != len(res.tracks[kind]) or any(c.nest_id for t in res.tracks[kind] for c in t["items"]) and not any(c.nest_id for t in src.tracks[kind] for c in t["items"])
        if kind == "audio" and regrouped:
            bad, first = 0, None
            for n in samples:
                o = inv(n)
                ur, us = union(res, kind, n * fps), union(src, kind, o * fps)
                if len(ur) != len(us) or any(a[0] != b[0] or abs(a[1] - b[1]) > 1.5 for a, b in zip(ur, us)):
                    bad += 1
                    if first is None:
                        first = (round(n, 3), round(o, 3), ur[:3], us[:3])
            if bad:
                rep["fail"].append("sync audio (all tracks, regrouped): %d/%d samples differ; first at result %.3fs (orig %.3fs): %s vs %s" % ((bad, len(samples)) + first))
            else:
                rep["info"].append("audio regrouped into %d track(s) (from %d); all audio in sync" % (len(res.tracks[kind]), len(src.tracks[kind])))
            continue
        for ti in range(max(len(src.tracks[kind]), len(res.tracks[kind]))):
            bad, first, dissolve = 0, None, 0
            for n in samples:
                o = inv(n)
                mr = res.at(kind, ti, n * fps)
                ms = src.at(kind, ti, o * fps)
                if kind == "video" and segs0 and not mr:
                    continue          # inactive camera: removed by design (checked under multicam)
                if r.get("offline") and not mr and ms and all(m[0] == "<adjustment>" for m in ms):
                    continue          # offline: adjustment layers are put back by Premiere after import
                if not same(mr, ms, tol) and mr and res.in_transition(kind, ti, n * fps):
                    # a dissolve trimmed by a cut gets re-centred by Premiere: either
                    # side of the original dissolve is the right picture here
                    alt = src.at_handles(kind, ti, o * fps)
                    if all(any(m[0] == x[0] and abs(m[1] - x[1]) <= tol for x in alt) for m in mr):
                        dissolve += 1
                        continue
                if not same(mr, ms, tol):
                    bad += 1
                    if first is None:
                        first = (round(n, 3), round(o, 3), mr[:2], ms[:2])
            if dissolve:
                rep["info"].append("%s%d: %d sample(s) inside a trimmed dissolve show the other side of it (ok)" % (kind[0].upper(), ti + 1, dissolve))
            if bad:
                locked = ti < len(src.tracks[kind]) and src.tracks[kind][ti]["locked"]
                rep["fail"].append("sync %s%d%s: %d/%d samples differ; first at result %.3fs (orig %.3fs): result %s vs original %s" %
                                   (kind[0].upper(), ti + 1, " (LOCKED)" if locked else "", bad, len(samples), first[0], first[1], first[2], first[3]))

    # ---------- speech: nothing cut, long silences gone ----------
    muted = set()
    for i, t in enumerate(src.tracks["audio"]):
        if not t["enabled"]:
            muted.add(i)
    step = 0.01
    T = int(src.dur / fps / step)
    speech = [False] * T
    for k in range(T):
        t = k * step
        for ti in range(len(src.tracks["audio"])):
            if ti in muted:
                continue
            for name, sec in src.at("audio", ti, t * fps):
                spk = SPEAKERS.get(name.split("[")[0].strip(), "")
                if spk and talking(spk, sec):
                    speech[k] = True
                    break
            if speech[k]:
                break
    marks = r.get("fillerTruth") or []
    allow = [tuple(m["allow"]) for m in marks if m.get("allow")]
    clipped, runs, cur = 0.0, [], 0
    for k in range(T):
        if speech[k] and allow and any(a <= k * step < b for a, b in allow):
            continue          # a planted filler: cutting this speech is the point
        if speech[k] and inside(k * step):
            clipped += step
            cur += 1
        elif cur:
            runs.append(cur * step)
            cur = 0
    if cur:
        runs.append(cur * step)
    bigcuts = [x for x in runs if x > 0.06]
    if bigcuts:
        rep["fail"].append("speech cut: %.2fs total, %d places > 60 ms (largest %.2fs)" % (clipped, len(bigcuts), max(bigcuts)))
    elif clipped > 0:
        rep["info"].append("speech edges trimmed: %.2fs total (all < 60 ms)" % clipped)
    # silences >= 1 s that survived (padding allowed)
    left, k = [], 0
    while k < T:
        if not speech[k]:
            j = k
            while j < T and not speech[j]:
                j += 1
            if (j - k) * step >= 1.0:
                kept = sum(1 for q in range(k, j) if not inside(q * step)) * step
                if kept > 0.6:
                    left.append(((k * step), (j - k) * step, kept))
            k = j
        else:
            k += 1
    if left and (not r.get("steps") or r["steps"].get("silence")):
        rep["warn"].append("%d silence(s) >= 1 s mostly kept, e.g. at orig %.2fs (%.2fs long, %.2fs kept)" % ((len(left),) + left[0]))

    if r.get("expectNest") and not any(c.nest_id for k in res.tracks for t in res.tracks[k] for c in t["items"]):
        rep["fail"].append("expected the result nested per track, it isn't")
    # ---------- fillers / bleeps ----------
    fl = [m for m in marks if m["kind"] == "filler"]
    if fl:
        missed = [round(m["s"], 2) for m in fl if not inside((m["s"] + m["e"]) / 2)]
        if missed:
            rep["fail"].append("fillers: %d of %d not cut, e.g. at orig %ss" % (len(missed), len(fl), missed[0]))
        else:
            rep["info"].append("fillers: all %d cut" % len(fl))
    cu = [m for m in marks if m["kind"] == "curse"]
    if cu:
        bad = []
        for m in cu:
            mid = (m["s"] + m["e"]) / 2
            if inside(mid):
                bad.append("%.2fs cut instead of bleeped" % m["s"]); continue
            f = fwd(mid) * fps
            tone = [c for t in res.tracks["audio"] for c in t["items"] if c.vstart <= f < c.vend and c.enabled
                    and any(x[0].startswith(BLEEP) for x in c.media_at(f, "audio"))]
            loud = [c for t in res.tracks["audio"] for c in t["items"] if c.vstart <= f < c.vend and c.enabled and not c.nest_id
                    and not any(x[0].startswith(BLEEP) for x in c.media_at(f, "audio"))]
            if not tone:
                bad.append("%.2fs no bleep tone" % m["s"])
            elif loud:
                bad.append("%.2fs audio not muted (%s)" % (m["s"], loud[0].name))
        if bad:
            rep["fail"].append("bleeps: %d of %d wrong: %s" % (len(bad), len(cu), "; ".join(bad[:3])))
        else:
            rep["info"].append("bleeps: all %d muted with a tone" % len(cu))
    if r.get("ram"):
        m = r["ram"]
        line = "playback %ds: memory %d -> peak %d MB (+%d), %s dropped of %s frames, %s fps" % (
            m["secs"], m["memStartMB"], m["memPeakMB"], m["memPeakMB"] - m["memStartMB"], m.get("dropped"), m.get("total"), m.get("avgFPS"))
        slow = m.get("total") is not None and m["total"] < m["secs"] * 10
        (rep["warn"] if m["memPeakMB"] - m["memStartMB"] > 3000 or slow else rep["info"]).append(line)

    # ---------- multicam ----------
    segs = r["plan"].get("segments") or []
    camV = r["plan"].get("camV") or []
    if segs and camV:
        wrong, none_, multi = 0, 0, 0
        for n in samples:
            o = inv(n)
            want = next((s["cam"] for s in segs if s["start"] <= o < s["end"]), None)
            vis = [v for v in camV if v < len(res.tracks["video"]) and res.at("video", v, n * fps, need_enabled=True)]
            if not vis:
                none_ += 1
            elif len(vis) > 1:
                multi += 1
            elif want is not None and vis[0] != want:
                wrong += 1
        if none_ or multi or wrong:
            rep["fail"].append("multicam: %d samples no camera, %d several cameras, %d wrong camera (of %d)" % (none_, multi, wrong, len(samples)))
        else:
            rep["info"].append("multicam: one correct camera at all %d samples" % len(samples))

    # ---------- markers ----------
    sm = [m for m in src.markers if m[0] >= 0]
    if sm:
        rm = {round(m[0]): m for m in res.markers}
        lost, moved_bad = [], []
        for i, o, name in sm:
            t = i / fps
            want = round(fwd(t) * fps)      # inside a removed region -> the cut point
            got = min(res.markers, key=lambda m: abs(m[0] - want), default=None)
            if not got or abs(got[0] - want) > 1:
                moved_bad.append("%s want %d got %s" % (name, want, got and got[0]))
        if len(res.markers) < len(sm):
            rep["warn"].append("markers: %d of %d missing in result" % (len(sm) - len(res.markers), len(sm)))
        if moved_bad:
            rep["fail"].append("markers misplaced: " + "; ".join(moved_bad))
        rep["info"].append("markers: %d original, %d in result" % (len(sm), len(res.markers)))

    # ---------- effects ----------
    miss = 0
    for kind in ("video", "audio"):
        for ti, t in enumerate(res.tracks[kind]):
            for c in t["items"]:
                if c.nest_id:
                    continue
                o = inv(c.start / fps) * fps + 0.25
                orig = next((x for x in (src.tracks[kind][ti]["items"] if ti < len(src.tracks[kind]) else []) if x.start <= o < x.end), None)
                IGN = {"Audio Levels", "?"}
                if orig and sorted(x for x in orig.filters if x not in IGN) != sorted(x for x in c.filters if x not in IGN):
                    miss += 1
                    if miss == 1:
                        rep["fail"].append("effects differ on %s%d '%s' at %.2fs: %s vs original %s" % (kind[0].upper(), ti + 1, c.name, c.start / fps, c.filters, orig.filters))
    # ---------- transitions ----------
    st = sum(len(t["trans"]) for k in src.tracks for t in src.tracks[k])
    rt = sum(len(t["trans"]) for k in res.tracks for t in res.tracks[k])
    if st:
        (rep["warn"] if rt < st else rep["info"]).append("transitions: %d original, %d in result" % (st, rt))
    return rep


def main():
    ids = sys.argv[1:]
    results = json.load(open(os.path.join(RES, "results.json"), encoding="utf8"))
    reports = [check(r) for r in results if not ids or r["id"] in ids]
    json.dump(reports, open(os.path.join(RES, "verify.json"), "w"), indent=1)
    for rp in reports:
        status = "FAIL" if rp["fail"] else ("warn" if rp["warn"] else "ok")
        print("%-5s %s" % (rp["id"], status))
        for k in ("fail", "warn", "info"):
            for m in rp[k]:
                print("      %-4s %s" % (k, m))


if __name__ == "__main__":
    main()
