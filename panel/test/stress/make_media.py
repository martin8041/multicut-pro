"""Synthetic media for the MultiCut stress suite.

Speech is band-limited noise with a syllable envelope, laid out on a known
schedule, so every cut can be checked against ground truth. Each video frame
carries a 16-bit barcode of its own frame number (top strip) so exported
frames can be decoded back to exact source frames.

usage: python test/stress/make_media.py [outdir]
"""
import json
import os
import subprocess
import sys
import wave

import numpy as np

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.expanduser("~"), "Documents", "MultiCutTests", "media")
FFMPEG = r"C:\Program Files\VoukoderPro\ffmpeg.exe"
SR = 48000
DUR = 120.0
rng = np.random.default_rng(7)
os.makedirs(OUT, exist_ok=True)


def schedule(dur, speakers):
    """Turns with deliberately varied gaps: some below the min-silence
    length (must be kept), some long (must be cut)."""
    gaps = [0.05, 0.3, 1.0, 2.5, 0.6, 0.15, 1.6, 0.4]
    t, turns, i = 1.0, [], 0
    while t < dur - 3:
        spk = speakers[i % len(speakers)] if i % 5 else speakers[(i * 7) % len(speakers)]
        d = float(rng.uniform(2.0, 7.0))
        d = min(d, dur - 1.5 - t)
        turns.append({"spk": spk, "s": round(t, 3), "e": round(t + d, 3)})
        t += d + gaps[i % len(gaps)]
        i += 1
    return turns


def speech(n):
    x = rng.standard_normal(n)
    # crude band-pass 250 Hz..3.5 kHz via FFT mask
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1 / SR)
    X[(f < 250) | (f > 3500)] = 0
    x = np.fft.irfft(X, n)
    t = np.arange(n) / SR
    env = 0.55 + 0.45 * np.sin(2 * np.pi * rng.uniform(3.5, 5.5) * t + rng.uniform(0, 6.28)) ** 2
    ramp = np.minimum(1, np.minimum(t, t[::-1]) / 0.02)      # 20 ms fades
    x = x / (np.sqrt(np.mean(x ** 2)) + 1e-9) * 10 ** (-18 / 20)
    return (x * env * ramp).astype(np.float32)


def mic_track(turns, me, dur, bleed_db=-26):
    n = int(dur * SR)
    y = (rng.standard_normal(n) * 10 ** (-72 / 20)).astype(np.float32)   # noise floor
    for tr in turns:
        a, b = int(tr["s"] * SR), int(tr["e"] * SR)
        s = speech(b - a)
        y[a:b] += s if tr["spk"] == me else s * 10 ** (bleed_db / 20)
    return y


def write_wav(path, chans):
    data = np.clip(np.stack(chans, 1), -1, 1)
    with wave.open(path, "wb") as w:
        w.setnchannels(data.shape[1]); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((data * 32767).astype("<i2").tobytes())


def barcode_filter(w):
    box = w // 20
    parts = [f"drawbox=x=0:y=0:w={w}:h={box}:color=black:t=fill"]
    for k in range(16):
        parts.append(f"drawbox=x={k * box + 2}:y=2:w={box - 4}:h={box - 4}:color=white:t=fill:enable='eq(mod(floor(n/{2 ** k}),2),1)'")
    return ",".join(parts)


def make_video(path, fps, dur, label, color, wav):
    w, h = 1280, 720
    vf = (f"drawtext=text='{label}  %{{frame_num}}':fontcolor=white:fontsize=56:x=40:y=h-100:"
          f"fontfile='C\\:/Windows/Fonts/arial.ttf'," + barcode_filter(w))
    cmd = [FFMPEG, "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c={color}:s={w}x{h}:r={fps}:d={dur}",
           "-i", wav, "-vf", vf, "-c:v", "libx264", "-preset", "ultrafast", "-g", "12", "-pix_fmt", "yuv420p",
           "-c:a", "pcm_s16le", "-t", str(dur), "-shortest", path]
    subprocess.run(cmd, check=True)


spk = ["A", "B", "C"]
turns = schedule(DUR, spk)
mics = {s: mic_track(turns, s, DUR) for s in spk}
for s in spk:
    write_wav(os.path.join(OUT, f"mic{s}.wav"), [mics[s], mics[s]])
room = sum(mics.values()) / 2
write_wav(os.path.join(OUT, "room.wav"), [room, room])
write_wav(os.path.join(OUT, "monoA.wav"), [mics["A"]])
z = np.zeros_like(mics["B"])
write_wav(os.path.join(OUT, "surroundB.wav"), [z, z, mics["B"], z, z, z])   # 5.1, speech on C

colors = {"A": "0x803020", "B": "0x206030", "C": "0x203080"}
for s in spk:
    make_video(os.path.join(OUT, f"cam{s}.mov"), "24000/1001", DUR, f"CAM {s}", colors[s], os.path.join(OUT, f"mic{s}.wav"))
make_video(os.path.join(OUT, "cam2997.mov"), "30000/1001", DUR, "29.97", "0x505050", os.path.join(OUT, "micC.wav"))
make_video(os.path.join(OUT, "cam5994.mov"), "60000/1001", DUR, "59.94", "0x605020", os.path.join(OUT, "micA.wav"))

json.dump({"sr": SR, "dur": DUR, "turns": turns, "barcode": {"bits": 16, "box_frac": 1 / 20}},
          open(os.path.join(OUT, "truth.json"), "w"), indent=1)
print(OUT, len(turns), "turns")
