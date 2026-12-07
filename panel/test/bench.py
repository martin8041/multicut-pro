"""Stopwatch for comparing cutting tools (MultiCut vs FireCut / AutoPod / ...).

usage: python test/bench.py "FireCut silence"
Press Enter the moment you click the tool's start button, and Enter again when
it says it's done. Logs duration, Premiere's peak RAM and CPU use to
test/bench_results.csv. Doesn't talk to Premiere's script engine, so it
can't slow down or block the tool being measured.
"""
import csv
import datetime
import os
import sys
import threading
import time

import psutil

label = sys.argv[1] if len(sys.argv) > 1 else "run"
procs = [p for p in psutil.process_iter(["name"]) if p.info["name"] == "Adobe Premiere Pro.exe"]
if not procs:
    sys.exit("Premiere isn't running.")
pp = procs[0]

input(f"[{label}] Press Enter when you click Start in the tool... ")
t0 = time.time()
cpu0 = sum(pp.cpu_times()[:2])
mem0 = pp.memory_info().private / 2**30
peak = [mem0]
done = threading.Event()


def sample():
    while not done.is_set():
        try:
            peak[0] = max(peak[0], pp.memory_info().private / 2**30)
        except psutil.Error:
            break
        el = time.time() - t0
        print(f"\r  {int(el // 60)}:{int(el % 60):02d}   Premiere {peak[0]:.1f} GB peak   ", end="", flush=True)
        done.wait(0.5)


threading.Thread(target=sample, daemon=True).start()
input("  ...press Enter when it's finished.\n")
done.set()
secs = time.time() - t0
cpu = (sum(pp.cpu_times()[:2]) - cpu0) / secs
row = {"when": datetime.datetime.now().isoformat(timespec="seconds"), "label": label,
       "seconds": round(secs, 1), "ram_start_gb": round(mem0, 1), "ram_peak_gb": round(peak[0], 1),
       "avg_cpu_cores": round(cpu, 2)}
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bench_results.csv")
new = not os.path.exists(out)
with open(out, "a", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(row))
    if new:
        w.writeheader()
    w.writerow(row)
print(f"\n{label}: {secs / 60:.1f} min, Premiere peak {peak[0]:.1f} GB (+{peak[0] - mem0:.1f}), "
      f"{cpu:.1f} cores avg -> {out}")
