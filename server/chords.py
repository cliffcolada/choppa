"""
Chord recognition on separated stems, numpy only.

Why stems help: chord detection on a full mix is mostly confused by vocals
(melody notes that aren't in the chord) and drums (broadband noise). Here the
harmony comes from the "other" stem (+ guitar/piano with the 6-stem model) and
the root from the bass stem, which is about as clean as it gets.

Pipeline
  1. Semitone spectrogram from spectral peaks, tuned to the track (old records
     are often a little sharp/flat), with the upper harmonics of each note
     partly removed so a C doesn't look like it contains an E and a Bb.
  2. Average into one 12-note "chroma" vector per beat (Choppa's beat grid).
  3. Score every chord in the vocabulary against each beat (+ bass note,
     + a small bonus for chords that belong to the key).
  4. Viterbi: pick the best chord path, where changing chord is cheap on a
     bar line, so-so mid-bar and expensive on beats 2 and 4.
  5. Merge into segments, add slash-chord bass notes, find the main loop.
"""

from __future__ import annotations

from collections import Counter

import numpy as np

from analysis import CAMELOT_MAJOR, CAMELOT_MINOR, PITCHES, _key_name, _mono, _stft_mag

VERSION = 8

QUALITIES = {
    "maj": (0, 4, 7),
    "min": (0, 3, 7),
    "7": (0, 4, 7, 10),
    "maj7": (0, 4, 7, 11),
    "m7": (0, 3, 7, 10),
    "dim": (0, 3, 6),
    "sus4": (0, 5, 7),
    "sus2": (0, 2, 7),
}
SUFFIX = {"maj": "", "min": "m", "7": "7", "maj7": "maj7", "m7": "m7",
          "dim": "dim", "sus4": "sus4", "sus2": "sus2"}
# Simpler chords win ties: a stray melody note shouldn't turn every C into Cmaj7.
QUALITY_PRIOR = {"maj": 0.0, "min": 0.0, "7": -0.035, "maj7": -0.035, "m7": -0.03,
                 "dim": -0.07, "sus4": -0.06, "sus2": -0.07}

SIMPLE_Q = {"maj": "maj", "min": "min", "7": "maj", "maj7": "maj", "m7": "min",
            "dim": "dim", "sus4": "sus", "sus2": "sus"}

FLAT_PCS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
SHARP_PCS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
MAJOR_SCALE = (0, 2, 4, 5, 7, 9, 11)
MINOR_SCALE = (0, 2, 3, 5, 7, 8, 10)

RATE = 11025
BETA = 16.0  # how sharply template scores turn into probabilities
def change_costs(P: int) -> np.ndarray:
    """Cost of changing chord at each position in a bar of P beats: cheap on
    the bar line, so-so half way, rarer on quarter-bar lines, rare elsewhere."""
    c = np.full(P, 5.5)
    if P % 4 == 0 and P >= 8:
        c[:: P // 4] = 4.2
    if P % 2 == 0:
        c[P // 2] = 3.2
    c[0] = 1.6
    return c


# ------------------------------------------------------------ spectrum ---


def _resample(audio: np.ndarray, sr: int, target: int = RATE) -> np.ndarray:
    x = _mono(audio)
    if sr == target:
        return x
    try:
        import julius
        import torch

        return julius.resample_frac(torch.from_numpy(np.ascontiguousarray(x)), sr, target).numpy()
    except ImportError:  # pragma: no cover – crude fallback, still band-limited
        step = max(1, int(round(sr / target)))
        k = np.hanning(4 * step + 1)
        return np.convolve(x, k / k.sum(), mode="same")[::step].astype(np.float32)


def semitone_spectrogram(x: np.ndarray, n_fft: int, hop: int, tuning: float | None = None,
                         lo: float = 70.0, hi: float = 2500.0):
    """Spectral peaks → (frames, 128) energy per MIDI note, plus the tuning
    offset in semitones (estimated if not given)."""
    mag = _stft_mag(x, n_fft, hop)
    if len(mag) == 0:
        return np.zeros((0, 128)), tuning or 0.0
    m = mag
    peak = (m[:, 1:-1] > m[:, :-2]) & (m[:, 1:-1] >= m[:, 2:])
    peak &= m[:, 1:-1] > 0.01 * (m.max(axis=1, keepdims=True) + 1e-12)  # −40 dB
    fi, bi = np.nonzero(peak)
    bi = bi + 1
    # Parabolic interpolation on log magnitude for the true peak frequency.
    a = np.log(m[fi, bi - 1] + 1e-12)
    b = np.log(m[fi, bi] + 1e-12)
    c = np.log(m[fi, bi + 1] + 1e-12)
    den = a - 2 * b + c
    delta = np.where(np.abs(den) > 1e-9, 0.5 * (a - c) / np.where(den == 0, 1, den), 0.0)
    delta = np.clip(delta, -0.5, 0.5)
    freq = (bi + delta) * RATE / n_fft
    amp = m[fi, bi]
    ok = (freq >= lo) & (freq <= hi)
    fi, freq, amp = fi[ok], freq[ok], amp[ok]
    midi = 69 + 12 * np.log2(freq / 440.0)

    if tuning is None:
        dev = midi - np.round(midi)
        z = np.sum(amp * np.exp(2j * np.pi * dev))
        tuning = float(np.angle(z) / (2 * np.pi)) if abs(z) > 0 else 0.0
    midi = midi - tuning
    note = np.round(midi).astype(int)
    off = midi - note
    w = amp * np.cos(np.pi * off) ** 2  # peaks between two notes count for less
    keep = (note >= 0) & (note < 128)
    spec = np.zeros((len(m), 128))
    np.add.at(spec, (fi[keep], note[keep]), w[keep])
    return spec, tuning


def suppress_harmonics(spec: np.ndarray, lo: int = 24, hi: int = 100) -> np.ndarray:
    """Take away part of each note's 3rd, 5th and 7th harmonics (a fifth, a
    major third and a minor seventh above, in other octaves). Without this a
    plain minor chord looks partly major and every chord grows a 7th."""
    s = spec.copy()
    for p in range(lo, hi):
        src = s[:, p]
        if not src.any():
            continue
        for iv, wt in ((19, 0.4), (28, 0.25), (34, 0.15)):
            q = p + iv
            if q < 128:
                s[:, q] = np.maximum(0.0, s[:, q] - wt * src)
    return s


def fold(spec: np.ndarray, lo: int, hi: int) -> np.ndarray:
    out = np.zeros((len(spec), 12))
    for n in range(lo, hi):
        out[:, n % 12] += spec[:, n]
    return out


def beat_sync(frames: np.ndarray, times: np.ndarray, edges: np.ndarray) -> np.ndarray:
    """Average frame vectors inside each [edges[i], edges[i+1]) interval."""
    out = np.zeros((len(edges) - 1, frames.shape[1]))
    idx = np.searchsorted(times, edges)
    for i in range(len(edges) - 1):
        a, b = idx[i], idx[i + 1]
        if b <= a:  # interval shorter than a frame: take the nearest one
            j = min(len(frames) - 1, max(0, a))
            out[i] = frames[j] if len(frames) else 0
        else:
            out[i] = frames[a:b].mean(axis=0)
    return out


# -------------------------------------------------------------- chords ---


def _states():
    states = [(r, q) for q in QUALITIES for r in range(12)]
    T = np.zeros((len(states), 12))
    for i, (r, q) in enumerate(states):
        for iv in QUALITIES[q]:
            T[i, (r + iv) % 12] = 1.0
    T /= np.linalg.norm(T, axis=1, keepdims=True)
    return states, T


def spell(pc: int, flats: bool) -> str:
    return (FLAT_PCS if flats else SHARP_PCS)[pc % 12]


def uses_flats(tonic: int, mode: str) -> bool:
    major_tonic = tonic if mode == "major" else (tonic + 3) % 12
    # Sharp keys: G D A E B F#. Everything else (incl. C) reads better with flats.
    return major_tonic not in (7, 2, 9, 4, 11, 6)


def label(root, quality, bass=None, flats=True) -> str:
    if root is None or quality == "N":
        return "N.C."
    s = spell(root, flats) + SUFFIX[quality]
    if bass is not None and bass != root:
        s += "/" + spell(bass, flats)
    return s


def key_info(tonic: int, mode: str) -> dict:
    name = _key_name(tonic, mode)
    return {
        "tonic": tonic,
        "mode": mode,
        "name": name,
        "short": name.replace(" major", "").replace(" minor", "m"),
        "camelot": (CAMELOT_MAJOR if mode == "major" else CAMELOT_MINOR)[tonic],
    }


def merge_key(analysis: dict, chords: dict) -> bool:
    """Use the chord-based key in the track's analysis (it's the better
    guess). Returns True if anything changed."""
    k = chords.get("key")
    if not k or analysis.get("key") == k["name"]:
        return False
    analysis.setdefault("key_audio", analysis.get("key"))
    analysis.update(key=k["name"], key_short=k["short"], camelot=k["camelot"], key_source="chords")
    return True


def parse_key(name: str | None):
    """'F# minor' → (6, 'minor')"""
    if not name:
        return None
    try:
        tonic, mode = name.split()
    except ValueError:
        return None
    pcs = {n: i for i, n in enumerate(PITCHES)}
    pcs.update({n: i for i, n in enumerate(FLAT_PCS)})
    if tonic not in pcs or mode not in ("major", "minor"):
        return None
    return pcs[tonic], mode


def _diatonic(states, key) -> np.ndarray:
    if not key:
        return np.zeros(len(states))
    tonic, mode = key
    scale = {(tonic + d) % 12 for d in (MAJOR_SCALE if mode == "major" else MINOR_SCALE)}
    if mode == "minor":
        scale.add((tonic + 11) % 12)  # harmonic minor: the major V is common
        scale.add((tonic + 9) % 12)  # dorian: the major IV (Fm–Bb is F minor, not Eb major)
    bonus = np.zeros(len(states))
    for i, (r, q) in enumerate(states):
        tones = {(r + iv) % 12 for iv in QUALITIES[q]}
        if tones <= scale:
            bonus[i] = 0.03
    return bonus


def viterbi_bars(L: np.ndarray, cost: np.ndarray, prior: np.ndarray, jump: float = 10.0,
                 on_one: np.ndarray | None = None):
    """Decode chords and the bar position together.

    State = (chord, beat-in-bar). Each beat the bar position moves on by one;
    a chord change costs costs[position] (cheap on beat 1). The position can
    also jump (cost `jump`) – the beat tracker occasionally drops or adds a
    beat, and the bar line has to re-sync after that.
    L: (beats, chords) log-scores. on_one: per-chord bonus for sitting on
    beat 1 (the home chord tends to land on a bar line).
    Returns (chord per beat, position per beat).
    """
    n, S = L.shape
    P = len(cost)
    extra = np.zeros((S, P))
    if on_one is not None:
        extra[:, 0] = on_one
    delta = L[0][:, None] + prior[None, :] + extra
    back = np.zeros((n, S, P), dtype=np.int32)
    prev_p = (np.arange(P) - 1) % P
    s_idx = np.arange(S)[:, None]
    for i in range(1, n):
        shifted = delta[:, prev_p]  # shifted[s, p] = delta[s, p - 1]
        best_s = np.argmax(shifted, axis=0)
        change = shifted[best_s, np.arange(P)] - cost
        flat = int(np.argmax(delta))
        jump_val = delta.flat[flat] - jump

        new = shifted
        src_ = s_idx * P + prev_p[None, :]
        use_change = change[None, :] > new
        new = np.where(use_change, change[None, :], new)
        src_ = np.where(use_change, best_s[None, :] * P + prev_p[None, :], src_)
        use_jump = jump_val > new
        new = np.where(use_jump, jump_val, new)
        src_ = np.where(use_jump, flat, src_)
        back[i] = src_
        delta = new + L[i][:, None] + extra

    cur = int(np.argmax(delta))
    chords_, phases = np.zeros(n, dtype=np.int32), np.zeros(n, dtype=np.int32)
    for i in range(n - 1, -1, -1):
        chords_[i], phases[i] = divmod(cur, P)
        cur = int(back[i].flat[cur]) if i else cur
    return chords_, phases


def detect_chords(stems: dict[str, np.ndarray], sr: int, beats: list[float] | None,
                  downbeat: int = 0, key_name: str | None = None, beats_per_bar: int = 4) -> dict:
    """beats_per_bar: 4 normally; 8 or 2 when the user has marked the
    detected tempo as double or half the real one."""
    P = beats_per_bar
    harm_names = [k for k in ("other", "guitar", "piano") if k in stems]
    if not harm_names:
        harm_names = [k for k in stems if k not in ("drums", "vocals", "bass", "instrumental")]
    if not harm_names:
        raise ValueError("No harmonic stems to read chords from")
    harm = _resample(sum(_mono(stems[k]) for k in harm_names), sr)
    bass = _resample(stems["bass"], sr) if "bass" in stems else None
    duration = len(harm) / RATE

    # Beat grid: Choppa's tracker, or a plain half-second grid without drums.
    beats = [b for b in (beats or []) if 0 <= b < duration]
    if len(beats) < 8:
        beats = list(np.arange(0.0, duration, 0.5))
        downbeat = 0
    else:
        # Beats are only found where the drums play. Carry the grid on at the
        # same tempo through drumless intros/outros so they get chords too.
        sp0 = float(np.mean(np.diff(beats[:9])))
        sp1 = float(np.mean(np.diff(beats[-9:])))
        pre = []
        t = beats[0] - sp0
        while t > -0.25 * sp0:
            pre.append(max(0.0, t))
            t -= sp0
        downbeat += len(pre)
        beats = pre[::-1] + beats
        t = beats[-1] + sp1
        while t < duration - 0.5 * sp1:
            beats.append(t)
            t += sp1
    edges = np.array(beats + [min(duration, beats[-1] + (beats[-1] - beats[-2]))])

    # 1–2. Treble chroma from the harmony stems.
    n_fft, hop = 4096, 512
    spec, tuning = semitone_spectrogram(harm, n_fft, hop)
    spec = suppress_harmonics(spec)
    treble = np.sqrt(fold(spec, 40, 100))
    t_times = (np.arange(len(treble)) * hop + n_fft / 2) / RATE
    chroma = beat_sync(treble, t_times, edges)
    energy = chroma.sum(axis=1)

    # Bass chroma: longer window for the low notes, same tuning.
    if bass is not None and np.abs(bass).max() > 1e-3:
        bspec, _ = semitone_spectrogram(bass, 8192, 512, tuning=tuning, lo=30.0, hi=400.0)
        bfold = fold(bspec, 24, 60)
        b_times = (np.arange(len(bfold)) * 512 + 4096) / RATE
        bchroma = beat_sync(bfold, b_times, edges)
    else:
        bchroma = np.zeros_like(chroma)
    benergy = bchroma.sum(axis=1)
    pb = bchroma / (benergy[:, None] + 1e-12)
    bconf = np.clip(benergy / (np.median(benergy[benergy > 0]) if (benergy > 0).any() else 1), 0, 1)
    # A bass note only counts if one pitch clearly dominates.
    bconf *= np.clip((pb.max(axis=1) - 0.2) / 0.3, 0, 1)

    # 3. Score every chord on every beat.
    states, T = _states()
    cn = chroma / (np.linalg.norm(chroma, axis=1, keepdims=True) + 1e-12)
    score = cn @ T.T  # cosine similarity
    roots = np.array([r for r, _ in states])
    tone_mask = (T > 0).astype(float)
    bass_root = pb[:, roots]
    bass_tone = (pb @ tone_mask.T - bass_root) / np.maximum(tone_mask.sum(axis=1) - 1, 1)
    score += bconf[:, None] * (0.22 * bass_root + 0.06 * bass_tone)
    score += np.array([QUALITY_PRIOR[q] for _, q in states])

    # "No chord" for silence/near-silence.
    ref = np.median(energy[energy > 0]) if (energy > 0).any() else 1.0
    rel = energy / (ref + 1e-12)
    n_score = np.where(rel < 0.12, 2.0, 0.45)
    N = len(states)

    # Small nudge toward the drum-based downbeat for the first beat's position.
    g = int(np.gcd(P, 4))
    prior = np.array([1.0 if (p + downbeat) % g == 0 else 0.0 for p in range(P)])
    costs = change_costs(P)

    def decode(key, tonic_on_one=False):
        full = np.concatenate([score + _diatonic(states, key), n_score[:, None]], axis=1)
        bonus = None
        if tonic_on_one and key:
            fam = ("min", "m7") if key[1] == "minor" else ("maj", "maj7")
            bonus = np.array([0.9 if (r == key[0] and q in fam) else 0.0 for r, q in states] + [0.0])
        return viterbi_bars(BETA * full, costs, prior, on_one=bonus)

    # 4. Best path, then again with the key the chords point to (an overall
    # pitch profile often picks the relative major/minor or a neighbour).
    key = parse_key(key_name)
    path, pos = decode(key)
    key = _key_from_path(path, states, N, key)
    path, pos = decode(key, tonic_on_one=True)
    bar_starts = [int(i) for i in np.flatnonzero(pos == 0)]
    downbeat = int(np.bincount((np.arange(len(pos)) - pos) % P, minlength=P).argmax())

    # 5. Segments.
    flats = uses_flats(*key) if key else True
    segments = []
    i = 0
    while i < len(path):
        j = i
        while j + 1 < len(path) and path[j + 1] == path[i]:
            j += 1
        s = int(path[i])
        if s == N:
            pieces = [(i, j + 1, None)]
            root, quality, conf = None, "N", 0.0
        else:
            root, quality = states[s]
            conf = float(np.mean(score[i:j + 1, s]))
            tones = {(root + iv) % 12 for iv in QUALITIES[quality]}
            pieces = _bass_pieces(i, j + 1, pos % max(1, P // 2), pb, bconf * benergy, tones, root)
        for a, b, bass_pc in pieces:
            segments.append({
                "start": round(float(edges[a]), 3),
                "end": round(float(edges[b]), 3),
                "b0": a,
                "b1": b,
                "root": root,
                "quality": quality,
                "bass": bass_pc,
                "label": label(root, quality, bass_pc, flats),
                "conf": round(conf, 3),
            })
        i = j + 1

    return {
        "version": VERSION,
        "segments": segments,
        "beats": [round(float(b), 4) for b in beats],
        "downbeat": downbeat,
        "bar_starts": bar_starts,
        "beats_per_bar": P,
        "key": key_info(*key) if key else None,
        "flats": flats,
        "tuning_cents": round(tuning * 100),
        "loop": find_loop(segments, len(beats), bar_starts, edges, P, key),
    }


def _key_from_path(path, states, N, fallback):
    """Key that explains the chords: most time spent on in-key chords, with
    extra weight for time on the tonic chord itself (A major vs F# minor)."""
    dur = np.bincount(path, minlength=N + 1)[:N].astype(float)
    if dur.sum() < 8:
        return fallback
    best, best_score = fallback, -1.0
    for mode, scale_iv in (("major", MAJOR_SCALE), ("minor", MINOR_SCALE)):
        for tonic in range(12):
            scale = {(tonic + d) % 12 for d in scale_iv}
            if mode == "minor":
                scale.add((tonic + 11) % 12)
                scale.add((tonic + 9) % 12)
            s = 0.0
            for i, (r, q) in enumerate(states):
                if not dur[i]:
                    continue
                tones = {(r + iv) % 12 for iv in QUALITIES[q][:3]}
                if tones <= scale:
                    s += dur[i]
                if r == tonic and (q in ("min", "m7")) == (mode == "minor") and q not in ("dim", "7"):
                    s += 0.6 * dur[i]
            if fallback and (tonic, mode) == tuple(fallback):
                s += 0.02 * dur.sum()  # tie → keep the audio-based key
            if s > best_score:
                best, best_score = (tonic, mode), s
    return best


def _bass_pieces(i0, i1, pos, pb, weight, tones, root):
    """Split one chord's beats [i0, i1) where the bass moves to another chord
    tone (C → C/E), on half-bar lines only. Returns [(b0, b1, bass_pc|None)]."""
    cuts = [i0] + [k for k in range(i0 + 1, i1) if pos[k] == 0] + [i1]
    chunks = []
    for a, b in zip(cuts, cuts[1:]):
        w = weight[a:b]
        bass_pc = None
        if w.sum() > 0:
            avg = (pb[a:b] * w[:, None]).sum(axis=0) / w.sum()
            cand = int(np.argmax(avg))
            # Root: any clear lead will do. Another chord tone (a slash chord)
            # has to really dominate, or a walking bass makes every bar flicker.
            if cand in tones and avg[cand] > (0.35 if cand == root else 0.55):
                bass_pc = cand
        chunks.append([a, b, bass_pc])
    # Chunks with no clear bass take their neighbour's; then merge equal runs.
    for k in range(1, len(chunks)):
        if chunks[k][2] is None:
            chunks[k][2] = chunks[k - 1][2]
    for k in range(len(chunks) - 2, -1, -1):
        if chunks[k][2] is None:
            chunks[k][2] = chunks[k + 1][2]
    merged = []
    for c in chunks:
        if merged and merged[-1][2] == c[2]:
            merged[-1][1] = c[1]
        else:
            merged.append(c)
    return [tuple(c) for c in merged]


# ------------------------------------------------------------ main loop ---


def _bar_tokens(segments, n_beats, bar_starts, P):
    """One token per bar: the chord on beat 1 and beat 3 (without bass)."""
    at = [None] * n_beats
    for s in segments:
        # Compare on plain chords, so an F in one pass and an Fmaj7 in the
        # next still count as the same progression.
        name = "N" if s["quality"] == "N" else f"{s['root']}:{SIMPLE_Q[s['quality']]}"
        for b in range(s["b0"], s["b1"]):
            at[b] = name
    bars = []
    for start in bar_starts:
        half = start + max(1, P // 2)
        if half >= n_beats:
            break
        a, c = at[start], at[half]
        bars.append((start, (a,) if a == c else (a, c)))
    return bars


def _is_repeat(p):
    n = len(p)
    return any(n % k == 0 and p == p[:k] * (n // k) for k in range(1, n))


def find_loop(segments, n_beats, bar_starts, edges, P=4, key=None):
    """The chord progression that covers the most of the track, e.g.
    Am F C G repeated through the whole song. Real detections are a bit
    noisy, so a repeat counts if most of its bars match."""
    bars = _bar_tokens(segments, n_beats, bar_starts, P)
    toks = [t for _, t in bars]
    nb = len(toks)
    best = None
    for L in (1, 2, 4, 8):
        need = L if L <= 2 else int(np.ceil(0.75 * L))
        seeds = Counter(tuple(toks[k:k + L]) for k in range(nb - L + 1))
        for pat, _ in seeds.most_common(10):
            if any("N" in t for t in pat) or _is_repeat(pat):
                continue
            k, occ, hits, first, exact = 0, 0, 0, None, []
            while k <= nb - L:  # non-overlapping occurrences
                m = sum(a == b for a, b in zip(toks[k:k + L], pat))
                if m >= need:
                    occ += 1
                    hits += m
                    first = k if first is None else first
                    if m == L:
                        exact.append(k)
                    k += L
                else:
                    k += 1
            if occ < 2:
                continue
            distinct = len({c for t in pat for c in t})
            cover = hits / max(1, nb)
            # A one-chord vamp is only "the loop" if nothing else repeats;
            # musical phrases are usually 4 or 8 bars; and a progression is
            # usually written starting from the home chord.
            rank = cover * (0.35 if distinct < 2 else 1.0) * (1 + 0.12 * np.log2(L))
            if key and pat[0][0].startswith(f"{key[0]}:"):
                rank += 0.04
            if pat[-1][-1] != pat[0][0]:
                rank += 0.02  # the loop starts where the chord changes
            if best is None or (rank, -first) > best[0]:
                best = ((rank, -first), L, exact or [first], occ, cover)
    if not best:
        return None
    _, L, starts, occ, cover = best

    def cycle(k):
        b0 = bars[k][0]
        b1 = b0 + P * L
        out = []
        for s in segments:
            a, b = max(s["b0"], b0), min(s["b1"], b1)
            if b > a:
                out.append({"root": s["root"], "quality": s["quality"], "bass": s["bass"],
                            "beats": b - a, "label": s["label"]})
        return b0, out

    # Show the most typical clean pass (7ths and slash chords included).
    cycles = [cycle(k) for k in starts]
    sig = Counter(tuple((c["label"], c["beats"]) for c in ch) for _, ch in cycles)
    top = sig.most_common(1)[0][0]
    b0, chords = next(c for c in cycles if tuple((x["label"], x["beats"]) for x in c[1]) == top)
    b1 = b0 + P * L
    return {
        "bars": L,
        "count": occ,
        "b0": b0,
        "start": round(float(edges[b0]), 3),
        "end": round(float(edges[min(b1, len(edges) - 1)]), 3),
        "coverage": round(cover, 2),
        "chords": chords,
    }
