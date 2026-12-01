# Third-party notices

The code in this repository is MIT-licensed (see `LICENSE`). It relies on the
following projects, each under its own licence.

## Bundled in this repository

| Asset | Location | Licence |
| --- | --- | --- |
| [Unbounded](https://github.com/googlefonts/unbounded) font | `extension/fonts/unbounded-*.woff2` | SIL Open Font License 1.1 |
| [IBM Plex Mono](https://github.com/IBM/plex) font | `extension/fonts/ibm-plex-mono-*.woff2` | SIL Open Font License 1.1 |

## Installed by `server/setup.sh` (not included here)

| Package | Licence |
| --- | --- |
| [Demucs](https://github.com/facebookresearch/demucs) (code) | MIT |
| Demucs pretrained models (`htdemucs`, `htdemucs_ft`, `htdemucs_6s`), downloaded on first use | MIT (see the Demucs repository) |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | Unlicense |
| [PyTorch](https://github.com/pytorch/pytorch) / torchaudio | BSD-3-Clause |
| [FastAPI](https://github.com/fastapi/fastapi), [Uvicorn](https://github.com/encode/uvicorn) | MIT / BSD-3-Clause |
| [python-soundfile](https://github.com/bastibe/python-soundfile), [NumPy](https://github.com/numpy/numpy) | BSD-3-Clause |

[FFmpeg](https://ffmpeg.org) must be installed separately (LGPL/GPL, depending on the build).
