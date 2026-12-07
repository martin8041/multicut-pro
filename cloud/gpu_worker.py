"""MultiCut Cloud GPU worker.

Pulls jobs from the API, runs the panel's own tools/transcribe.py or
tools/sounds.py on them (so cloud output is identical to a local
faster-whisper run) and posts the result. Run one per GPU, anywhere that can
reach the API: this PC, a rented RunPod/Vast box, a cloud VM.

usage:
  python gpu_worker.py --api https://api.example --token WORKER_TOKEN
                       [--tools <panel>/tools] [--ffmpeg ffmpeg] [--kinds transcribe,sounds]
                       [--device cuda] [--once]
Env vars MC_API / MC_WORKER_TOKEN work instead of the flags.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import threading
import urllib.error
import urllib.request
import uuid
import wave
from contextlib import contextmanager

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_TOOLS = os.path.join(os.path.expanduser("~"), "Downloads", "com.multicutpro.panel", "tools")
UA = "multicut-gpu-worker/1"
MAX_UPLOAD = 100 * 1024 * 1024
MAX_AUDIO_SECONDS = 12 * 3600
DOWNLOAD_TIMEOUT = 300
DECODE_TIMEOUT = 120


class Api:
    def __init__(self, base, token):
        self.base, self.token = base.rstrip("/"), token

    def open(self, method, path, body=None, lease=None, timeout=15):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"authorization": "Bearer " + self.token, "user-agent": UA}
        if data is not None:
            headers["content-type"] = "application/json"
        if lease:
            headers["x-job-lease"] = lease
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        return urllib.request.urlopen(req, timeout=timeout)

    def req(self, method, path, body=None, **opts):
        with self.open(method, path, body, **opts) as res:
            return None if res.status == 204 else json.load(res)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


class LeaseLost(Exception):
    pass


class JobError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class Lease:
    def __init__(self, api, job):
        self.api, self.token = api, job["lease"]
        self.path = f"/v1/worker/jobs/{job['id']}/"
        self.done, self.lost = threading.Event(), threading.Event()
        self.lock, self.child = threading.Lock(), None

    def __enter__(self):
        self.thread = threading.Thread(target=self.heartbeat, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.done.set()
        self.thread.join(timeout=16)

    def check(self):
        if self.lost.is_set():
            raise LeaseLost()

    def req(self, op, body=None, **opts):
        self.check()
        try:
            return self.api.req("POST", self.path + op, body, lease=self.token, **opts)
        except urllib.error.HTTPError as e:
            if e.code == 409:
                self.lose()
                raise LeaseLost() from e
            raise

    def heartbeat(self):
        confirmed = time.monotonic()
        while not self.done.is_set():
            try:
                self.req("heartbeat")
                confirmed = time.monotonic()
            except LeaseLost:
                return
            except Exception as e:
                log("heartbeat failed:", e)
                if time.monotonic() - confirmed >= 150:
                    self.lose()
                    return
            if self.done.wait(20):
                return

    def lose(self):
        with self.lock:
            self.lost.set()
            if self.child and self.child.poll() is None:
                self.child.kill()

    @contextmanager
    def run(self, cmd, **opts):
        with self.lock:
            self.check()
            child = self.child = subprocess.Popen(cmd, **opts)
        try:
            yield child
        finally:
            with self.lock:
                if child.poll() is None:
                    child.kill()
                self.child = None
            child.wait()
            if child.stdout:
                child.stdout.close()

    def download(self, path):
        end = time.monotonic() + DOWNLOAD_TIMEOUT
        size = 0
        try:
            with self.api.open("GET", self.path + "audio", lease=self.token) as res, open(path, "wb") as f:
                length = int(res.headers.get("content-length") or 0)
                if length > MAX_UPLOAD:
                    raise JobError("decode_failed")
                while True:
                    self.check()
                    if time.monotonic() >= end:
                        raise TimeoutError("audio download timed out")
                    chunk = res.read1(64 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_UPLOAD:
                        raise JobError("decode_failed")
                    f.write(chunk)
                if not size or (length and size != length):
                    raise IOError("audio download was incomplete")
        except urllib.error.HTTPError as e:
            if e.code == 409:
                raise LeaseLost() from e
            raise


def decode(lease, ffmpeg, src, wav):
    with open(src, "rb") as f:
        magic = f.read(12)
    if magic.startswith(b"OggS"):
        fmt = "ogg"
    elif magic.startswith(b"fLaC"):
        fmt = "flac"
    elif magic.startswith(b"RIFF") and magic[8:] == b"WAVE":
        fmt = "wav"
    else:
        raise JobError("decode_failed")
    # Decode a little past the limit so overlong media is rejected, not truncated.
    cap = MAX_AUDIO_SECONDS + 1
    max_bytes = cap * 32000 + 4096
    cmd = [ffmpeg, "-v", "error", "-xerror", "-nostdin", "-y", "-protocol_whitelist", "file",
           "-f", fmt, "-i", src, "-map", "0:a:0", "-ac", "1", "-ar", "16000",
           "-c:a", "pcm_s16le", "-t", str(cap), "-fs", str(max_bytes), wav]
    with lease.run(cmd) as child:
        try:
            code = child.wait(timeout=DECODE_TIMEOUT)
        except subprocess.TimeoutExpired as e:
            raise JobError("decode_timeout") from e
    lease.check()
    if code != 0 or os.path.getsize(wav) > max_bytes:
        raise JobError("decode_failed")
    with wave.open(os.fspath(wav), "rb") as audio:
        seconds = audio.getnframes() / audio.getframerate()
    if not seconds:
        raise JobError("decode_failed")
    if seconds > MAX_AUDIO_SECONDS:
        raise JobError("too_long")
    return seconds


def run_tool(lease, cmd, on_progress):
    """Run transcribe.py / sounds.py, forwarding PROGRESS lines."""
    # Fold stderr into stdout so model warnings can't fill a separate pipe.
    with lease.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                   encoding="utf-8", errors="replace") as child:
        done, tail = False, []
        for line in child.stdout:
            line = line.strip()
            tail = (tail + [line])[-5:]
            if line.startswith("PROGRESS "):
                on_progress(float(line.split()[1]))
            elif line.startswith("STATUS done"):
                done = True
        lease.check()
        if child.wait(timeout=10) != 0 and not done:
            raise RuntimeError(" | ".join(l for l in tail if l) or "tool failed")


def process(lease, job, a):
    jid, kind, opts = job["id"], job["kind"], job.get("opts") or {}
    with tempfile.TemporaryDirectory(prefix="mcjob_") as tmp:
        src = os.path.join(tmp, "in.audio")
        lease.download(src)
        wav = os.path.join(tmp, "in.wav")
        seconds = decode(lease, a.ffmpeg, src, wav)
        try:
            lease.req("measure", {"seconds": seconds})
        except urllib.error.HTTPError as e:
            if e.code in (400, 402):
                log(jid, "decoded audio rejected:", e.code)
                return
            raise
        out = os.path.join(tmp, "out.json")
        if kind == "transcribe":
            cmd = [sys.executable, os.path.join(a.tools, "transcribe.py"), wav, out,
                   "--model", opts.get("model", "large-v3"), "--language", opts.get("language", "auto"),
                   "--device", a.device]
            if opts.get("verbatim", True):
                cmd.append("--verbatim")
            if opts.get("hotwords"):
                cmd += ["--hotwords", opts["hotwords"]]
        elif kind == "sounds":
            cmd = [sys.executable, os.path.join(a.tools, "sounds.py"), wav, out,
                   "--device", a.device, "--threshold", str(opts.get("threshold", 0.3))]
        else:
            raise RuntimeError("unknown kind " + kind)

        last = 0.0

        def progress(f):
            nonlocal last
            if time.monotonic() - last >= 3:
                last = time.monotonic()
                try:
                    lease.req("progress", {"progress": f})
                except LeaseLost:
                    raise
                except Exception as e:
                    log("progress post failed:", e)

        t0 = time.monotonic()
        run_tool(lease, cmd, progress)
        with open(out, encoding="utf-8") as f:
            result = json.load(f)
        lease.req("result", {"result": result}, timeout=120)
        log(f"{jid} {kind} done: {seconds / 60:.1f} min of audio in {time.monotonic() - t0:.0f} s")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default=os.environ.get("MC_API", "http://127.0.0.1:8787"))
    ap.add_argument("--token", default=os.environ.get("MC_WORKER_TOKEN", ""))
    ap.add_argument("--tools", default=os.environ.get("MC_TOOLS", DEFAULT_TOOLS))
    ap.add_argument("--ffmpeg", default=os.environ.get("MC_FFMPEG", "ffmpeg"))
    ap.add_argument("--kinds", default="transcribe,sounds")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--once", action="store_true", help="handle at most one job, then exit (tests)")
    a = ap.parse_args()
    if not a.token:
        sys.exit("--token (or MC_WORKER_TOKEN) is required")
    for t in ("transcribe.py", "sounds.py"):
        if not os.path.exists(os.path.join(a.tools, t)):
            sys.exit(f"{t} not found in {a.tools} (--tools)")
    api = Api(a.api, a.token)
    name = "gpu-" + uuid.uuid4().hex[:12]
    log("worker", name, "polling", a.api, "for", a.kinds)
    idle = 1.0
    while True:
        try:
            job = api.req("POST", "/v1/worker/claim", {"worker": name, "kinds": a.kinds.split(",")})
        except Exception as e:
            log("claim failed:", e)
            time.sleep(10)
            continue
        if not job:
            if a.once:
                return
            time.sleep(idle)
            idle = min(5.0, idle * 1.5)
            continue
        idle = 1.0
        log("job", job["id"], job["kind"], f"{job['est_s'] / 60:.1f} min", "attempt", job.get("attempt"))
        with Lease(api, job) as lease:
            try:
                process(lease, job, a)
            except LeaseLost:
                log(job["id"], "lease ended")
            except Exception as e:
                log(job["id"], "job failed:", e)
                try:
                    code = e.code if isinstance(e, JobError) else "worker_failed"
                    lease.req("fail", {"code": code, "retry": not isinstance(e, JobError)})
                except LeaseLost:
                    pass
                except Exception as err:
                    log(job["id"], "fail post failed:", err)
        if a.once:
            return


if __name__ == "__main__":
    main()
