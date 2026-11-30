#!/usr/bin/env bash
# Creates a virtualenv and installs the separation server's dependencies.
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"

if ! command -v "$PY" >/dev/null 2>&1; then
  echo "Python 3.10+ is required (couldn't find '$PY'). Install it from https://www.python.org or with Homebrew: brew install python" >&2
  exit 1
fi
if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'; then
  echo "Python 3.10+ is required, found $("$PY" --version 2>&1). Set PYTHON=/path/to/python3.x to pick another." >&2
  exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ffmpeg is required for fetching audio from YouTube." >&2
  echo "  macOS:   brew install ffmpeg" >&2
  echo "  Ubuntu:  sudo apt install ffmpeg" >&2
  echo "  Windows: winget install ffmpeg" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 && ! command -v deno >/dev/null 2>&1; then
  echo "Note: installing Node.js (or Deno) is recommended – yt-dlp uses it to read YouTube's player." >&2
fi

echo "Using $("$PY" --version)"
"$PY" -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt
echo
echo "Done. Start the server with:  ./run.sh"
