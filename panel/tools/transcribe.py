"""MultiCut Pro transcription helper.

usage: python transcribe.py input.wav output.json [--model large-v3]
                            [--language auto] [--device cuda] [--verbatim]
                            [--hotwords "Name One, Name Two"]
       python transcribe.py @jobs.json - [...]   several files, one model load
                            (jobs.json: [{"input": wav, "output": json}, ...];
                            prints "JOB i n" before and "JOBDONE i words" after each)

Writes {"language": "en", "duration": s, "words": [{"s","e","w","p","sp"}]}
("sp": Whisper put a space before this piece -- "O" + "'Brien" has none).
Prints "STATUS ..." and "PROGRESS 0.00-1.00" lines for the panel.
"""
import argparse
import json
import os
import sys

# Whisper tends to "clean up" disfluencies. Priming it with a prompt that
# contains fillers makes it transcribe um/uh verbatim, which filler-word
# removal depends on.
VERBATIM_PROMPT = "Umm, let me think like, hmm... Okay, here's what I'm, like, thinking. Uh, so, um, yeah."

MODEL_ALIASES = {
    "turbo": "deepdml/faster-whisper-large-v3-turbo-ct2",
    "large-v3-turbo": "deepdml/faster-whisper-large-v3-turbo-ct2",
}


def say(kind, msg):
    print(f"{kind} {msg}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--model", default="large-v3")
    ap.add_argument("--language", default="auto")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--verbatim", action="store_true")
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--hotwords", default="")
    a = ap.parse_args()

    from faster_whisper import WhisperModel

    model_name = MODEL_ALIASES.get(a.model, a.model)
    say("STATUS", f"loading model {model_name} on {a.device}")
    try:
        model = WhisperModel(model_name, device=a.device,
                             compute_type="float16" if a.device == "cuda" else "int8")
    except Exception as e:  # no CUDA -> CPU fallback
        if a.device != "cuda":
            raise
        say("STATUS", f"CUDA unavailable ({e}); falling back to CPU")
        model = WhisperModel(model_name, device="cpu", compute_type="int8")

    jobs = [{"input": a.input, "output": a.output}]
    if a.input.startswith("@"):
        with open(a.input[1:], encoding="utf-8") as f:
            jobs = json.load(f)
    common = dict(
        language=None if a.language == "auto" else a.language,
        word_timestamps=True,
        condition_on_previous_text=False,
        initial_prompt=VERBATIM_PROMPT if a.verbatim else None,
        beam_size=5,
    )
    if a.hotwords.strip():
        common["hotwords"] = a.hotwords.strip()   # names / terms to spell right
    pipe = None
    if a.device == "cuda":
        try:
            # Batched inference decodes many 30 s windows at once on the GPU --
            # several times faster on long recordings. It chunks by speech
            # (VAD) with generous padding, so short fillers stay in.
            from faster_whisper import BatchedInferencePipeline
            pipe = BatchedInferencePipeline(model=model)
        except Exception as e:  # older faster-whisper: sequential
            say("STATUS", f"batched mode unavailable ({e}); sequential")
    total = 0
    for k, job in enumerate(jobs):
        say("JOB", f"{k} {len(jobs)}")
        say("STATUS", "transcribing")
        if pipe is not None:
            segments, info = pipe.transcribe(job["input"], batch_size=a.batch, vad_filter=True,
                                             vad_parameters={"min_silence_duration_ms": 500, "speech_pad_ms": 400},
                                             **common)
            say("STATUS", f"batched x{a.batch}")
        else:
            segments, info = model.transcribe(job["input"], vad_filter=False, **common)
        duration = float(info.duration or 0) or 1.0
        words = []
        for seg in segments:
            for w in (seg.words or []):
                words.append({"s": round(w.start, 3), "e": round(w.end, 3),
                              "w": w.word.strip(), "p": round(w.probability, 3),
                              "sp": w.word[:1].isspace()})
            say("PROGRESS", f"{min(1.0, seg.end / duration):.4f}")
        with open(job["output"], "w", encoding="utf-8") as f:
            json.dump({"language": info.language, "duration": info.duration, "words": words}, f,
                      ensure_ascii=False)
        say("PROGRESS", "1.0")
        say("JOBDONE", f"{k} {len(words)}")
        total += len(words)
    say("STATUS", f"done: {total} words")
    # CUDA/ctranslate2 teardown can hang on Windows after batched runs;
    # the output is written, so leave immediately.
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
