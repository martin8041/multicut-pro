"""MultiCut Pro -- non-speech sound finder (coughs, throat clears, sneezes).

usage: python sounds.py input.wav output.json [--device cuda] [--threshold 0.3]

input: 16 kHz mono 16-bit WAV (one person's mic). Classifies 1 s windows
(every 0.25 s) with an AudioSet model (MIT AST) -- only windows with some
sound in them -- and writes
  {"events": [{"s", "e", "label", "score", "speech"}]}
"s"/"e" are tightened to the loud part of the sound. Prints "STATUS ..."
and "PROGRESS 0-1" lines for the panel.
"""
import argparse
import json
import os
import sys
import wave

import numpy as np

MODEL = "MIT/ast-finetuned-audioset-10-10-0.4593"
SR = 16000
WIN, HOP = 1.0, 0.25
KINDS = {"Cough": "cough", "Throat clearing": "throat", "Sneeze": "sneeze"}


def say(kind, msg):
    print(f"{kind} {msg}", flush=True)


def read_wav(p):
    with wave.open(p, "rb") as w:
        if w.getframerate() != SR or w.getsampwidth() != 2:
            raise SystemExit(f"expected 16 kHz 16-bit WAV, got {w.getframerate()} Hz / {8 * w.getsampwidth()} bit")
        x = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
        if w.getnchannels() > 1:
            x = x.reshape(-1, w.getnchannels()).mean(1)
    return x


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--threshold", type=float, default=0.3)
    ap.add_argument("--batch", type=int, default=48)
    a = ap.parse_args()

    import torch
    from transformers import ASTFeatureExtractor, ASTForAudioClassification

    x = read_wav(a.input)
    n = len(x)
    # loudness per 50 ms, to skip silence and to tighten events
    fh = int(0.05 * SR)
    frames = np.sqrt(np.add.reduceat(x[: n - n % fh] ** 2, np.arange(0, n - n % fh, fh)) / fh + 1e-12)
    db = 20 * np.log10(frames + 1e-9)
    floor = float(np.percentile(db, 20)) if len(db) else -90
    gate = max(floor + 15, -55)
    starts = []
    for s in np.arange(0, max(0, n / SR - WIN) + 1e-9, HOP):
        f0, f1 = int(s / 0.05), int((s + WIN) / 0.05)
        if f1 > f0 and db[f0:f1].max() > gate:
            starts.append(float(s))
    say("STATUS", f"loading sound model on {a.device}")
    dev = a.device if (a.device == "cpu" or torch.cuda.is_available()) else "cpu"
    fe = ASTFeatureExtractor.from_pretrained(MODEL)
    model = ASTForAudioClassification.from_pretrained(MODEL).to(dev).eval()
    if dev == "cuda":
        model = model.half()
    lab = model.config.id2label
    idx = {v: k for k, v in lab.items()}
    want = {k: idx[k] for k in KINDS}
    speech_i = idx["Speech"]
    say("STATUS", f"listening to {len(starts)} windows")
    hits = []  # (start, kind, score, speech)
    for b in range(0, len(starts), a.batch):
        chunk = starts[b: b + a.batch]
        clips = [x[int(s * SR): int(s * SR) + int(WIN * SR)] for s in chunk]
        feats = fe(clips, sampling_rate=SR, return_tensors="pt")["input_values"].to(dev)
        if dev == "cuda":
            feats = feats.half()
        with torch.no_grad():
            p = torch.sigmoid(model(feats).logits.float()).cpu().numpy()
        for s, row in zip(chunk, p):
            k, kid = max(want.items(), key=lambda kv: row[kv[1]])
            if row[kid] >= a.threshold:
                hits.append((s, KINDS[k], float(row[kid]), float(row[speech_i])))
        say("PROGRESS", f"{min(1.0, (b + len(chunk)) / max(1, len(starts))):.4f}")

    # overlapping windows of the same kind -> one event, tightened to the loud part
    events = []
    for s, kind, score, sp in hits:
        e = s + WIN
        last = events[-1] if events else None
        if last and last["label"] == kind and s <= last["e"]:
            last["e"] = e
            if score > last["score"]:
                last["score"], last["speech"] = score, sp
        else:
            events.append({"s": s, "e": e, "label": kind, "score": score, "speech": sp})
    for ev in events:
        f0, f1 = int(ev["s"] / 0.05), min(len(db), int(ev["e"] / 0.05))
        seg = db[f0:f1]
        if len(seg):
            loud = np.nonzero(seg >= seg.max() - 18)[0]
            ev["s"], ev["e"] = round((f0 + loud[0]) * 0.05, 3), round((f0 + loud[-1] + 1) * 0.05, 3)
        ev["score"], ev["speech"] = round(ev["score"], 3), round(ev["speech"], 3)
    with open(a.output, "w", encoding="utf-8") as f:
        json.dump({"events": events}, f)
    say("PROGRESS", "1.0")
    say("STATUS", f"done: {len(events)} sounds")
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        print(f"ERROR {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
