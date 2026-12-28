#!/usr/bin/env python3
"""Synthesise English speech through the duck's own TTS and resample it to what the
recogniser expects, so the English ASR path gets exercised without a person.

This is honest about what it is: synthesised speech covers the pipeline -- resampling,
framing, VAD, both engines, the answer loop -- and it does NOT cover accent, disfluency
or a real room. Human English audio is still untested; do not let a clean run here be
reported as "English works".

the speech service answers at 22050 Hz, the recogniser wants 16000 Hz mono s16, and there is no
ffmpeg in this sandbox, so the resampling is here: linear interpolation. It is not a
anti-aliased resampler and will alias a little above 8 kHz. For an ASR smoke test that
is acceptable and is written down rather than discovered later.
"""
import array
import os
import re
import subprocess
import sys
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
SAY = os.environ.get("DUCK_SAY", os.path.abspath(os.path.join(HERE, "..", "..", "speak", "scripts", "duck_say.py")))
OUT_DIR = os.environ.get("DUCK_EN_OUT", "/tmp/duck_en_samples")
SR_OUT = 16000
EXTRA_MODELS = os.environ.get("DUCK_EXTRA_MODELS_DIR", "")

SENTENCES = [
    "what is the weather today",
    "what is your name",
    "tell me a short joke",
    "how are you feeling now",
    "please describe what you see",
    "can you hear me clearly",
    "where did you put the keys",
    "open the door please",
]


def resample(frames, sr_in, sr_out):
    n_in = len(frames)
    n_out = int(n_in * sr_out / sr_in)
    out = array.array("h", [0]) * n_out
    for i in range(n_out):
        pos = i * sr_in / sr_out
        j = int(pos)
        frac = pos - j
        a = frames[j]
        b = frames[min(j + 1, n_in - 1)]
        out[i] = int(a + (b - a) * frac)
    return out


def synth(text, index):
    raw = os.path.join("/tmp", "duck_en_raw_%d.wav" % index)
    # The speech service is one mixed Chinese/English model, so there is no --lang/--en-rate
    # to pass any more; rate>1 means slower, which is what an ASR fixture wants.
    cmd = [sys.executable, SAY, text, "-o", raw, "--rate", "1.15"]
    # (piper's --extra-models-dir went away with the local models)
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0 or not os.path.exists(raw):
        sys.stderr.write("synth failed for %r: %s\n" % (text, (p.stderr or "")[-300:]))
        return None
    return raw


def convert(raw, text, index):
    with wave.open(raw, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        data = w.readframes(w.getnframes())
    if sw != 2:
        sys.stderr.write("skip %s: %d-bit input unsupported\n" % (raw, sw * 8))
        return None
    frames = array.array("h")
    frames.frombytes(data[: len(data) - (len(data) % 2)])
    if ch == 2:
        frames = frames[0::2]
    out = resample(frames, sr, SR_OUT) if sr != SR_OUT else frames
    seconds = len(out) / SR_OUT
    # trim the tail silence the service leaves; keep the leading silence the VAD likes
    peak = max((abs(x) for x in out), default=0)
    end = len(out)
    while end > 0 and abs(out[end - 1]) < max(60, peak // 20):
        end -= 1
    end = min(len(out), end + int(0.35 * SR_OUT))
    name = "vadpad_%s.wav" % re.sub(r"[^A-Za-z0-9]+", "_", text).strip("_").lower()
    path = os.path.join(OUT_DIR, name)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR_OUT)
        w.writeframes(out[:end].tobytes())
    return {"path": path, "text": text, "seconds": round(seconds, 2), "kept": round(end / SR_OUT, 2), "peak": peak}


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    made = []
    for i, s in enumerate(SENTENCES):
        raw = synth(s, i)
        if not raw:
            continue
        info = convert(raw, s, i)
        if info:
            made.append(info)
            print("  %5.2fs peak=%5d  %s" % (info["kept"], info["peak"], info["text"]))
        os.remove(raw)
    print("wrote %d samples to %s" % (len(made), OUT_DIR))
    if not made:
        sys.exit(1)


if __name__ == "__main__":
    main()
