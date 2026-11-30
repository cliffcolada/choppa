"""
Tempo (BPM) and musical key detection, numpy only.

Runs on the separated stems, which makes both easier than on a full mix:
  * BPM comes from the drums stem (clean onsets, no sustained notes).
  * Key comes from everything except drums (pitched content only).
"""

from __future__ import annotations

import numpy as np

PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
FLAT_NAMES = {"C#": "Db", "D#": "Eb", "G#": "Ab", "A#": "Bb"}  # nicer for most keys

# Krumhansl–Kessler key profiles.
MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Camelot wheel codes, indexed by pitch class of the tonic.
CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"]
CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"]


def _mono(audio: np.ndarray) -> np.ndarray:
    """(channels, samples) or (samples,) → float32 mono."""
    a = np.asarray(audio, dtype=np.float32)
    return a.mean(axis=0) if a.ndim == 2 else a


def _stft_mag(x: np.ndarray, n_fft: int, hop: int) -> np.ndarray:
    """Magnitude spectrogram, shape (frames, bins)."""
    if len(x) < n_fft:
        x = np.pad(x, (0, n_fft - len(x)))
    frames = 1 + (len(x) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(frames)[:, None]
    window = np.hanning(n_fft).astype(np.float32)
    out = []
    # chunk to keep memory bounded on long tracks
    for i in range(0, frames, 512):
        seg = x[idx[i:i + 512]] * window
        out.append(np.abs(np.fft.rfft(seg, axis=1)).astype(np.float32))
    return np.concatenate(out, axis=0)


# ------------------------------------------------------------------- tempo ---


def _peak_near(ac: np.ndarray, centre: float, radius: int) -> float:
    """Sub-sample position of the autocorrelation peak near `centre`."""
    lo = max(1, int(round(centre)) - radius)
    hi = min(len(ac) - 2, int(round(centre)) + radius)
    j = lo + int(np.argmax(ac[lo:hi + 1]))
    a, b, c = ac[j - 1], ac[j], ac[j + 1]
    denom = a - 2 * b + c
    return j + (0.5 * (a - c) / denom if abs(denom) > 1e-9 else 0.0)


def _offbeats_empty(env: np.ndarray, lag: float) -> bool:
    """Fold the kick/snare envelope over two candidate beats and compare the
    strongest beat with the one half a cycle later."""
    period = 2 * lag
    if len(env) < 4 * period:
        return False
    bins = int(round(period))
    phase = np.floor((np.arange(len(env)) % period) / period * bins).astype(int) % bins
    profile = np.bincount(phase, weights=np.maximum(env, 0), minlength=bins) / np.maximum(
        np.bincount(phase, minlength=bins), 1)
    w = max(1, bins // 16)
    padded = np.concatenate([profile[-w:], profile, profile[:w]])
    smooth = np.array([padded[i:i + 2 * w + 1].max() for i in range(bins)])
    a = int(np.argmax(smooth))
    strong = smooth[a]
    other = smooth[(a + bins // 2) % bins]
    return strong > 0 and other < 0.35 * strong


def _refine_lag(ac: np.ndarray, lag: float, n: int) -> float:
    """Measure the period over several beats for finer tempo resolution:
    the peak at k beats is k times further out, so its error is k times smaller."""
    lag = _peak_near(ac, lag, 1)
    for k in (2, 4, 8, 16):
        if k * lag + 3 >= n * 0.5:
            break
        lag = _peak_near(ac, k * lag, max(1, k // 2)) / k
    return lag


def detect_bpm(audio: np.ndarray, sr: int, lo: float = 60.0, hi: float = 200.0) -> dict:
    x = _mono(audio)
    # Work at ~11 kHz: plenty for onsets and 4x cheaper.
    step = max(1, sr // 11025)
    x = x[::step]
    sr_d = sr / step

    n_fft, hop = 1024, 128
    fps = sr_d / hop
    mag = _stft_mag(x, n_fft, hop)
    if len(mag) < 4:
        return {"bpm": None, "confidence": 0.0, "beats": [], "downbeat_scores": [0.0] * 4}

    # Spectral-flux onset envelope on a log-compressed spectrogram, split into
    # bands. Kicks/snares (low/mid) mark the beat; hi-hats (high) often tick
    # twice per beat, so they're down-weighted to avoid double-time answers.
    logmag = np.log1p(100.0 * mag)
    diff = np.maximum(0.0, np.diff(logmag, axis=0))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr_d)
    flux = np.zeros(len(diff))
    beat_flux = np.zeros(len(diff))  # kick + snare only
    bands_lin = []  # [kick band, snare band] linear flux, for downbeats
    for f_lo, f_hi, weight in ((0, 200, 1.0), (200, 2500, 0.8), (2500, sr_d / 2 + 1, 0.3)):
        band = diff[:, (freqs >= f_lo) & (freqs < f_hi)].sum(axis=1)
        band = band / (band.std() + 1e-9)
        flux += weight * band
        if f_hi <= 2500:
            # Linear (uncompressed) flux here, so loud kicks/snares dominate
            # quiet hats that leak into these bands.
            sel = (freqs >= f_lo) & (freqs < f_hi)
            lin = np.maximum(0.0, np.diff(mag[:, sel], axis=0)).sum(axis=1)
            lin = lin / (lin.std() + 1e-9)
            beat_flux += lin
            bands_lin.append(lin)
    # Remove slow trends, keep the transients.
    k = max(1, int(fps * 0.5))
    trend = np.convolve(flux, np.ones(k) / k, mode="same")
    env = np.maximum(0.0, flux - trend)
    if env.max() <= 0:
        return {"bpm": None, "confidence": 0.0, "beats": [], "downbeat_scores": [0.0] * 4}
    env = (env - env.mean()) / (env.std() + 1e-9)

    # Autocorrelation via FFT.
    n = len(env)
    spec = np.fft.rfft(env, 2 * n)
    ac = np.fft.irfft(spec * np.conj(spec))[:n]
    ac /= ac[0] + 1e-9

    min_lag = int(np.floor(fps * 60.0 / hi))
    max_lag = min(n - 2, int(np.ceil(fps * 60.0 / lo)))
    if max_lag <= min_lag + 2:
        return {"bpm": None, "confidence": 0.0, "beats": [], "downbeat_scores": [0.0] * 4}
    lags = np.arange(min_lag, max_lag + 1)
    bpms = 60.0 * fps / lags

    # Reward lags whose multiples also line up (beat-level periodicity),
    # and gently prefer tempos near 120 to settle half/double ambiguity.
    score = ac[lags].copy()
    for mult in (2, 3, 4):
        ml = lags * mult
        ok = ml < n
        score[ok] += 0.5 / mult * ac[ml[ok]]
    prior = np.exp(-0.5 * (np.log2(bpms / 120.0) / 0.9) ** 2)
    weighted = score * prior

    i = int(np.argmax(weighted))
    lag = _refine_lag(ac, float(lags[i]), n)
    bpm = 60.0 * fps / lag

    # Double-time check: if every other "beat" has no kick/snare (only hats),
    # we locked onto 8th notes – halve it.
    if bpm / 2 >= lo and _offbeats_empty(beat_flux, lag):
        bpm /= 2

    exact = bpm
    # Snap the displayed value to the nearest whole BPM when it's very close
    # (most produced music). The beat grid below uses the exact value.
    if abs(bpm - round(bpm)) < 0.35:
        bpm = float(round(bpm))

    confidence = float(np.clip(score[i] / (np.abs(score).max() + 1e-9), 0, 1))
    beats, phase_scores = track_beats(env, fps, exact, bands_lin[0], bands_lin[1])
    # Frame i of the flux is the change from STFT frame i to i+1; that onset
    # sits around the start of frame i+1's window (calibrated on test tracks).
    offset = (hop + n_fft * ONSET_POS) / sr_d
    times = [round(float(b / fps + offset), 4) for b in beats]
    return {
        "bpm": round(bpm, 1),
        "confidence": round(confidence, 2),
        "beats": times,
        "downbeat_scores": phase_scores,
    }


ONSET_POS = 0.84  # where in the analysis window an onset registers (calibrated)


def track_beats(env: np.ndarray, fps: float, bpm: float, kick: np.ndarray, snare: np.ndarray):
    """Dynamic-programming beat tracker (Ellis, 2007): pick beat frames that
    land on strong onsets while keeping spacing close to the tempo.
    Returns (beat frames as floats, drum-based downbeat score for each of the
    4 possible bar phases)."""
    period = fps * 60.0 / bpm
    n = len(env)
    if n < 2 * period:
        return [], [0.0] * 4

    # Light smoothing so beats can sit slightly off a single frame.
    w = max(1, int(round(period / 32)))
    g = np.exp(-0.5 * (np.arange(-2 * w, 2 * w + 1) / w) ** 2)
    local = np.convolve(np.maximum(env, 0), g / g.sum(), mode="same")
    local /= local.std() + 1e-9

    tightness = 100.0
    lo, hi = int(round(period / 2)), int(round(2 * period))
    offsets = np.arange(lo, hi + 1)
    penalty = -tightness * np.log(offsets / period) ** 2

    cum = np.zeros(n)
    back = np.full(n, -1)
    for i in range(n):
        prev = i - offsets
        ok = prev >= 0
        if ok.any():
            cand = cum[prev[ok]] + penalty[ok]
            j = int(np.argmax(cand))
            if cand[j] > 0:
                cum[i] = local[i] + cand[j]
                back[i] = prev[ok][j]
                continue
        cum[i] = local[i]

    # Last beat: the latest strong local maximum of the cumulative score.
    peaks = np.flatnonzero((cum[1:-1] > cum[:-2]) & (cum[1:-1] >= cum[2:])) + 1
    if len(peaks) == 0:
        return [], [0.0] * 4
    good = peaks[cum[peaks] >= 0.5 * np.median(cum[peaks])]
    i = int(good[-1]) if len(good) else int(peaks[-1])
    frames = []
    while i >= 0:
        frames.append(i)
        i = int(back[i])
    frames = frames[::-1]

    # Drop leading/trailing beats in silence.
    strength = local[frames]
    thresh = 0.1 * np.percentile(strength, 90)
    keep = np.flatnonzero(strength > thresh)
    if len(keep):
        frames = frames[keep[0]:keep[-1] + 1]

    # Sub-frame refinement: centre each beat on the nearby onset peak.
    refined = []
    r = max(1, int(round(period / 8)))
    for f in frames:
        a, b = max(1, f - r), min(n - 2, f + r)
        j = a + int(np.argmax(env[a:b + 1]))
        y0, y1, y2 = env[j - 1], env[j], env[j + 1]
        d = y0 - 2 * y1 + y2
        refined.append(j + (0.5 * (y0 - y2) / d if abs(d) > 1e-9 else 0.0))

    # Downbeat: which of the 4 positions in a bar has the most kick and least
    # snare (kick on 1, snare on 2 and 4 in most styles).
    def at(sig, fr):
        return float(sig[max(0, min(len(sig) - 1, int(round(fr))))])

    scores = []
    for phase in range(4):
        sel = refined[phase::4]
        scores.append(sum(at(kick, f) - 0.6 * at(snare, f) for f in sel) / max(1, len(sel)))
    return refined, scores


# --------------------------------------------------------------------- key ---


def chroma(audio: np.ndarray, sr: int) -> np.ndarray:
    """Average 12-bin pitch-class profile of the audio."""
    x = _mono(audio)
    step = max(1, sr // 11025)
    x = x[::step]
    sr_d = sr / step

    n_fft, hop = 4096, 2048  # ~2.7 Hz resolution at 11 kHz
    mag = _stft_mag(x, n_fft, hop)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr_d)
    band = (freqs >= 55.0) & (freqs <= 2000.0)
    midi = 69 + 12 * np.log2(freqs[band] / 440.0)
    # Only keep bins close to a semitone centre – cuts noise and smearing.
    near = np.abs(midi - np.round(midi)) < 0.35
    pcs = (np.round(midi[near]).astype(int)) % 12

    spec = np.sqrt(mag[:, band][:, near])  # compress dynamics
    frame_energy = spec.sum(axis=1)
    keep = frame_energy > np.percentile(frame_energy, 30)  # skip quiet frames
    if not keep.any():
        keep = np.ones_like(frame_energy, dtype=bool)
    spec = spec[keep]

    chroma_frames = np.zeros((len(spec), 12), dtype=np.float64)
    for pc in range(12):
        chroma_frames[:, pc] = spec[:, pcs == pc].sum(axis=1)
    chroma_frames /= chroma_frames.sum(axis=1, keepdims=True) + 1e-9
    return chroma_frames.mean(axis=0)


def _key_name(tonic: int, mode: str) -> str:
    name = PITCHES[tonic]
    # Use flats for the keys musicians usually spell that way.
    if mode == "major" and name in ("C#", "D#", "G#", "A#"):
        name = FLAT_NAMES[name]
    if mode == "minor" and name in ("D#", "A#"):
        name = FLAT_NAMES[name]
    return f"{name} {mode}"


def detect_key(audio: np.ndarray, sr: int) -> dict:
    c = chroma(audio, sr)
    if not np.isfinite(c).all() or c.sum() <= 0:
        return {"key": None}
    results = []
    for mode, profile in (("major", MAJOR_PROFILE), ("minor", MINOR_PROFILE)):
        for tonic in range(12):
            r = np.corrcoef(c, np.roll(profile, tonic))[0, 1]
            results.append((float(r), tonic, mode))
    results.sort(reverse=True)
    (best, tonic, mode), (second, t2, m2) = results[0], results[1]
    camelot = (CAMELOT_MAJOR if mode == "major" else CAMELOT_MINOR)[tonic]
    short = _key_name(tonic, mode).replace(" major", "").replace(" minor", "m")
    return {
        "key": _key_name(tonic, mode),
        "key_short": short,  # e.g. "Am", "Eb"
        "camelot": camelot,
        "confidence": round(max(0.0, best), 2),
        "alternative": _key_name(t2, m2),
    }


def chord_change_scores(audio: np.ndarray, sr: int, beats: list[float]) -> list[float]:
    """How much the harmony changes at each bar phase. Chords and bass notes
    usually change on beat 1, so the phase with the most change is likely
    the downbeat."""
    if len(beats) < 12:
        return [0.0] * 4
    x = _mono(audio)
    step = max(1, sr // 11025)
    x = x[::step]
    sr_d = sr / step
    n_fft, hop = 4096, 512
    mag = _stft_mag(x, n_fft, hop)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr_d)
    band = (freqs >= 40.0) & (freqs <= 2000.0)
    midi = 69 + 12 * np.log2(freqs[band] / 440.0)
    pcs = np.round(midi).astype(int) % 12
    spec = np.sqrt(mag[:, band])
    chroma_f = np.stack([spec[:, pcs == pc].sum(axis=1) for pc in range(12)], axis=1)
    centre = n_fft / 2 / sr_d

    def seg(t0, t1):
        a = int(max(0, (t0 - centre) * sr_d / hop))
        b = int(max(a + 1, (t1 - centre) * sr_d / hop))
        v = chroma_f[a:b].mean(axis=0) if b <= len(chroma_f) else None
        return None if v is None or not np.isfinite(v).all() else v

    change = np.zeros(len(beats))
    for i in range(2, len(beats) - 2):
        before, after = seg(beats[i - 2], beats[i]), seg(beats[i], beats[i + 2])
        if before is None or after is None:
            continue
        cos = before @ after / (np.linalg.norm(before) * np.linalg.norm(after) + 1e-9)
        change[i] = 1.0 - cos
    return [float(change[p::4].mean()) for p in range(4)]


def _z(v):
    v = np.asarray(v, dtype=float)
    return (v - v.mean()) / (v.std() + 1e-9) if v.std() > 1e-9 else np.zeros_like(v)


def analyse(stems: dict[str, np.ndarray], sr: int) -> dict:
    """stems: name → (channels, samples). Returns BPM + key info."""
    mix = sum(stems.values())
    drums = stems.get("drums")
    pitched = [v for k, v in stems.items() if k != "drums"]
    harmonic = sum(pitched) if pitched else mix

    tempo = detect_bpm(drums if drums is not None and np.abs(drums).max() > 1e-3 else mix, sr)
    key = detect_key(harmonic, sr)

    # Downbeat = drums say "kick, no snare" + harmony says "chord change".
    beats = tempo.get("beats", [])
    drum_scores = tempo.get("downbeat_scores", [0.0] * 4)
    harm_scores = chord_change_scores(harmonic, sr, beats) if pitched else [0.0] * 4
    combined = _z(drum_scores) + 1.2 * _z(harm_scores)
    downbeat = int(np.argmax(combined)) if len(beats) >= 4 else 0
    return {
        "bpm": tempo["bpm"],
        "bpm_confidence": tempo["confidence"],
        "beats": tempo.get("beats", []),
        "downbeat": downbeat,
        **{k: v for k, v in key.items() if k != "confidence"},
        "key_confidence": key.get("confidence"),
    }
