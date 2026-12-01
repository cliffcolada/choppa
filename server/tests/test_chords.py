"""Synthetic chord-recognition test: render known progressions as piano-ish
tones (with overtones), a bass line and a stray melody, slightly out of tune,
then check the detector gets them back.

Run:  .venv/bin/python tests/test_chords.py
"""

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from chords import QUALITIES, detect_chords, label  # noqa: E402

SR = 44100
rng = np.random.default_rng(7)
NAMES = {"C": 0, "Db": 1, "D": 2, "Eb": 3, "E": 4, "F": 5, "F#": 6, "Gb": 6, "G": 7,
         "Ab": 8, "A": 9, "Bb": 10, "B": 11}


def parse(sym):
    """'F#m7/A' → (root, quality, bass)"""
    bass = None
    if "/" in sym:
        sym, b = sym.split("/")
        bass = NAMES[b]
    root_name = sym[:2] if len(sym) > 1 and sym[1] in "#b" else sym[:1]
    rest = sym[len(root_name):]
    q = {"": "maj", "m": "min", "7": "7", "maj7": "maj7", "m7": "m7", "dim": "dim",
         "sus4": "sus4", "sus2": "sus2"}[rest]
    return NAMES[root_name], q, bass


def tone(f, dur, amp, harmonics=8, decay=2.5):
    t = np.arange(int(dur * SR)) / SR
    env = np.exp(-decay * t) * np.minimum(1, t / 0.005)
    env[-200:] *= np.linspace(1, 0, 200)
    out = np.zeros_like(t)
    for k in range(1, harmonics + 1):
        out += (1 / k ** 1.1) * np.sin(2 * np.pi * f * k * t + rng.uniform(0, 6.28))
    return amp * env * out


def render(prog, bpm=100, cents=30, pickup=0, melody=0.25):
    """prog: list of (symbol, beats)."""
    spb = 60 / bpm
    detune = 2 ** (cents / 1200)
    hz = lambda m: 440 * 2 ** ((m - 69) / 12) * detune
    total = sum(b for _, b in prog) + pickup
    n = int((total + 1) * spb * SR)
    other, bass = np.zeros(n), np.zeros(n)
    truth = [None] * pickup
    beat = pickup
    for sym, nb in prog:
        root, q, b = parse(sym)
        notes = [60 + ((root + iv) % 12) for iv in QUALITIES[q]]
        notes = sorted(set(notes + [notes[0] - 12]))  # left-hand root
        bnote = 36 + ((b if b is not None else root) % 12)
        for k in range(nb):
            s = int((beat + k) * spb * SR)
            if k % 2 == 0:  # re-strike every 2 beats
                for m in notes:
                    seg = tone(hz(m), 2 * spb, 0.12)
                    other[s:s + len(seg)] += seg[: n - s]
            seg = tone(hz(bnote), spb, 0.35, harmonics=5, decay=1.5)
            bass[s:s + len(seg)] += seg[: n - s]
            if melody and rng.random() < 0.6:  # passing melody note in the key-ish range
                m = 72 + int(rng.choice([0, 2, 4, 5, 7, 9, 11]))
                seg = tone(hz(m), spb * 0.5, 0.12 * melody / 0.25)
                other[s:s + len(seg)] += seg[: n - s]
            truth.append((root, q, b))
        beat += nb
    beats = [i * spb for i in range(beat)]
    return {"other": other[None], "bass": bass[None]}, beats, truth


CASES = [
    ("pop loop", [(c, 4) for c in ["Am", "F", "C", "G"] * 4], "C major", 0),
    ("sevenths", [(c, 4) for c in ["Cmaj7", "Am7", "Dm7", "G7", "Fmaj7", "Em7", "A7", "Dm7"] * 2], "C major", 0),
    ("half bars", [(c, 2) for c in ["C", "G", "Am", "F", "Dm", "G", "C", "C"] * 3], "C major", 0),
    ("minor key", [(c, 4) for c in ["Cm", "Ab", "Eb", "Bb", "Fm", "G7", "Cm", "Cm"] * 2], "C minor", 0),
    ("slash chords", [(c, 4) for c in ["C", "C/E", "F", "G/B", "Am", "G", "F", "G"] * 2], "C major", 0),
    ("pickup + sus", [(c, 4) for c in ["D", "Dsus4", "G", "A", "Bm", "G", "Asus4", "A"] * 2], "D major", 1),
]


def run():
    ok_all = True
    for name, prog, key, pickup in CASES:
        stems, beats, truth = render(prog, pickup=pickup)
        res = detect_chords(stems, SR, beats, downbeat=pickup, key_name=key)
        got = [None] * len(res["beats"])
        for s in res["segments"]:
            for b in range(s["b0"], s["b1"]):
                got[b] = (s["root"], s["quality"], s["bass"])
        scored = [(t, g) for t, g in zip(truth, got) if t is not None]
        full = np.mean([t[:2] == g[:2] for t, g in scored])
        simple = lambda q: "min" if q in ("min", "m7", "dim") else "maj"
        triad = np.mean([t[0] == g[0] and simple(t[1]) == simple(g[1]) for t, g in scored])
        slash = np.mean([(t[2] or t[0]) == (g[2] if g[2] is not None else g[0]) for t, g in scored])
        loop = res["loop"]
        lp = " ".join(c["label"] for c in loop["chords"]) if loop else "-"
        ok = full >= 0.9
        ok_all &= ok
        print(f"{'PASS' if ok else 'FAIL'}  {name:13s} exact {full:5.0%}  root+maj/min {triad:5.0%}  "
              f"bass {slash:5.0%}  tuning {res['tuning_cents']:+d}c  loop [{lp}] x{loop['count'] if loop else 0}")
        if not ok:
            prev = None
            for s in res["segments"]:
                print("      ", s["b0"], s["label"], s["conf"])
    return ok_all


if __name__ == "__main__":
    sys.exit(0 if run() else 1)
