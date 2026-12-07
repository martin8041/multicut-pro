"""MultiCut stress suite -- visual check.

Renders the program monitor of the ORIGINAL sequence at origT and the RESULT
sequence at N = remap(origT) through Premiere itself (QE exportFramePNG), then
compares: decoded frame barcode (exact source frame) and pixel difference
(effects / keyframes / adjustment layers / opacity survive?).

usage: python test/stress/frames.py S02 S05 ...   (default: all)
"""
import json
import os
import subprocess
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
import verify as V  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
CDP = os.path.join(HERE, "..", "cdp.py")
OUT = os.path.join(V.RES, "frames")
os.makedirs(OUT, exist_ok=True)


def evalraw(js):
    path = os.path.join(OUT, "_cmd.js")
    open(path, "w", encoding="utf8").write("MCHost.evalRaw(" + json.dumps(js) + ")")
    r = subprocess.run([sys.executable, CDP, "@" + path], capture_output=True, text=True, encoding="utf8", timeout=600)
    return json.loads(r.stdout.strip() or "null")


def barcode(img):
    g = np.asarray(img.convert("L"), dtype=np.float32)
    w = g.shape[1]
    box = w // 20
    vals = [g[box // 2, k * box + box // 2] for k in range(16)]
    strip = g[2:box - 2, :16 * box]
    if strip.std() < 20:            # unreadable (blurred / covered)
        return None
    return sum(1 << k for k, v in enumerate(vals) if v > 128)


def grab(seq_id, secs, prefix):
    js = ("(function(){ $.evalFile(new File(%s)); return MCFrames.grab(%s, %s, %s, %s); })()" %
          (json.dumps(os.path.join(HERE, "frames.jsx").replace("\\", "/")), json.dumps(seq_id), json.dumps(secs),
           json.dumps(OUT.replace("\\", "/")), json.dumps(prefix)))
    return (evalraw(js) or "").split("\n")


def run(r, k=10):
    src, _ = V.load(os.path.join(V.RES, r["srcXml"]))
    res, _ = V.load(os.path.join(V.RES, r["resultXml"]))
    fps = src.fps
    inv, inside, fwd, merged = V.inverse_remap(r["plan"]["remove"], fps)
    cuts = [fwd(a) for a, b in merged]
    dur = res.dur / fps
    ns = []
    for i in range(1, 400):
        n = round((i * dur / (k + 1)) * fps) / fps + 0.5 / fps
        if n >= dur - 0.2:
            break
        if all(abs(n - c) > 3 / fps for c in cuts):
            ns.append(n)
        if len(ns) >= k:
            break
    origs = [inv(n) for n in ns]
    fa = grab(r["srcInfo"]["id"], origs, r["id"] + "_src")
    fb = grab(r["out"]["id"], ns, r["id"] + "_res")
    rows, bad = [], 0
    for n, o, a, b in zip(ns, origs, fa, fb):
        if a.startswith("MISSING") or b.startswith("MISSING"):
            rows.append((n, o, "missing frame", None, None)); bad += 1; continue
        ia, ib = Image.open(a), Image.open(b)
        if ia.size != ib.size:
            ib = ib.resize(ia.size)
        ca, cb = barcode(ia), barcode(ib)
        diff = float(np.abs(np.asarray(ia.convert("RGB"), np.float32) - np.asarray(ib.convert("RGB"), np.float32)).mean())
        # multicam deliberately shows another camera than the original's top layer: frame identity only
        ok = (ca == cb) if r["plan"].get("segments") else (diff < 6 and ca == cb)
        if not ok and (ca is None or cb is None) and diff < 3:
            ok = True      # barcode unreadable (heavy blur) but the pictures match
        bad += 0 if ok else 1
        rows.append((round(n, 3), round(o, 3), "ok" if ok else "DIFF", (ca, cb), round(diff, 1)))
    return bad, rows


def main():
    ids = sys.argv[1:]
    results = json.load(open(os.path.join(V.RES, "results.json"), encoding="utf8"))
    rep = {}
    for r in results:
        if (ids and r["id"] not in ids) or not r.get("resultXml"):
            continue
        bad, rows = run(r)
        rep[r["id"]] = {"bad": bad, "rows": rows}
        print("%-5s %s (%d/%d frames differ)" % (r["id"], "ok" if not bad else "FAIL", bad, len(rows)))
        for row in rows:
            if row[2] != "ok":
                print("      result %.3fs / orig %.3fs: %s barcode %s mean diff %s" % row)
    json.dump(rep, open(os.path.join(V.RES, "frames.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
