"""MultiCut Pro -- one-command test suite.

  python test/run_all.py                 offline engine tests + every Premiere scenario
  python test/run_all.py S03 S20         only these scenarios (offline tests still run)
  python test/run_all.py --offline       offline engine tests only (no Premiere needed)
  python test/run_all.py --no-frames     skip the rendered-frame comparison (faster)

Live part (Premiere running, MultiCut panel open on debug port 8095):
saves the open project, backs up the panel settings, opens the stress
project, runs the scenarios through the real Run button, verifies the
results (sync / speech / multicam / fillers / bleeps / markers / effects),
compares rendered frames, then restores the settings and reopens your
project. Exit code 0 = everything passed.
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PANEL = os.path.dirname(HERE)
TESTS = os.path.join(os.path.expanduser("~"), "Documents", "MultiCutTests")
STRESS = os.path.join(TESTS, "mc_stress.prproj").replace("\\", "/")
CFG_BACKUP = os.path.join(TESTS, "user_cfg_backup.json").replace("\\", "/")
sys.path.insert(0, os.path.join(HERE, "stress"))


def cdp(expr, timeout=600):
    path = os.path.join(TESTS, "results", "_runall.js")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w", encoding="utf8").write(expr)
    r = subprocess.run([sys.executable, os.path.join(HERE, "cdp.py"), "@" + path, "--timeout", str(timeout)],
                       capture_output=True, text=True, encoding="utf8", timeout=timeout + 30)
    if r.returncode:
        raise RuntimeError("panel: " + (r.stdout + r.stderr).strip()[:500])
    out = r.stdout.strip()
    try:
        return json.loads(out)
    except ValueError:
        return out


def host(js, timeout=600):
    return cdp("MCHost.evalRaw(" + json.dumps(js) + ")", timeout)


def offline():
    print("== retake tests")
    retake_ok = subprocess.run(["node", os.path.join(HERE, "retake.test.js")], cwd=PANEL).returncode == 0
    print("== unit tests")
    ok = all(subprocess.run(["node", os.path.join(HERE, t)], cwd=PANEL).returncode == 0
             for t in ("multicam.test.js", "subtitles.test.js", "coughs.test.js", "fillers.test.js", "subs.test.js", "tlcheck.test.js", "silence.test.js", "stereo.test.js", "asr.test.js", "feedback.test.js", "license.test.js", "download.test.js"))
    release_checks = [subprocess.run(["node", os.path.join(HERE, t)], cwd=PANEL).returncode
                      for t in ("cloud.test.js", "build.test.js")]
    ok = ok and all(code == 0 for code in release_checks)
    print("== offline engine tests")
    if not os.path.exists(os.path.join(HERE, "fixtures", "xmeml", "results", "fixtures.json")):
        print("   no fixtures yet -- run the live suite, then: python test/offline.py --update")
        return ok and retake_ok
    r = subprocess.run([sys.executable, os.path.join(HERE, "offline.py")], cwd=PANEL)
    return ok and retake_ok and r.returncode == 0


def live(ids, frames):
    import verify as V
    print("== Premiere scenarios" + (" " + " ".join(ids) if ids else " (all)"))
    try:
        user_proj = host("app.project.path", 30)
    except Exception as e:
        print("   Premiere / panel not reachable (%s) -- skipped" % e)
        return None
    cdp("(()=>{const fs=window.cep_node.require('fs'); fs.writeFileSync(%s, localStorage.getItem('MultiCutPro.v3')||''); return 'ok'})()" % json.dumps(CFG_BACKUP), 30)
    ok = True
    try:
        if "mc_stress" not in user_proj:
            host('app.project.save(); app.openDocument(%s, true, true, true); app.project.path' % json.dumps(STRESS), 300)
        cdp("(()=>{window.__stressOnly=%s; return 'ok'})()" % (json.dumps(ids) if ids else "null"), 30)
        t0 = time.time()
        out = cdp(open(os.path.join(HERE, "stress", "run.js"), encoding="utf8").read(), 3600)
        print("   ran in %.0fs" % (time.time() - t0))
        for line in out if isinstance(out, list) else [out]:
            print("   " + str(line))
    finally:
        try:
            cdp("(()=>{delete window.__stressOnly; const v=window.cep_node.require('fs').readFileSync(%s,'utf8'); if (v) localStorage.setItem('MultiCutPro.v3', v); if (window.MCTest && MCTest.reloadCfg) MCTest.reloadCfg(); return 'ok'})()" % json.dumps(CFG_BACKUP), 30)
        except Exception as e:
            print("   WARNING: settings not restored (%s) -- copy %s back by hand" % (e, CFG_BACKUP))
    results = [r for r in json.load(open(os.path.join(V.RES, "results.json"), encoding="utf8")) if not ids or r["id"] in ids]
    print("== verify")
    rows = {}
    for r in results:
        rp = V.check(r)
        st = "FAIL" if rp["fail"] else ("warn" if rp["warn"] else "ok")
        rows[r["id"]] = [st, ""]
        if rp["fail"]:
            ok = False
        print("%-5s %s" % (r["id"], st))
        for k in ("fail", "warn"):
            for m in rp[k]:
                print("      %-4s %s" % (k, m))
        for m in rp["info"]:
            if m.startswith(("fillers", "bleeps", "playback")):
                print("      info %s" % m)
    if frames:
        import frames as Fr
        print("== rendered frames")
        for r in results:
            if not r.get("resultXml"):
                continue
            bad, fr = Fr.run(r)
            rows[r["id"]][1] = "%d/%d frames differ" % (bad, len(fr))
            if bad:
                ok = False
                print("%-5s FAIL %d/%d frames differ" % (r["id"], bad, len(fr)))
    try:
        if "mc_stress" not in user_proj:
            host('app.project.save(); app.openDocument(%s, true, true, true); app.project.path' % json.dumps(user_proj.replace("\\", "/")), 300)
    except Exception as e:
        print("   WARNING: couldn't reopen %s (%s)" % (user_proj, e))
    print("== summary")
    for k, (st, fr) in rows.items():
        print("   %-5s %-4s %s" % (k, st, fr))
    return ok


def main():
    args = sys.argv[1:]
    ids = [a for a in args if not a.startswith("--")]
    ok = offline()
    if "--offline" not in args:
        lv = live(ids, "--no-frames" not in args)
        ok = ok and lv is not False
    print("\nALL PASSED" if ok else "\nFAILURES -- see above")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
