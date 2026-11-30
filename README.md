# Chrome Sampler

A Chrome extension for sampling music from YouTube. You can split any track, or just a section of it, into stems (vocals, drums, bass, guitar, piano and other). It also detects the BPM and key, gives each stem a waveform you can scrub through, and lets you download the ones you want as WAV files.

<p align="center"><img src="docs/screenshot.png" width="373" alt="Chrome Sampler popup showing six stems with waveforms"></p>

Stem splitting uses [Demucs](https://github.com/facebookresearch/demucs), Meta's open-source source-separation model. It runs in a small server **on your own machine**, so nothing is uploaded to anyone.

```
YouTube tab ──video URL──▶ local server ──yt-dlp──▶ audio (whole track or a section)
     │                          │
     └─(fallback) tab capture ─▶│  Demucs ──▶ vocals · drums · bass · guitar · piano · other
                                ▼
          popup: waveform player (click/drag to seek) · download each stem as WAV
```

## Requirements

- **Google Chrome** (or another Chromium browser: Edge, Brave, Arc)
- **Python 3.10+**
- **FFmpeg**
- **Node.js** (recommended; yt-dlp uses it to read YouTube's player)
- About 2 GB of disk space for PyTorch and the models

macOS and Linux are supported out of the box. On Windows, use WSL, or run the commands in `server/setup.sh` by hand.

On macOS with [Homebrew](https://brew.sh):

```bash
brew install python ffmpeg node
```

## Install

**1. Download the code**

```bash
git clone https://github.com/OWNER/REPO.git
cd REPO
```

Or click **Code → Download ZIP** on GitHub and unzip it.

**2. Set up the separation server** (one time, takes a few minutes)

```bash
cd server
./setup.sh
```

**3. Start the server.** Keep this terminal open while you use the extension.

```bash
./run.sh
```

The first split with each model downloads its weights (about 80 MB).

**4. Load the extension in Chrome**

1. Go to `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and choose the `extension` folder
4. Pin **Chrome Sampler** to your toolbar

The popup header shows a green light when it can reach the server.

## Usage

1. Open a video on YouTube and click the extension.
2. Choose how to split it:
   - **4 stems (fast)**: vocals, drums, bass, other
   - **4 stems (best quality)**: the same stems, about 4× slower
   - **6 stems**: adds guitar and piano
3. Pick **Whole track**, or **Section** with a start and end time (`1:23`, `1:23.5`). Pause the video where you want and hit **Now** to fill in the current time. A section splits much faster than a whole track.
4. Hit **Split stems**. The audio comes straight from YouTube, so you don't need to play it through. Watch the progress, or close the popup; the icon shows a tick when it's done.
5. In the player:
   - Click or drag any waveform to jump to that point.
   - Switch stems without losing your place.
   - Keys: `space` play/pause, `←`/`→` ±5 s (`shift` for ±1 s), `1`–`8` pick a stem.
6. Check the **BPM**, **Key** and **Camelot** code above the stems. Click any of them to copy it.
   - If the tempo comes out at half or double what you hear, use **½** or **2×** to fix it.
   - Hover over the key to see the next most likely key.
7. Download single stems with **WAV**, or use **Download all**. Files go to `Downloads/Chrome Sampler/<track title>/`, named like `Track - drums - 124bpm Am.wav`.

Besides the model's stems, you also get **Instrumental** (everything except vocals) and the **Full mix**.

**Record tab audio instead** works on any site, not just YouTube. It records in real time while the tab plays.

## BPM and key detection

Detection runs on the separated stems, which makes it more reliable than working on a full mix:

- **Tempo** comes from the drums stem. Kicks and snares count more than hi-hats, so it doesn't lock onto double time.
- **Key** comes from everything except the drums. Their combined notes are compared against major and minor key profiles (Krumhansl–Kessler).

It's an estimate. Tracks without drums, with tempo changes or with ambiguous harmony can come out wrong. Relative keys are the most common mix-up (A minor vs C major); they share the same Camelot number.

## Speed

Splitting runs on the CPU by default. On an Apple Silicon Mac, the fast model takes about a third to half of the track's length (a 3-minute song takes about 1–1.5 minutes). With an NVIDIA GPU it uses CUDA automatically and is much faster.

## Configuration

Environment variables for `server/server.py`:

| Variable | Default | |
| --- | --- | --- |
| `SAMPLER_PORT` | `8765` | If you change this, also change `SERVER` in `extension/background.js` and `extension/popup.js` |
| `SAMPLER_DEVICE` | `cuda` if available, else `cpu` | `cpu`, `cuda` or `mps` |
| `SAMPLER_JOBS_DIR` | `server/jobs` | Where recordings and stems are kept. Delete it to free space. |

## Troubleshooting

- **"server offline"**: start the server with `server/run.sh` and leave that terminal open.
- **Fetching from YouTube fails**: YouTube changes often, so update yt-dlp first:
  ```bash
  server/.venv/bin/pip install -U yt-dlp
  ```
  Also make sure Node.js is installed.
- **Age-restricted or members-only videos** can't be fetched. Use **Record tab audio instead**.
- **No sound while recording tab audio**: the extension routes the audio back to your speakers. If it stays silent, reload the YouTube tab and try again.

## Legal

This is a tool for personal sampling and practice. Downloading from YouTube with yt-dlp goes against YouTube's Terms of Service. Only sample material you have the rights to use, and clear samples before releasing anything.

## Credits and licence

MIT licensed, see [LICENSE](LICENSE). Built on Demucs, yt-dlp, PyTorch, FastAPI, and the Unbounded and IBM Plex fonts; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
