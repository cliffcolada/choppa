"""
Choppa – local stem-separation server.

Two ways to get audio in:
  * POST /separate      – a WAV recorded by the extension (tab capture)
  * POST /separate_url  – a YouTube URL; the audio is fetched with yt-dlp
                          (much faster than recording in real time)

Stems are split with Demucs (Meta's open-source source-separation model) and
served back as WAVs, together with waveform peaks for the extension's player.

Run:  python server.py        (listens on http://127.0.0.1:8765)
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel

HOST = os.environ.get("SAMPLER_HOST", "127.0.0.1")
PORT = int(os.environ.get("SAMPLER_PORT", "8765"))
JOBS_DIR = Path(os.environ.get("SAMPLER_JOBS_DIR", Path(__file__).parent / "jobs"))
JOBS_DIR.mkdir(parents=True, exist_ok=True)

# Model presets offered to the extension.
MODELS = {
    "htdemucs": "4 stems – vocals, drums, bass, other (fast)",
    "htdemucs_ft": "4 stems – fine-tuned, best quality (~4x slower)",
    "htdemucs_6s": "6 stems – vocals, drums, bass, guitar, piano, other",
}

ALLOWED_HOSTS = re.compile(
    r"^https?://((www|m|music)\.)?(youtube\.com|youtu\.be)/", re.IGNORECASE
)


def pick_device() -> str:
    forced = os.environ.get("SAMPLER_DEVICE")
    if forced:
        return forced
    if torch.cuda.is_available():
        return "cuda"
    # MPS is skipped by default: some Demucs FFT ops are unsupported/slow there.
    return "cpu"


DEVICE = pick_device()

app = FastAPI(title="Choppa")
# Only the Choppa extension may use the server. Browsers attach an Origin
# header to cross-site requests, so a web page open in another tab can't
# start downloads, read jobs or delete them. Requests with no Origin (curl,
# <audio> tags in the extension) are let through: they can't come from a page
# that wants to read the answer.
EXTENSION_ORIGIN = re.compile(r"^chrome-extension://[a-p]{32}$")


@app.middleware("http")
async def only_extension(request: Request, call_next):
    origin = request.headers.get("origin")
    if origin and not EXTENSION_ORIGIN.match(origin):
        return JSONResponse({"detail": "Only the Choppa extension can use this server."}, status_code=403)
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=EXTENSION_ORIGIN.pattern,
    allow_methods=["*"],
    allow_headers=["*"],
)

jobs: dict[str, dict] = {}
jobs_lock = threading.Lock()
executor = ThreadPoolExecutor(max_workers=1)  # one job at a time
_models: dict[str, torch.nn.Module] = {}


def load_model(name: str):
    from demucs.pretrained import get_model

    if name not in _models:
        model = get_model(name)
        model.eval()
        _models[name] = model
    return _models[name]


class Cancelled(Exception):
    """Raised inside a running job once the user has cancelled it."""


ACTIVE = ("downloading", "loading_model", "separating", "analysing")


def check_cancel(job_id: str | None):
    if not job_id:
        return
    with jobs_lock:
        if jobs.get(job_id, {}).get("cancelled"):
            raise Cancelled()


def update_job(job_id: str, **fields):
    with jobs_lock:
        if job_id in jobs:  # may have been cancelled/deleted
            jobs[job_id].update(fields)


def new_job(model: str, **extra) -> tuple[str, Path]:
    job_id = uuid.uuid4().hex[:12]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True)
    with jobs_lock:
        jobs[job_id] = {
            "id": job_id,
            "model": model,
            "status": "queued",
            "progress": 0.0,
            "stems": [],
            "created": time.time(),
            **extra,
        }
        meta = {k: jobs[job_id][k] for k in ("model", "created", *extra)}
    # Saved so an unfinished job can resume if the server restarts.
    (job_dir / "job.json").write_text(json.dumps(meta))
    return job_id, job_dir


# ---------------------------------------------------------------- progress ---


class _ProgressShim:
    """Stands in for the `tqdm` module inside demucs.apply so we can report
    separation progress. Jobs run one at a time, so a single global is fine."""

    job_id: str | None = None
    passes_total = 1
    pass_index = 0

    @classmethod
    def tqdm(cls, iterable, **_kwargs):
        items = list(iterable)
        total = max(1, len(items))
        job_id, p = cls.job_id, cls.pass_index
        for i, item in enumerate(items):
            check_cancel(job_id)
            yield item
            if job_id:
                frac = (p + (i + 1) / total) / cls.passes_total
                update_job(job_id, progress=round(min(frac, 1.0), 3))
        cls.pass_index += 1


def install_progress_shim():
    import demucs.apply

    demucs.apply.tqdm = _ProgressShim


# -------------------------------------------------------------- fetching ---


def fetch_youtube(job_id: str, url: str, job_dir: Path):
    """Download best audio with yt-dlp and convert it to original.wav."""
    update_job(job_id, status="downloading", progress=0.0)
    cmd = [
        sys.executable, "-m", "yt_dlp",
        "--no-playlist",
        "--newline",
        "--no-simulate",
        "--print", "before_dl:TITLE %(title)s",
        "--progress-template", "download:PROGRESS %(progress._percent_str)s",
        "-f", "bestaudio/best",
        "-x", "--audio-format", "wav",
        "--postprocessor-args", "ffmpeg:-ar 44100 -ac 2",
        "-o", str(job_dir / "source.%(ext)s"),
        url,
    ]
    node = shutil.which("node")
    if node:
        cmd[3:3] = ["--js-runtimes", f"node:{node}"]

    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )
    tail: list[str] = []
    for line in proc.stdout:  # type: ignore[union-attr]
        try:
            check_cancel(job_id)
        except Cancelled:
            proc.kill()
            raise
        line = line.strip()
        tail = (tail + [line])[-15:]
        if line.startswith("TITLE "):
            update_job(job_id, title=line[6:])
        elif line.startswith("PROGRESS "):
            try:
                pct = float(line.split()[1].rstrip("%"))
                update_job(job_id, progress=round(pct / 100, 3))
            except (ValueError, IndexError):
                pass
    if proc.wait() != 0:
        errors = [l for l in tail if "ERROR" in l] or tail[-3:]
        raise RuntimeError("Download failed: " + " ".join(errors))

    wav = job_dir / "source.wav"
    if not wav.exists():
        raise RuntimeError("Download finished but no audio file was produced")
    wav.rename(job_dir / "original.wav")


def trim(path: Path, start: float | None, end: float | None):
    if not start and not end:
        return
    info = sf.info(path)
    sr = info.samplerate
    a = int(max(0.0, start or 0.0) * sr)
    b = int(end * sr) if end else info.frames
    b = min(b, info.frames)
    if b - a < sr * 0.5:
        raise RuntimeError("Selected section is shorter than half a second")
    data, _ = sf.read(path, start=a, stop=b, dtype="float32", always_2d=True)
    sf.write(path, data, sr, subtype="PCM_16")


# ------------------------------------------------------------ separating ---


def separate(job_id: str, model_name: str):
    import julius
    from demucs.apply import BagOfModels, apply_model

    job_dir = JOBS_DIR / job_id
    update_job(job_id, status="loading_model", progress=0.0)
    model = load_model(model_name)

    update_job(job_id, status="separating", progress=0.0, started=time.time())
    data, sr = sf.read(job_dir / "original.wav", dtype="float32", always_2d=True)
    update_job(job_id, duration=round(len(data) / sr, 2))
    wav = torch.from_numpy(data.T.copy())  # (channels, samples)
    if wav.shape[0] == 1:
        wav = wav.repeat(2, 1)
    elif wav.shape[0] > 2:
        wav = wav[:2]
    if sr != model.samplerate:
        wav = julius.resample_frac(wav, sr, model.samplerate)

    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    normed = (wav - mean) / std

    install_progress_shim()
    _ProgressShim.job_id = job_id
    _ProgressShim.pass_index = 0
    _ProgressShim.passes_total = len(model.models) if isinstance(model, BagOfModels) else 1
    try:
        with torch.no_grad():
            sources = apply_model(
                model,
                normed[None],
                device=DEVICE,
                shifts=1,
                split=True,
                overlap=0.25,
                progress=True,  # routed to _ProgressShim
            )[0]
    finally:
        _ProgressShim.job_id = None
    sources = sources * std + mean

    stems = []
    instrumental = torch.zeros_like(wav)
    for name, src in zip(model.sources, sources):
        write_wav(job_dir / f"{name}.wav", src, model.samplerate)
        stems.append(name)
        if name != "vocals":
            instrumental += src
    if "vocals" in model.sources:
        write_wav(job_dir / "instrumental.wav", instrumental, model.samplerate)
        stems.append("instrumental")

    check_cancel(job_id)
    update_job(job_id, status="analysing", progress=1.0)
    info = None
    try:
        from analysis import analyse

        info = analyse(
            {name: src.detach().cpu().numpy() for name, src in zip(model.sources, sources)},
            model.samplerate,
        )
        (job_dir / "analysis.json").write_text(json.dumps(info))
    except Exception:  # noqa: BLE001 – analysis is a bonus, never fail the job
        traceback.print_exc()

    if info is not None:
        check_cancel(job_id)
        try:
            from chords import detect_chords

            ch = detect_chords(
                {name: src.detach().cpu().numpy() for name, src in zip(model.sources, sources)},
                model.samplerate, info.get("beats"), info.get("downbeat") or 0, info.get("key"),
            )
            (job_dir / "chords.json").write_text(json.dumps(ch))
            from chords import merge_key

            if merge_key(info, ch):
                (job_dir / "analysis.json").write_text(json.dumps(info))
        except Exception:  # noqa: BLE001 – same: a bonus
            traceback.print_exc()

    update_job(job_id, status="done", progress=1.0, stems=stems, analysis=info,
               finished=time.time())


def run_job(job_id: str, model_name: str, url: str | None = None,
            start: float | None = None, end: float | None = None):
    job_dir = JOBS_DIR / job_id
    try:
        check_cancel(job_id)  # cancelled while it waited in the queue
        if url:
            fetch_youtube(job_id, url, job_dir)
        check_cancel(job_id)
        trim(job_dir / "original.wav", start, end)
        separate(job_id, model_name)
    except Cancelled:
        print(f"Job {job_id} cancelled")
        with jobs_lock:
            jobs.pop(job_id, None)
        shutil.rmtree(job_dir, ignore_errors=True)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        update_job(job_id, status="error", error=str(exc))


def write_wav(path: Path, tensor: torch.Tensor, sr: int):
    audio = tensor.detach().cpu().numpy().T
    audio = np.clip(audio, -1.0, 1.0)
    sf.write(path, audio, sr, subtype="PCM_24")


def compute_peaks(path: Path, buckets: int) -> dict:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    mono = np.abs(data).max(axis=1)
    n = len(mono)
    buckets = max(1, min(buckets, n))
    edges = np.linspace(0, n, buckets + 1).astype(int)
    peaks = np.maximum.reduceat(mono, edges[:-1]) if n else np.zeros(buckets)
    return {"duration": n / sr, "peaks": [round(float(p), 3) for p in peaks]}


# ----------------------------------------------------------------- routes ---


class UrlJob(BaseModel):
    url: str
    model: str = "htdemucs"
    start: float | None = None  # seconds
    end: float | None = None


@app.get("/health")
def health():
    return {"ok": True, "device": DEVICE, "models": MODELS}


@app.post("/separate")
async def create_job(
    file: UploadFile = File(...),
    model: str = Form("htdemucs"),
    title: str = Form(""),
):
    if model not in MODELS:
        raise HTTPException(400, f"Unknown model '{model}'")
    job_id, job_dir = new_job(model, title=title, source="recording")
    with open(job_dir / "original.wav", "wb") as out:
        shutil.copyfileobj(file.file, out)
    executor.submit(run_job, job_id, model)
    return jobs[job_id]


@app.post("/separate_url")
def create_url_job(req: UrlJob):
    if req.model not in MODELS:
        raise HTTPException(400, f"Unknown model '{req.model}'")
    if not ALLOWED_HOSTS.match(req.url):
        raise HTTPException(400, "Only YouTube URLs are supported")
    if req.start is not None and req.end is not None and req.end <= req.start:
        raise HTTPException(400, "End must be after start")
    job_id, _ = new_job(req.model, source="youtube", url=req.url,
                        start=req.start, end=req.end)
    executor.submit(run_job, job_id, req.model, req.url, req.start, req.end)
    return jobs[job_id]


@app.get("/jobs/{job_id}")
def job_status(job_id: str):
    with jobs_lock:
        job = jobs.get(job_id)
        if job:
            out = dict(job)
            if job["status"] == "queued":
                out["ahead"] = sum(
                    1 for j in jobs.values()
                    if not j.get("cancelled") and j is not job
                    and (j["status"] in ACTIVE
                         or (j["status"] == "queued" and j["created"] < job["created"]))
                )
            return out
    job = job_from_disk(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    with jobs_lock:
        jobs[job_id] = job
    return dict(job)


STEM_ORDER = ["drums", "bass", "other", "vocals", "guitar", "piano", "instrumental"]


def job_from_disk(job_id: str) -> dict | None:
    """Rebuild a finished job after a server restart from the files it left."""
    if not re.fullmatch(r"[0-9a-f]{12}", job_id):
        return None
    job_dir = JOBS_DIR / job_id
    if not (job_dir / "original.wav").is_file():
        return None
    stems = [s for s in STEM_ORDER if (job_dir / f"{s}.wav").is_file()]
    if not stems:
        return None
    analysis = None
    if (job_dir / "analysis.json").is_file():
        try:
            analysis = json.loads((job_dir / "analysis.json").read_text())
        except ValueError:
            pass
    info = sf.info(job_dir / "original.wav")
    meta = {}
    if (job_dir / "job.json").is_file():
        try:
            meta = json.loads((job_dir / "job.json").read_text())
        except ValueError:
            pass
    return {**meta, "id": job_id, "status": "done", "progress": 1.0, "stems": stems,
            "analysis": analysis, "duration": round(info.duration, 2)}


def stem_path(job_id: str, stem: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{12}", job_id) or not re.fullmatch(r"[a-z_]+", stem):
        raise HTTPException(400, "Bad job or stem name")
    path = JOBS_DIR / job_id / f"{stem}.wav"
    if not path.is_file():
        raise HTTPException(404, "Stem not found")
    return path


@app.get("/jobs/{job_id}/{stem}.wav")
def get_stem(job_id: str, stem: str, start: float | None = None, end: float | None = None):
    path = stem_path(job_id, stem)
    if start is None and end is None:
        # FileResponse supports HTTP Range requests, so the player can seek.
        return FileResponse(path, media_type="audio/wav", filename=f"{stem}.wav")
    return Response(slice_wav(path, start or 0.0, end), media_type="audio/wav",
                    headers={"Content-Disposition": f'attachment; filename="{stem}-loop.wav"'})


def slice_wav(path: Path, start: float, end: float | None) -> bytes:
    """Sample-accurate cut with 2 ms edge fades so the loop doesn't click."""
    import io

    info = sf.info(path)
    sr = info.samplerate
    a = max(0, int(round(start * sr)))
    b = info.frames if end is None else min(info.frames, int(round(end * sr)))
    if b - a < int(0.05 * sr):
        raise HTTPException(400, "Loop is too short")
    data, _ = sf.read(path, start=a, stop=b, dtype="float32", always_2d=True)
    fade = min(len(data) // 4, int(0.002 * sr))
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)[:, None]
        data[:fade] *= ramp
        data[-fade:] *= ramp[::-1]
    buf = io.BytesIO()
    sf.write(buf, data, sr, format="WAV", subtype="PCM_24")
    return buf.getvalue()


_chord_locks: dict[str, threading.Lock] = {}


@app.get("/jobs/{job_id}/chords")
def get_chords(job_id: str, bpb: int = 4):
    """Chord chart for a finished job. Worked out after the split; older jobs
    get it here on first request (a few seconds). bpb = detected beats per
    bar: 8 when the user marked the tempo as double time (½×), 2 for 2×."""
    from chords import VERSION, detect_chords, merge_key

    if not re.fullmatch(r"[0-9a-f]{12}", job_id):
        raise HTTPException(400, "Bad job id")
    if bpb not in (2, 4, 8):
        raise HTTPException(400, "bpb must be 2, 4 or 8")
    job_dir = JOBS_DIR / job_id
    cache = job_dir / ("chords.json" if bpb == 4 else f"chords-bpb{bpb}.json")
    with jobs_lock:
        lock = _chord_locks.setdefault(job_id, threading.Lock())
    with lock:
        if cache.is_file():
            try:
                data = json.loads(cache.read_text())
                if data.get("version") == VERSION:
                    return data
            except ValueError:
                pass
        names = [s for s in ("other", "guitar", "piano", "bass") if (job_dir / f"{s}.wav").is_file()]
        if not any(n != "bass" for n in names):
            raise HTTPException(404, "No stems to read chords from")
        info = {}
        if (job_dir / "analysis.json").is_file():
            try:
                info = json.loads((job_dir / "analysis.json").read_text())
            except ValueError:
                pass
        stems, sr = {}, 44100
        for n in names:
            data, sr = sf.read(job_dir / f"{n}.wav", dtype="float32", always_2d=True)
            stems[n] = data.T
        result = detect_chords(stems, sr, info.get("beats"), info.get("downbeat") or 0,
                               info.get("key_audio") or info.get("key"), beats_per_bar=bpb)
        cache.write_text(json.dumps(result))
        if bpb == 4 and info and merge_key(info, result):
            (job_dir / "analysis.json").write_text(json.dumps(info))
        return result


@app.get("/jobs/{job_id}/{stem}/peaks")
def get_peaks(job_id: str, stem: str, n: int = 400):
    path = stem_path(job_id, stem)
    n = max(50, min(n, 2000))
    cache = path.with_name(f"{stem}.peaks{n}.json")
    if cache.is_file():
        return json.loads(cache.read_text())
    result = compute_peaks(path, n)
    cache.write_text(json.dumps(result))
    return result


@app.delete("/jobs/{job_id}")
def delete_job(job_id: str):
    if not re.fullmatch(r"[0-9a-f]{12}", job_id):
        raise HTTPException(400, "Bad job id")
    with jobs_lock:
        job = jobs.get(job_id)
        if job and job["status"] in ("queued", *ACTIVE):
            # The worker stops at its next checkpoint and cleans up.
            job["cancelled"] = True
            job["status"] = "cancelled"
            return {"ok": True, "cancelling": True}
        jobs.pop(job_id, None)
    shutil.rmtree(JOBS_DIR / job_id, ignore_errors=True)
    return {"ok": True}


def resume_unfinished():
    """Re-queue jobs that were waiting or running when the server stopped."""
    pending = []
    for job_dir in JOBS_DIR.iterdir():
        meta_file = job_dir / "job.json"
        if not meta_file.is_file() or (job_dir / "analysis.json").is_file():
            continue
        if any((job_dir / f"{s}.wav").is_file() for s in ("drums", "vocals")):
            continue  # finished (older job without analysis)
        try:
            meta = json.loads(meta_file.read_text())
        except ValueError:
            continue
        if meta.get("model") not in MODELS:
            continue
        if not meta.get("url") and not (job_dir / "original.wav").is_file():
            continue
        pending.append((meta.get("created", 0), job_dir.name, meta))
    for _, job_id, meta in sorted(pending):
        with jobs_lock:
            jobs[job_id] = {"id": job_id, "status": "queued", "progress": 0.0, "stems": [], **meta}
        if meta.get("url") and not (JOBS_DIR / job_id / "original.wav").is_file():
            executor.submit(run_job, job_id, meta["model"], meta["url"], meta.get("start"), meta.get("end"))
        else:
            executor.submit(run_job, job_id, meta["model"])
        print(f"Resumed unfinished job {job_id}")


if __name__ == "__main__":
    import uvicorn

    resume_unfinished()
    print(f"Choppa server on http://{HOST}:{PORT} (device: {DEVICE})")
    uvicorn.run(app, host=HOST, port=PORT)
