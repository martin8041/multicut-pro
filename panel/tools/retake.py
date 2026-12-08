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
    total = len(orig) / SR
    # orig may run past the selected line into the pause after it ("extra"):
    # a longer take may use that pause instead of being squeezed
    span = min(total, float(j.get('spanLen') or total))
    fps = float(j.get('fps') or 0)
    s0, s1 = j['speech']
    lead = max(0.0, s0)
    tail_room = 0.08
    room = span - lead - tail_room             # from where the old words began to (nearly) the end
    room_all = span - 0.05 - tail_room          # starting right after the In point
    room_ext = total - 0.05 - tail_room         # ...and on into the pause after the line
    target_rms = speech_rms(orig[int(s0 * SR):int(s1 * SR)]) or speech_rms(orig)
    bed = tone_bed(ffmpeg, j.get('tone'), total)
    if bed is None:
        bed = np.zeros_like(orig)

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
            elif natural <= room_ext - (lead - 0.05):
                pass                                                  # run on into the pause after the line
            elif natural <= room_ext:
                at = max(0.05, total - tail_room - natural)
            elif natural / room_ext <= max_rate:
                rate, at = natural / room_ext, 0.05
                v = stretch(ffmpeg, v, rate)
            else:
                rate, at = max_rate, 0.05
                v = stretch(ffmpeg, v, rate)
                over = len(v) / SR - room_ext
        g = target_rms / max(1e-6, speech_rms(v))
        v = v * min(g, 8.0)
        peak = float(np.max(np.abs(v))) if len(v) else 0
        if peak > 0.98:
            v *= 0.98 / peak
        e = min(len(v), int(16e-3 * SR))
        if e:
            v[:e] *= fade(e, kind='in'); v[-e:] *= fade(e, kind='out')
        # the placed clip: the selected line, or as far into the pause after
        # it as this take needs (whole frames, so it lands exactly)
        used = span
        if at + len(v) / SR + tail_room > span:
            used = min(total, at + len(v) / SR + tail_room + 0.1)
            if fps > 0:
                used = min(total, np.ceil(used * fps - 1e-6) / fps)
        n_used = int(round(used * SR))
        out = edge_blend(bed[:n_used].copy(), orig[:n_used])   # start and end on the original audio
        a = int(round(at * SR))
        m = min(len(v), len(out) - a)
        out[a:a + m] += v[:m]
        base = os.path.join(j['outDir'], 'take_%s_%d' % (stamp, k + 1))
        sf.write(base + '.wav', out, SR, subtype='PCM_24')
        sf.write(base + '.voice.wav', v, SR, subtype='PCM_24')
        takes.append({'file': base + '.wav', 'voice': base + '.voice.wav', 'natural': round(natural, 3),
                      'rate': round(rate, 4), 'at': round(at, 3), 'fits': over <= 0.0, 'over': round(over, 3),
                      'len': round(len(v) / SR, 3), 'spanLen': round(used, 6), 'extended': round(max(0.0, used - span), 3), '_v': v})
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


_whisper = None


def whisper():
    global _whisper
    if _whisper is None:
        from faster_whisper import WhisperModel
        _whisper = WhisperModel('mobiuslabsgmbh/faster-whisper-large-v3-turbo', device='cuda', compute_type='float16')
    return _whisper


def job_prepare(ffmpeg, j):
    """Everything Retake needs from the audio around the line, on ONE track:
    the line's own words (to prefill the text), a clean stretch of the same
    voice nearby with its exact words (voice reference), and quiet moments
    (room tone). Only ~a minute of audio is read and transcribed.

    j: region {pieces, len} (the track from a bit before to a bit after the
    line), span [a, b] (the line, seconds into the region), lang.
    -> { text, speech: [a, b] | null, ref: {start, end, text} | null,
         tone: [{start, end}] }   (seconds into the region)"""
    jid = j['id']
    reply({'id': jid, 'progress': 0.05, 'status': 'Reading the audio around the line'})
    x = load_pieces(ffmpeg, j['region']['pieces'], j['region']['len'], 16000)
    a, b = j['span']
    reply({'id': jid, 'progress': 0.25, 'status': 'Listening to the words around the line'})
    segs, _ = whisper().transcribe(x, language=(j.get('lang') or None), word_timestamps=True, vad_filter=False,
                                   initial_prompt=None, condition_on_previous_text=False)
    words = [{'s': float(w.start), 'e': float(w.end), 'w': w.word.strip()} for s in segs for w in (s.words or []) if w.word.strip()]
    # each word's level: its loudest frames (word edges include silence)
    n20 = 320
    fr = 20 * np.log10(np.sqrt(np.mean(x[:len(x) // n20 * n20].reshape(-1, n20) ** 2, axis=1)) + 1e-9)
    for w in words:
        seg = fr[int(w['s'] / 0.02):max(int(w['s'] / 0.02) + 1, int(w['e'] / 0.02))]
        w['db'] = float(np.percentile(seg, 90)) if len(seg) else -120.0
    top = float(np.percentile([w['db'] for w in words], 90)) if words else -120.0
    inside = [w for w in words if a - 0.05 <= (w['s'] + w['e']) / 2 <= b + 0.05]
    text = ' '.join(w['w'] for w in inside).strip()
    speech = [inside[0]['s'], inside[-1]['e']] if inside else None
    line_db = float(np.median([w['db'] for w in inside])) if inside else None
    # the line sits far below what this mic usually hears loudest: it is
    # probably someone else heard faintly (wrong track picked)
    quiet = bool(line_db is not None and line_db < top - 12)

    # voice reference: short phrases near the line that SOUND LIKE the line
    # (speaker embeddings -- on a mic that hears everyone, loudness alone
    # can't tell its owner from the others), nearest first, ~10 s in all.
    # The line itself counts too: it's that voice, at that moment, on that mic.
    reply({'id': jid, 'progress': 0.6, 'status': 'Finding the clearest bits of this voice'})
    phrases, cur = [], []
    for w in words:
        if cur and (w['s'] - cur[-1]['e'] > 0.35 or cur[-1]['e'] - cur[0]['s'] > 4.0 or
                    ((cur[-1]['e'] <= a) != (w['e'] <= a)) or ((cur[-1]['s'] >= b) != (w['s'] >= b))):
            phrases.append(cur); cur = []
        cur.append(w)
    if cur: phrases.append(cur)
    sim = similarity()
    target = x[int((speech or (a, b))[0] * 16000):int((speech or (a, b))[1] * 16000)]
    refs = []
    if sim.ok and len(target) > 16000 * 0.5:
        tv = sim.embed(target)
        cands = []
        for ph in phrases:
            s0, e0 = ph[0]['s'], ph[-1]['e']
            if e0 - s0 < 0.8 or np.median([w['db'] for w in ph]) < top - 25:
                continue
            isline = a - 0.05 <= (s0 + e0) / 2 <= b + 0.05
            if not isline and not (e0 <= a - 0.2 or s0 >= b + 0.2):
                continue
            # voice match + how loud it is next to the line on this mic: on
            # a mic that hears everyone the owner is also the loudest, and the
            # two together pick the owner's own phrases (measured on a 5-mic
            # podcast against the loudest-mic truth: 6/6, 5/6 and 4/6 of the
            # top picks were the mic's owner)
            lvl = float(np.median([w['db'] for w in ph]))
            c = 9.0 if isline else float((sim.embed(x[int(s0 * 16000):int(e0 * 16000)]) * tv).sum()) + 0.03 * max(-20.0, min(5.0, lvl - (line_db if line_db is not None else lvl)))
            cands.append({'start': max(0.0, s0 - 0.05), 'end': e0 + 0.1, 'text': ' '.join(w['w'] for w in ph),
                          'score': c, 'dist': 0 if isline else min(abs(a - e0), abs(s0 - b))})
        others = sorted((c for c in cands if c['score'] < 9.0), key=lambda c: -(c['score'] - c['dist'] / 300))
        best = others[0]['score'] if others else 0
        keep = [c for c in cands if c['score'] >= 9.0] + [c for c in others if c['score'] >= best - 0.1]
        got = 0.0
        for c in keep:
            if got >= 10: break
            if got + (c['end'] - c['start']) > 14: continue
            refs.append(c); got += c['end'] - c['start']
        refs.sort(key=lambda c: c['start'])
    ref_len = sum(c['end'] - c['start'] for c in refs)
    if ref_len < 3:
        refs = []
    # room tone: the quietest stretches with no words, not digital silence
    hop = 0.05
    n = int(hop * 16000)
    db = 20 * np.log10(np.sqrt(np.mean(x[:len(x) // n * n].reshape(-1, n) ** 2, axis=1)) + 1e-9)
    busy = np.zeros(len(db), bool)
    for w in words:
        busy[max(0, int((w['s'] - 0.15) / hop)):int((w['e'] + 0.15) / hop) + 1] = True
    busy[max(0, int((a - 0.1) / hop)):int((b + 0.1) / hop) + 1] = True
    busy |= db < -85                                   # holes between clips are not room tone
    floor = np.percentile(db[~busy], 30) if (~busy).sum() > 10 else None
    tone, got = [], 0.0
    if floor is not None:
        calm = (~busy) & (db < floor + 6)
        i = 0
        while i < len(calm) and got < 2.0:
            if calm[i]:
                k = i
                while k < len(calm) and calm[k]: k += 1
                if (k - i) * hop >= 0.3:
                    ln = min((k - i) * hop, 1.5)
                    tone.append({'start': round(i * hop, 3), 'end': round(i * hop + ln, 3)}); got += ln
                i = k
            else:
                i += 1
    # the pause after the line (until anyone's next word): room for a longer take
    nxt = [w['s'] for w in words if w['s'] >= b - 0.02 and (w['s'] + w['e']) / 2 > b + 0.05]
    after = max(0.0, min(3.0, (min(nxt) if nxt else len(x) / 16000) - b - 0.1))
    return {'text': text, 'speech': speech, 'tone': tone, 'words': len(words), 'quiet': quiet, 'after': round(after, 3),
            'refs': [{'start': round(c['start'], 3), 'end': round(c['end'], 3), 'text': c['text'], 'score': round(c['score'], 3)} for c in refs]}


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
            elif cmd == 'prepare':
                res = job_prepare(args.ffmpeg, j)
            elif cmd == 'bed':
                res = job_bed(args.ffmpeg, j)
            elif cmd == 'original':
                res = job_original(args.ffmpeg, j)
            elif cmd == 'unload':
                if eng is not None:
                    eng.unload(); eng = None
                global _whisper
                _whisper = None                # frees its GPU memory too (for lip sync)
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
