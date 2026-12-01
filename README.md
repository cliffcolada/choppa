# Chrome Sampler

A Chrome extension for sampling music from YouTube. You can split a whole track, or a section you record, into stems (vocals, drums, bass, guitar, piano and other). It also detects the BPM and key, gives each stem a waveform you can scrub through, cuts bar-length loops on the beat, and lets you download the ones you want as WAV files. A built-in **Studio** lets you chop one-shots, sequence them into new patterns and add FX.

<p align="center"><img src="docs/screenshot.png" width="330" alt="Chrome Sampler side panel showing six stems with waveforms"></p>

Stem splitting uses [Demucs](https://github.com/facebookresearch/demucs), Meta's open-source source-separation model. It runs in a small server **on your own machine**, so nothing is uploaded to anyone.

```
YouTube tab ──video URL──▶ local server ──yt-dlp──▶ audio (whole track)
     │                          │
     └─ record a section ──────▶│  Demucs ──▶ vocals · drums · bass · guitar · piano · other
                                ▼
     side panel: waveform player · loops · Studio · download each stem as WAV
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

Click the toolbar icon to open Chrome Sampler in the **side panel** next to the page. It stays open while you browse, and you can drag its left edge to make it wider. The header shows a green light when it can reach the server.

## Usage

1. Open a video on YouTube and click the extension.
2. Choose how to split it:
   - **4 stems (fast)**: vocals, drums, bass, other
   - **4 stems (best quality)**: the same stems, about 4× slower
   - **6 stems**: adds guitar and piano
3. Under **Get the audio**, pick one:
   - **Whole track**: hit **Split stems**. The audio comes straight from YouTube, so you don't need to play it.
   - **Record a section**: hit **Start recording**, play the part you want on the page, then hit **Stop & split**. The panel stays open while you play the page. This also works on sites other than YouTube. Chrome only allows recording a tab after you've clicked the extension's toolbar icon on that tab. If you opened the panel from a different tab, the panel asks you to click the icon, and recording starts the moment you do.
4. Watch the progress, or close the panel; the icon shows a tick when it's done.
5. In the player:
   - Click or drag any waveform to jump to that point.
   - Switch stems without losing your place.
   - Keys: `space` play/pause, `←`/`→` ±5 s (`shift` for ±1 s), `1`–`8` pick a stem.
6. Check the **BPM**, **Key** and **Camelot** code above the stems. Click any of them to copy it.
   - If the tempo comes out at half or double what you hear, use **½** or **2×** to fix it.
   - Hover over the key to see the next most likely key.
7. To make a loop, pick **Loop: 1 / 2 / 4 / 8 bars**. The loop snaps to the bar you're at and plays round and round. The highlighted area on the waveforms shows it.
   - Click a waveform outside the loop to move it to that bar, or use `[` and `]` to step a bar at a time.
   - If the loop starts on the wrong beat (e.g. beat 3 instead of 1), use **−1 beat** / **+1 beat** to shift it.
8. Download single stems with **WAV**, or use **Download all**. With a loop on, the buttons read **LOOP** and **Download loops**, and you get just the looped bars, cut exactly on the beat. Files go to `Downloads/Chrome Sampler/<track title>/`, named like `Track - drums - 124bpm Am - 4 bars.wav`.

### Studio

Click **Open in Studio** in the player to switch the panel to the Studio for the current track. **← Back** returns to the player. Widen the panel for a roomier piano roll.

- **One-shot:** pick a stem, then drag across the waveform to choose a hit. Detected hits are marked underneath, and selections snap to them (hold `Alt` to turn snapping off).
  - **◂ Hit / Hit ▸** jump between hits.
  - **From loop** zooms to the loop you set in the player.
  - **Reverse** flips the sample.
  - `P` previews it.
- **Sequencer:** plays your one-shot on a piano roll in the track's key.
  - **Rhythm** plays it at its own pitch. **Melody** and **Chords** repitch it to notes of the scale.
  - **Patterns:** Basic, Offbeat, Chop, Gallop, 3-3-2 and Sparse. Choose 1, 2 or 4 bars and short, mixed or long notes.
  - **Generate** rolls a new variation.
  - Click to add notes, drag to lengthen them, and drag in the lower lane to set velocity.
  - Sliders for **Swing**, **Humanize**, **Pitch** and **Level**. `Space` plays and stops.
- **FX:** Filter, Drive, Bitcrush, tempo-synced Delay, and Reverb.
- **Export:**
  - **Loop WAV** renders the pattern with FX, so it loops seamlessly with its tails wrapped round to the start.
  - **MIDI** gives you the notes to use with your own instruments.
  - **One-shot WAV** gives you the processed hit.

Studio settings are saved per track, so you can close the tab and come back to it.

Besides the model's stems, you also get **Instrumental** (everything except vocals) and the **Full mix**.

## BPM and key detection

Detection runs on the separated stems, which makes it more reliable than working on a full mix:

- **Tempo** comes from the drums stem. Kicks and snares count more than hi-hats, so it doesn't lock onto double time.
- **Key** comes from everything except the drums. Their combined notes are compared against major and minor key profiles (Krumhansl–Kessler).

It's an estimate. Tracks without drums, with tempo changes or with ambiguous harmony can come out wrong. Relative keys are the most common mix-up (A minor vs C major); they share the same Camelot number.

### Loops

After splitting, the extension finds every beat in the drums stem with a dynamic-programming beat tracker. Each beat is placed within a few milliseconds. It then guesses where bar 1 falls from two cues:

- **Drums:** a kick without a snare usually marks beat 1.
- **Harmony:** chords and bass notes usually change on beat 1.

The beat positions follow the track's real timing, so loops of live drummers stay on the beat. Beat 1 is the less certain part: on unusual patterns it can land a beat or two off, which is what the nudge buttons are for. Tracks without drums fall back to an even grid at the detected BPM.

Loops are cut sample-accurately with 2 ms fades at each end so they don't click.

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
- **Age-restricted or members-only videos** can't be fetched. Use **Record a section** instead.
- **No sound while recording**: the extension routes the audio back to your speakers. If it stays silent, reload the YouTube tab and try again.

## Legal

This is a tool for personal sampling and practice. Downloading from YouTube with yt-dlp goes against YouTube's Terms of Service. Only sample material you have the rights to use, and clear samples before releasing anything.

## Credits and licence

MIT licensed, see [LICENSE](LICENSE). Built on Demucs, yt-dlp, PyTorch, FastAPI, and the Unbounded and IBM Plex fonts; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
