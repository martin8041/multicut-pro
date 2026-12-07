"""MultiCut Pro -- Retake voice worker.

Runs inside the voice engine's own Python (for Qwen3-TTS: the env that has
`qwen_tts`) and stays alive so the model is loaded once:

    python retake.py --engine qwen3 --ffmpeg <ffmpeg.exe>

Reads one JSON job per line on stdin, writes one JSON reply per line on
stdout ({"id", "ok", ...} or {"id", "ok": false, "error"}); progress lines
are {"id", "progress": 0..1, "status"}. Anything else printed by libraries
goes to stderr, so stdout stays parseable.

Jobs
  {"id", "cmd": "ping"}
  {"id", "cmd": "original", "pieces": [...], "len": s, "out": wav}
      the speaker's mic for the span, as heard (for the "Original" button)
  {"id", "cmd": "takes", "text", "lang", "n", "variety",
   "ref": {"pieces", "len", "text"},          voice reference (clean solo speech)
   "orig": {"pieces", "len"},                 the span on the speaker's mic
   "speech": [s, e],                          where the old words are inside the span
   "tone": [{"pieces", "len"}, ...],          quiet moments on this mic (room tone)
   "maxRate": 1.15, "outDir"}
      -> {"takes": [{"file", "voice", "natural", "rate", "at", "fits", "over"}]}
         file  = the whole span: room tone bed + the new words (what gets placed)
         voice = just the new words (for previews / lip sync check)
  {"id", "cmd": "bed", "orig": {...}, "tone": [...], "len", "out"}
      room tone for another mic over the span (removes the old line's bleed)
  {"id", "cmd": "quit"}

A piece is {"path", "stream", "channel"|null, "srcIn", "dur", "at", "speed"}:
`dur` timeline seconds of media `path` starting at media time `srcIn`, placed
`at` seconds into the output.
"""
import argparse
import json
import math
import os
import subprocess
import sys
import time

import numpy as np
import soundfile as sf

SR = 48000          # what gets placed on the timeline
REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr          # library chatter must not corrupt the protocol

LANGS = {'en': 'English', 'zh': 'Chinese', 'ja': 'Japanese', 'ko': 'Korean', 'de': 'German', 'fr': 'French',
         'ru': 'Russian', 'pt': 'Portuguese', 'es': 'Spanish', 'it': 'Italian'}


def reply(obj):
    REAL_STDOUT.write(json.dumps(obj) + '\n')
    REAL_STDOUT.flush()


# ── audio in / out ─────────────────────────────────────────────────
def tempo_chain(speed):
    # atempo takes 0.5..2 per stage
    out, s = [], float(speed)
    while s > 2.0:
        out.append('atempo=2.0'); s /= 2.0
    while s < 0.5:
        out.append('atempo=0.5'); s /= 0.5
    if abs(s - 1) > 1e-4:
        out.append('atempo=%.6f' % s)
    return out


def load_pieces(ffmpeg, pieces, length, sr=SR):
    total = max(1, int(round(length * sr)))
    acc = np.zeros(total, np.float32)
    for p in pieces or []:
        speed = p.get('speed') or 1.0
        af = []
        if p.get('channel') is not None:
            af.append('pan=mono|c0=c%d' % int(p['channel']))
        af += tempo_chain(speed)
        args = [ffmpeg, '-v', 'error', '-nostdin', '-ss', '%.6f' % max(0.0, p['srcIn']), '-t', '%.6f' % (p['dur'] * speed),
                '-i', p['path'], '-map', '0:a:%d' % int(p.get('stream') or 0)]
        if af:
            args += ['-af', ','.join(af)]
        args += ['-ac', '1', '-ar', str(sr), '-f', 'f32le', '-']
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=0x08000000 if os.name == 'nt' else 0)
        if r.returncode:
            raise RuntimeError('ffmpeg could not read %s: %s' % (os.path.basename(p['path']), r.stderr.decode('utf8', 'replace').strip()[-300:]))
        x = np.frombuffer(r.stdout, np.float32)
        a = int(round(p['at'] * sr))
        n = min(len(x), total - a, int(round(p['dur'] * sr)) + 1)
        if a < 0:
            x, n, a = x[-a:], n + a, 0
        if n > 0:
            acc[a:a + n] += x[:n]
    return acc


def resample(x, sr_in, sr_out):
    if sr_in == sr_out:
        return x.astype(np.float32)
    try:
        import soxr
        return soxr.resample(x, sr_in, sr_out).astype(np.float32)
    except ImportError:
        from scipy.signal import resample_poly
        g = math.gcd(int(sr_in), int(sr_out))
        return resample_poly(x, sr_out // g, sr_in // g).astype(np.float32)


def stretch(ffmpeg, x, rate):
    """Speed up by `rate` (>1 = shorter) keeping the pitch: rubberband if this
    ffmpeg has it, else atempo (WSOLA)."""
    if abs(rate - 1) < 0.005:
        return x
    import tempfile
    d = tempfile.mkdtemp(prefix='mc_rt_')
    src, dst = os.path.join(d, 'a.wav'), os.path.join(d, 'b.wav')
    sf.write(src, x, SR)
    for af in ('rubberband=tempo=%.5f:pitchq=quality:transients=smooth' % rate, ','.join(tempo_chain(rate))):
        r = subprocess.run([ffmpeg, '-v', 'error', '-nostdin', '-y', '-i', src, '-af', af, dst],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=0x08000000 if os.name == 'nt' else 0)
        if r.returncode == 0 and os.path.exists(dst):
            y, _ = sf.read(dst, dtype='float32')
            break
    else:
        raise RuntimeError('time-stretch failed')
    for f in (src, dst):
        try: os.remove(f)
        except OSError: pass
    try: os.rmdir(d)
    except OSError: pass
    return y


def frames_db(x, sr=SR, win=0.02):
    n = max(1, int(sr * win))
    m = len(x) // n
    if m == 0:
        return np.array([-120.0])
    e = np.sqrt(np.mean(x[:m * n].reshape(m, n) ** 2, axis=1) + 1e-12)
    return 20 * np.log10(e + 1e-9)


def trim_silence(x, sr=SR, rel_db=-38.0, pad=0.04):
    """Cut the take's silent head and tail (relative to its own peak level)."""
    db = frames_db(x, sr)
    on = np.where(db > db.max() + rel_db)[0]
    if not len(on):
        return x
    n = int(sr * 0.02)
    a = max(0, on[0] * n - int(pad * sr))
    b = min(len(x), (on[-1] + 1) * n + int(pad * sr))
    return x[a:b]


def speech_rms(x, sr=SR):
    """RMS over the loud (speech) frames only."""
    db = frames_db(x, sr)
    if db.max() < -80:
        return 0.0
    keep = db > db.max() - 25
    lin = 10 ** (db[keep] / 20)
    return float(np.sqrt(np.mean(lin ** 2)))


def fade(n, sr=SR, kind='in'):
    t = np.linspace(0, 1, max(1, n), dtype=np.float32)
    w = np.sin(t * np.pi / 2) ** 2
    return w if kind == 'in' else w[::-1]


def tone_bed(ffmpeg, tones, length, sr=SR):
    """Room tone for `length` s: the quiet moments joined and looped with
    crossfades. None when there is no quiet moment to learn from."""
    parts = []
    for t in tones or []:
        y = load_pieces(ffmpeg, t['pieces'], t['len'], sr)
        if len(y) > sr * 0.15:
            parts.append(y)
    if not parts:
        return None
    xf = int(sr * 0.05)
    loop = parts[0]
    for y in parts[1:]:
        loop = join(loop, y, xf)
    out = loop
    while len(out) < int(length * sr) + xf:
        out = join(out, loop, xf)
    return out[:int(round(length * sr))].astype(np.float32)


def join(a, b, xf):
    xf = min(xf, len(a) // 2, len(b) // 2)
    if xf <= 0:
        return np.concatenate([a, b])
    mid = a[-xf:] * fade(xf, kind='out') + b[:xf] * fade(xf, kind='in')
    return np.concatenate([a[:-xf], mid, b[xf:]])


def edge_blend(bed, orig, sr=SR, ms=40):
    """Start and end on the original's own audio, crossfading into the bed:
    no click and no change of noise floor at the cut."""
    n = min(int(sr * ms / 1000), len(bed) // 4)
    if n <= 0 or orig is None or len(orig) < len(bed):
        return bed
    out = bed.copy()
    out[:n] = orig[:n] * fade(n, kind='out') + bed[:n] * fade(n, kind='in')
    out[-n:] = orig[len(bed) - n:len(bed)] * fade(n, kind='in') + bed[-n:] * fade(n, kind='out')
    return out


# ── voice engines ──────────────────────────────────────────────────
class Qwen3:
    REPO = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base'

    def __init__(self):
        import torch
        from qwen_tts import Qwen3TTSModel
        self.torch = torch
        self.m = Qwen3TTSModel.from_pretrained(self.REPO, device_map='cuda', dtype=torch.bfloat16)

    def speak(self, text, lang, ref_wav, ref_sr, ref_text, n, variety):
        prompt = self.m.create_voice_clone_prompt(ref_audio=(ref_wav, ref_sr), ref_text=ref_text)
        temp = 0.55 + 0.5 * max(0.0, min(1.0, variety))
        wavs, sr = self.m.generate_voice_clone(text=[text] * n, language=lang, voice_clone_prompt=prompt * n,
                                               do_sample=True, temperature=temp, top_p=0.9)
        return [np.asarray(w, np.float32) for w in wavs], sr

    def unload(self):
        del self.m
        self.torch.cuda.empty_cache()


ENGINES = {'qwen3': Qwen3}


class Similarity:
    """Speaker match of a take against the reference (WavLM x-vectors,
    cosine). Optional: None when the model isn't available."""
    REPO = 'microsoft/wavlm-base-plus-sv'

    def __init__(self):
        self.ok = False
        try:
            import torch
            from transformers import AutoFeatureExtractor, WavLMForXVector
            self.torch = torch
            self.fe = AutoFeatureExtractor.from_pretrained(self.REPO)
            self.m = WavLMForXVector.from_pretrained(self.REPO).to('cuda').eval()
            self.ok = True
        except Exception as e:
            print('[retake] no speaker-match scores: %s' % e, file=sys.stderr)

    def embed(self, x16):
        with self.torch.no_grad():
            inp = self.fe([x16], sampling_rate=16000, return_tensors='pt', padding=True).to('cuda')
            e = self.m(**inp).embeddings[0]
            return self.torch.nn.functional.normalize(e, dim=-1)

    def scores(self, ref16, takes16):
        if not self.ok:
            return [None] * len(takes16)
        r = self.embed(ref16)
        return [round(float((self.embed(t) * r).sum()), 4) for t in takes16]


_sim = None


def similarity():
    global _sim
    if _sim is None:
        _sim = Similarity()
    return _sim


# ── jobs ───────────────────────────────────────────────────────────
def clean_text(t):
    import re
    t = re.sub(r'[*_#`~<>\[\]{}|]', '', t).replace('…', ',').replace('—', ', ')
    return re.sub(r'\s+', ' ', t).strip()


def job_takes(eng, ffmpeg, j):
    jid = j['id']
    reply({'id': jid, 'progress': 0.02, 'status': 'Reading the voice reference'})
    ref = load_pieces(ffmpeg, j['ref']['pieces'], j['ref']['len'], 24000)
    # silence around the reference makes the model ramble (or crash): keep
    # just the speech, at most 20 s (the transcript covers all of it)
    ref = trim_silence(ref, 24000, rel_db=-45.0, pad=0.08)[:24000 * 20]
    if len(ref) < 24000 * 2:
        raise ValueError('the voice reference is under 2 s of speech')
    orig = load_pieces(ffmpeg, j['orig']['pieces'], j['orig']['len'])
    span = len(orig) / SR
    s0, s1 = j['speech']
    lead = max(0.0, s0)
    tail_room = 0.08
    room = span - lead - tail_room             # from where the old words began to (nearly) the end
    room_all = span - 0.05 - tail_room          # starting right after the In point
    target_rms = speech_rms(orig[int(s0 * SR):int(s1 * SR)]) or speech_rms(orig)
    bed = tone_bed(ffmpeg, j.get('tone'), span)
    if bed is None:
        bed = np.zeros_like(orig)
    bed = edge_blend(bed, orig)

    n = max(1, min(6, int(j.get('n') or 3)))
    reply({'id': jid, 'progress': 0.1, 'status': 'Speaking %d take%s' % (n, 's' if n > 1 else '')})
    t0 = time.time()
    wavs, sr = eng.speak(clean_text(j['text']), LANGS.get(j.get('lang') or '', 'Auto'), ref, 24000,
                         clean_text(j['ref']['text']), n, float(j.get('variety', 0.4)))
    reply({'id': jid, 'progress': 0.85, 'status': 'Fitting the takes (%.0f s)' % (time.time() - t0)})

    os.makedirs(j['outDir'], exist_ok=True)
    # used takes are project media: a name must never come round again
    # (date + time + random), or a later take would overwrite one on the timeline
    import uuid
    stamp = time.strftime('%Y%m%d_%H%M%S') + '_' + uuid.uuid4().hex[:6]
    max_rate = float(j.get('maxRate') or 1.15)
    takes = []
    for k, w in enumerate(wavs):
        v = trim_silence(resample(w, sr, SR))
        natural = len(v) / SR
        at, rate, over = lead, 1.0, 0.0
        if natural > room:
            if natural <= room_all:
                at = max(0.05, span - tail_room - natural)           # start a little earlier, no stretch
            elif natural / room_all <= max_rate:
                rate, at = natural / room_all, 0.05
                v = stretch(ffmpeg, v, rate)
            else:
                rate, at = max_rate, 0.05
                v = stretch(ffmpeg, v, rate)
                over = len(v) / SR - room_all
        g = target_rms / max(1e-6, speech_rms(v))
        v = v * min(g, 8.0)
        peak = float(np.max(np.abs(v))) if len(v) else 0
        if peak > 0.98:
            v *= 0.98 / peak
        e = min(len(v), int(16e-3 * SR))
        if e:
            v[:e] *= fade(e, kind='in'); v[-e:] *= fade(e, kind='out')
        out = bed.copy()
        a = int(round(at * SR))
        m = min(len(v), len(out) - a)
        out[a:a + m] += v[:m]
        base = os.path.join(j['outDir'], 'take_%s_%d' % (stamp, k + 1))
        sf.write(base + '.wav', out, SR, subtype='PCM_24')
        sf.write(base + '.voice.wav', v, SR, subtype='PCM_24')
        takes.append({'file': base + '.wav', 'voice': base + '.voice.wav', 'natural': round(natural, 3),
                      'rate': round(rate, 4), 'at': round(at, 3), 'fits': over <= 0.0, 'over': round(over, 3),
                      'len': round(len(v) / SR, 3), '_v': v})
    reply({'id': jid, 'progress': 0.93, 'status': 'Comparing the takes with the real voice'})
    try:
        sc = similarity().scores(resample(ref, 24000, 16000), [resample(t['_v'], SR, 16000) for t in takes])
    except Exception as e:
        print('[retake] scoring failed: %s' % e, file=sys.stderr)
        sc = [None] * len(takes)
    for t, s in zip(takes, sc):
        t['match'] = s
        del t['_v']
    return {'takes': takes, 'refLen': round(len(ref) / 24000, 2)}


def job_bed(ffmpeg, j):
    orig = load_pieces(ffmpeg, j['orig']['pieces'], j['orig']['len'])
    bed = tone_bed(ffmpeg, j.get('tone'), len(orig) / SR)
    if bed is None:
        bed = orig * 0.03          # nothing quiet to learn from: the old audio, far down
    bed = edge_blend(bed, orig)
    sf.write(j['out'], bed, SR, subtype='PCM_24')
    return {'file': j['out']}


def job_original(ffmpeg, j):
    x = load_pieces(ffmpeg, j['pieces'], j['len'])
    sf.write(j['out'], x, SR, subtype='PCM_24')
    return {'file': j['out']}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--engine', default='qwen3')
    ap.add_argument('--ffmpeg', required=True)
    args = ap.parse_args()
    eng = None
    reply({'ready': True, 'engine': args.engine})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            j = json.loads(line)
        except ValueError:
            continue
        jid = j.get('id')
        try:
            cmd = j.get('cmd')
            if cmd == 'quit':
                reply({'id': jid, 'ok': True})
                break
            if cmd == 'ping':
                res = {'loaded': eng is not None}
            elif cmd == 'takes':
                if eng is None:
                    reply({'id': jid, 'progress': 0.01, 'status': 'Loading the voice model (first time only)'})
                    t0 = time.time()
                    eng = ENGINES[args.engine]()
                    reply({'id': jid, 'progress': 0.02, 'status': 'Voice model ready in %.0f s' % (time.time() - t0)})
                res = job_takes(eng, args.ffmpeg, j)
            elif cmd == 'bed':
                res = job_bed(args.ffmpeg, j)
            elif cmd == 'original':
                res = job_original(args.ffmpeg, j)
            elif cmd == 'unload':
                if eng is not None:
                    eng.unload(); eng = None
                res = {'loaded': False}
            else:
                raise ValueError('unknown command %r' % cmd)
            res.update({'id': jid, 'ok': True})
            reply(res)
        except Exception as e:          # report and keep serving
            import traceback
            traceback.print_exc()
            reply({'id': jid, 'ok': False, 'error': '%s: %s' % (type(e).__name__, e)})
    sys.stderr.flush()
    os._exit(0)          # CEP: a lingering interpreter can keep the pipe open


if __name__ == '__main__':
    main()
