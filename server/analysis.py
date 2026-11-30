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
        return {"bpm": None, "confidence": 0.0}

    # Spectral-flux onset envelope on a log-compressed spectrogram, split into
    # bands. Kicks/snares (low/mid) mark the beat; hi-hats (high) often tick
    # twice per beat, so they're down-weighted to avoid double-time answers.
    logmag = np.log1p(100.0 * mag)
    diff = np.maximum(0.0, np.diff(logmag, axis=0))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr_d)
    flux = np.zeros(len(diff))
    beat_flux = np.zeros(len(diff))  # kick + snare only
    for f_lo, f_hi, weight in ((0, 200, 1.0), (200, 2500, 0.8), (2500, sr_d / 2 + 1, 0.3)):
        band = diff[:, (freqs >= f_lo) & (freqs < f_hi)].sum(axis=1)
        band = band / (band.std() + 1e-9)
        flux += weight * band
        if f_hi <= 2500:
            # Linear (uncompressed) flux here, so loud kicks/snares dominate
            # quiet hats that leak into these bands.
            sel = (freqs >= f_lo) & (freqs < f_hi)
            lin = np.maximum(0.0, np.diff(mag[:, sel], axis=0)).sum(axis=1)
            beat_flux += lin / (lin.std() + 1e-9)
    # Remove slow trends, keep the transients.
    k = max(1, int(fps * 0.5))
    trend = np.convolve(flux, np.ones(k) / k, mode="same")
    env = np.maximum(0.0, flux - trend)
    if env.max() <= 0:
        return {"bpm": None, "confidence": 0.0}
    env = (env - env.mean()) / (env.std() + 1e-9)

    # Autocorrelation via FFT.
    n = len(env)
    spec = np.fft.rfft(env, 2 * n)
    ac = np.fft.irfft(spec * np.conj(spec))[:n]
    ac /= ac[0] + 1e-9

    min_lag = int(np.floor(fps * 60.0 / hi))
    max_lag = min(n - 2, int(np.ceil(fps * 60.0 / lo)))
    if max_lag <= min_lag + 2:
        return {"bpm": None, "confidence": 0.0}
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

    # Snap to the nearest whole BPM when it's very close (most produced music).
    if abs(bpm - round(bpm)) < 0.35:
        bpm = float(round(bpm))

    confidence = float(np.clip(score[i] / (np.abs(score).max() + 1e-9), 0, 1))
    return {"bpm": round(bpm, 1), "confidence": round(confidence, 2)}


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


def analyse(stems: dict[str, np.ndarray], sr: int) -> dict:
    """stems: name → (channels, samples). Returns BPM + key info."""
    mix = sum(stems.values())
    drums = stems.get("drums")
    pitched = [v for k, v in stems.items() if k != "drums"]
    harmonic = sum(pitched) if pitched else mix

    tempo = detect_bpm(drums if drums is not None and np.abs(drums).max() > 1e-3 else mix, sr)
    key = detect_key(harmonic, sr)
    return {
        "bpm": tempo["bpm"],
        "bpm_confidence": tempo["confidence"],
        **{k: v for k, v in key.items() if k != "confidence"},
        "key_confidence": key.get("confidence"),
    }
