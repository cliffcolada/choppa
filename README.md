# Choppa

A Chrome extension for sampling music from YouTube. You can split a whole track, or a section you record, into stems (vocals, drums, bass, guitar, piano and other). It also detects the BPM, key and **chords**, gives each stem a waveform you can scrub through, cuts bar-length loops on the beat, and lets you download the ones you want as WAV files. A built-in **Studio** lets you chop one-shots, sequence them into new patterns and add FX.

<p align="center"><img src="docs/screenshot.png" width="360" alt="Choppa side panel showing six stems with waveforms"></p>

Stem splitting uses [Demucs](https://github.com/facebookresearch/demucs), Meta's open-source source-separation model. It runs in a small server **on your own machine**, so nothing is uploaded to anyone.

```
YouTube tab ──video URL──▶ local server ──yt-dlp──▶ audio (whole track)
     │                          │
     └─ record a section ──────▶│  Demucs ──▶ vocals · drums · bass · guitar · piano · other
                                ▼
     side panel: waveform player · loops · chord chart · Studio · WAV + MIDI downloads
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
git clone https://github.com/cliffcolada/choppa.git
cd choppa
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
4. Pin **Choppa** to your toolbar

Click the toolbar icon to open Choppa in the **side panel** next to the page. It stays open while you browse, and you can drag its left edge to make it wider. The header shows a green light when it can reach the server.

## Updating

Choppa doesn't update itself. To get a new version, update both the extension and the server.

**1. Get the new code**

If you used `git clone`:

```bash
cd choppa
git pull
```

If you downloaded the ZIP, download the new one and copy its contents **over** your existing `choppa` folder, replacing files when asked. Don't delete the old folder first: it holds the server's Python setup (`server/.venv`) and your saved splits (`server/jobs`).

**2. Restart the server.** Press Ctrl+C in its terminal, then run `./run.sh` again.

**3. Reload the extension.** Go to `chrome://extensions` and click the reload icon on **Choppa**. The version number in the side panel shows which version you're on.

You don't need to run `./setup.sh` again unless the release notes say so. If you start fresh in a new folder instead, run `./setup.sh` there, then remove the old Choppa from `chrome://extensions` and use **Load unpacked** on the new `extension` folder.

Always update both parts: a new extension with an old server can't use new features (for example, the Chords tab needs the v0.8 server).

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
8. Download single stems with **WAV**, or use **Download all**. With a loop on, the buttons read **LOOP** and **Download loops**, and you get just the looped bars, cut exactly on the beat. Files go to `Downloads/Choppa/<track title>/`, named like `Track - drums - 124bpm Am - 4 bars.wav`.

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

### Chords

Switch the player to the **Chords** tab to see the track's chords while it plays.

<p align="center"><img src="docs/chords.png" width="360" alt="Choppa Chords tab: current chord, piano, main progression and bar chart"></p>

- The current chord appears in large type with its Roman numeral (e.g. `vi`) and the next chord. A piano shows its notes, with the bass note in a darker shade. Click the chord to hear it.
- **Main progression** is the chord loop that repeats most through the track, e.g. `Am – F – C – G (vi – IV – I – V)`. You can:
  - click a chord to hear it,
  - **Loop it** to play that section round and round,
  - **Copy** it as text,
  - download it as **MIDI**.
- The **bar chart** lists every bar with its chords. Click a bar to jump there. With a loop on, clicking a bar moves the loop there.
- **Transpose** moves everything up or down by semitones, including the piano, the chart and the MIDI. Click the number to reset it.
- **Simple** shows plain major and minor chords. **Full** adds 7ths, sus chords and slash chords (e.g. `C/E`).
- If you fixed the tempo with **½** or **2×**, the chart re-reads the bars at the corrected length, so a double-time track shows two chords per bar the way you'd write it.
- **Chords MIDI** exports the whole song on the track's tempo grid, with chords and bass on separate tracks, so you can drop it into your DAW and play it with your own sounds. The chords are voiced to move smoothly from one to the next.

Studio settings are saved per track, so you can close the tab and come back to it.

Besides the model's stems, you also get **Instrumental** (everything except vocals) and the **Full mix**.

## BPM and key detection

Detection runs on the separated stems, which makes it more reliable than working on a full mix:

- **Tempo** comes from the drums stem. Kicks and snares count more than hi-hats, so it doesn't lock onto double time.
- **Key** comes from everything except the drums. Their combined notes are compared against major and minor key profiles (Krumhansl–Kessler).

It's an estimate. Tracks without drums, with tempo changes or with ambiguous harmony can come out wrong. Relative keys are the most common mix-up (A minor vs C major); they share the same Camelot number.

### Chords

Chords are read from the stems as well: the harmony comes from the **other** stem (plus **guitar** and **piano** with the 6-stem model), and the root from the **bass** stem. Vocals and drums are left out, because melody notes and drum noise are the main things that confuse chord detection on a full mix.

1. The notes playing in each beat are measured, after correcting for tracks that are slightly sharp or flat (common on old records). Part of each note's overtones is removed, so a C note doesn't look like it also contains an E and a B♭.
2. Each beat is compared against major, minor, 7th, maj7, m7, dim, sus2 and sus4 chords on all 12 roots, using the bass note as an extra clue.
3. The most likely sequence is chosen across the whole track. Changing chord on beat 1 is cheap, mid-bar is less likely, and beats 2 and 4 are rare. The bar line is worked out at the same time, so it can correct itself if the beat tracker slips.
4. The key is re-checked from the chords, which tells A minor and C major apart better than a plain note profile, and also covers dorian tracks (e.g. `Fm – B♭` is F minor). The key shown above the stems uses this result.

Treat the output as a strong first draft. Dense jazz voicings, heavy distortion and long passages with no chords are the hardest cases.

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

- **"Am I running a server?"** Yes, but only on your own computer. `run.sh` starts a small server that listens on `127.0.0.1` (localhost), so only your own machine can reach it. The extension sends it the video link, it does the download and stem splitting, and the results stay in `server/jobs`. Nothing is uploaded, and there's no account or remote service involved. Close the terminal (or press Ctrl+C) to stop it.
- **"server offline"**: start the server with `server/run.sh` and leave that terminal open.
- **Fetching from YouTube fails**: YouTube changes often, so update yt-dlp first:
  ```bash
  server/.venv/bin/pip install -U yt-dlp
  ```
  Also make sure Node.js is installed.
- **Age-restricted or members-only videos** can't be fetched. Use **Record a section** instead.
- **No sound while recording**: the extension routes the audio back to your speakers. If it stays silent, reload the YouTube tab and try again.

## Legal

This is a tool for personal sampling and practice. Downloading from YouTube with yt-dlp goes against YouTube's Terms of Service. Only sample material you have the rights to use, and clear samples before releasing anything. You are responsible for how you use it: the software is provided as is, without warranty (see [LICENSE](LICENSE)).

## Credits and licence

MIT licensed, see [LICENSE](LICENSE). Built on Demucs, yt-dlp, PyTorch, FastAPI, and the Unbounded and IBM Plex fonts; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
