"""MultiCut Pro -- what can this PC run locally?

usage: python syscheck.py   -> prints one JSON object:
  {"gpu": name|null, "vram_gb": n, "cuda_whisper": bool, "cpu": name, "cores": n,
   "ram_gb": n, "faster_whisper": version|null, "sound_model": bool, "os": ...}
"""
import json
import os
import platform
import subprocess


def ram_gb():
    try:
        import ctypes

        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("sullAvailExtendedVirtual", ctypes.c_ulonglong)]
        m = MS(); m.dwLength = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return round(m.ullTotalPhys / 2 ** 30, 1)
    except Exception:
        try:
            return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2 ** 30, 1)
        except Exception:
            return None


def gpu():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10).stdout.strip().splitlines()
        if out:
            name, mem = [x.strip() for x in out[0].split(",")]
            return name, round(float(mem) / 1024, 1)
    except Exception:
        pass
    return None, 0


def main():
    r = {"os": platform.platform(), "cpu": platform.processor() or platform.machine(), "cores": os.cpu_count(),
         "ram_gb": ram_gb()}
    r["gpu"], r["vram_gb"] = gpu()
    try:
        import faster_whisper
        r["faster_whisper"] = faster_whisper.__version__
    except Exception:
        r["faster_whisper"] = None
    try:
        import ctranslate2
        r["cuda_whisper"] = ctranslate2.get_cuda_device_count() > 0
    except Exception:
        r["cuda_whisper"] = False
    try:
        import importlib.util
        r["sound_model"] = bool(importlib.util.find_spec("torch") and importlib.util.find_spec("transformers"))
    except Exception:
        r["sound_model"] = False
    print(json.dumps(r), flush=True)


if __name__ == "__main__":
    main()
