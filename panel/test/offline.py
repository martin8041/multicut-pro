"""Offline XML-engine tests -- no Premiere needed (a few seconds).

Each fixture is a real stress scenario: Premiere's own export of the source
sequence plus the exact engine options the panel used. The engine runs under
Node and its output is checked with the same verifier as the live suite
(sync on every track, speech vs ground truth, multicam, fillers, bleeps,
markers, effects, transitions).

  python test/offline.py             run
  python test/offline.py --update    refresh fixtures from the last live run
                                     (~/Documents/MultiCutTests/results)
"""
import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures", "xmeml")
LIVE = os.path.join(os.path.expanduser("~"), "Documents", "MultiCutTests")
KEEP = ("id", "seq", "steps", "srcXml", "plan", "xmlOpts", "fillerTruth", "srcInfo")


def update():
    res = json.load(open(os.path.join(LIVE, "results", "results.json"), encoding="utf8"))
    os.makedirs(os.path.join(FIX, "results"), exist_ok=True)
    os.makedirs(os.path.join(FIX, "media"), exist_ok=True)
    shutil.copy(os.path.join(LIVE, "media", "truth.json"), os.path.join(FIX, "media", "truth.json"))
    out = []
    for r in res:
        if not r.get("xmlOpts") or not r.get("srcXml") or r.get("error"):
            continue
        shutil.copy(os.path.join(LIVE, "results", r["srcXml"]), os.path.join(FIX, "results", r["srcXml"]))
        out.append({k: r[k] for k in KEEP if k in r})
    json.dump(out, open(os.path.join(FIX, "results", "fixtures.json"), "w", encoding="utf8"), indent=1)
    print("fixtures: %d scenario(s) -> %s" % (len(out), FIX))


def run():
    fx = json.load(open(os.path.join(FIX, "results", "fixtures.json"), encoding="utf8"))
    tmp = os.path.join(FIX, "results", "_out")
    os.makedirs(tmp, exist_ok=True)
    jobs = [{"src": os.path.join(FIX, "results", r["srcXml"]), "opts": r["xmlOpts"],
             "out": os.path.join(tmp, r["id"] + "_offline.xml")} for r in fx]
    jp = os.path.join(tmp, "jobs.json")
    json.dump(jobs, open(jp, "w", encoding="utf8"))
    p = subprocess.run(["node", os.path.join(HERE, "xmeml_cli.js"), jp], capture_output=True, text=True, encoding="utf8")
    errs = {}
    for line in p.stdout.splitlines():
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if o.get("error"):
            errs[os.path.basename(o["out"]).split("_offline")[0]] = o["error"]
    os.environ["MC_STRESS_RESULTS"] = os.path.join(FIX, "results")
    sys.path.insert(0, os.path.join(HERE, "stress"))
    import verify as V
    ok = True
    for r in fx:
        if r["id"] in errs:
            ok = False
            print("%-5s FAIL engine error: %s" % (r["id"], errs[r["id"]].splitlines()[0]))
            continue
        rr = dict(r, offline=True, resultXml=os.path.join("_out", r["id"] + "_offline.xml"))
        rp = V.check(rr)
        st = "FAIL" if rp["fail"] else ("warn" if rp["warn"] else "ok")
        ok = ok and not rp["fail"]
        print("%-5s %s" % (r["id"], st))
        for k in ("fail", "warn"):
            for m in rp[k]:
                print("      %-4s %s" % (k, m))
    print("offline: %d scenario(s), %s" % (len(fx), "all passed" if ok else "FAILURES"))
    return ok


if __name__ == "__main__":
    if "--update" in sys.argv:
        update()
    else:
        sys.exit(0 if run() else 1)
