#!/usr/bin/env bash
#
# One-time setup for the local whisper.cpp transcription backend.
#
# Requires only: git, cmake, g++/make, ffmpeg, curl — no Python, no pip,
# no root.
#
# Usage:
#   npm run transcribe:setup [-- model]
#
# `model` defaults to the one that is installed, or else base.en, which takes
# everything for English. For other languages: small. Faster and less exact: tiny.en
# and base.en for English, tiny and base for other languages. The bot uses the model
# that was asked for last.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# What the bot will have: from here, or else from .env, read as the bot reads it.
setting() {
  if [ -n "${!1:-}" ]; then echo "${!1}"; return; fi
  [ -f .env ] || return 0
  node -p 'require("dotenv").parse(require("fs").readFileSync(".env"))[process.argv[1]] ?? ""' "$1"
}
DATA_DIR="$(setting DISCORDCLAW_DATA_DIR)"
DATA_DIR="${DATA_DIR:-data}"
OWN_MODEL="$(setting WHISPER_CPP_MODEL)"
OWN_BIN="$(setting WHISPER_CPP_BIN)"
mkdir -p "$DATA_DIR"
ASR_DIR="$(cd "$DATA_DIR" && pwd)/asr/whisper.cpp"
CHOSEN_FILE="$(dirname "$ASR_DIR")/model"
MODEL="${1:-$(cat "$CHOSEN_FILE" 2>/dev/null || true)}"
if [ -z "$MODEL" ] && [ -f "$ASR_DIR/models/ggml-small.bin" ]; then MODEL=small; fi
MODEL="${MODEL:-base.en}"

echo "==> whisper.cpp setup (model: $MODEL)"

missing=()
for tool in git cmake make c++ ffmpeg; do
  command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "ERROR: not found on PATH: ${missing[*]}" >&2
  if [ "$(uname)" = Darwin ]; then
    echo "Install them with: xcode-select --install; brew install cmake ffmpeg" >&2
  else
    echo "Install them, for example with: sudo apt install git cmake g++ make ffmpeg" >&2
  fi
  exit 1
fi

if [ ! -d "$ASR_DIR/.git" ]; then
  echo "==> Cloning whisper.cpp into $ASR_DIR"
  mkdir -p "$(dirname "$ASR_DIR")"
  git clone --depth 1 https://github.com/ggml-org/whisper.cpp.git "$ASR_DIR"
else
  echo "==> whisper.cpp already cloned, reusing $ASR_DIR"
fi

cd "$ASR_DIR"

echo "==> Configuring build"
cmake -B build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF

echo "==> Building (this takes a few minutes)"
cmake --build build -j"$(nproc 2>/dev/null || sysctl -n hw.ncpu)" --config Release

BIN="$ASR_DIR/build/bin/whisper-cli"
if [ ! -x "$BIN" ]; then
  echo "ERROR: build finished but $BIN is missing." >&2
  exit 1
fi

# What whisper.cpp's scripts download goes into a folder of its own until it has worked: they
# leave half a file when they are cut off, and the bot would take that for a model.
NEW_DIR="$(mktemp -d "$ASR_DIR/models/.new.XXXXXX")"
trap 'rm -rf "$NEW_DIR"' EXIT

MODEL_FILE="$ASR_DIR/models/ggml-${MODEL}.bin"
VAD_FILE="$ASR_DIR/models/ggml-silero-v6.2.0.bin"
SMOKE="$ASR_DIR/build/smoke.wav"
ffmpeg -y -loglevel error -i samples/jfk.wav -ar 16000 -ac 1 -c:a pcm_s16le "$SMOKE"
# works <model> [more flags]: does it transcribe the sample?
works() { local model="$1"; shift; "$BIN" -m "$model" -f "$SMOKE" -nt -np "$@"; }

if [ -f "$MODEL_FILE" ] && works "$MODEL_FILE" >/dev/null 2>&1; then
  echo "==> Model already present: $MODEL_FILE"
else
  echo "==> Downloading model $MODEL"
  ./models/download-ggml-model.sh "$MODEL" "$NEW_DIR"
  echo "==> Trying it"
  works "$NEW_DIR/ggml-${MODEL}.bin"
  mv -f "$NEW_DIR/ggml-${MODEL}.bin" "$MODEL_FILE"
fi

if [ -f "$VAD_FILE" ] && works "$MODEL_FILE" --vad -vm "$VAD_FILE" >/dev/null 2>&1; then
  echo "==> VAD model already present: $VAD_FILE"
else
  echo "==> Downloading Silero VAD model (used to skip silence / prevent repetition loops)"
  rm -f "$VAD_FILE"
  if ./models/download-vad-model.sh silero-v6.2.0 "$NEW_DIR" && works "$MODEL_FILE" --vad -vm "$NEW_DIR/ggml-silero-v6.2.0.bin" >/dev/null 2>&1; then
    mv -f "$NEW_DIR/ggml-silero-v6.2.0.bin" "$VAD_FILE"
  else
    echo "WARN: no VAD model, so transcription runs without. Run this again to try it once more."
  fi
fi
rm -f "$SMOKE"
echo "$MODEL" > "$CHOSEN_FILE"

echo
if [ -n "$OWN_MODEL$OWN_BIN" ]; then
  echo "==> Done. But WHISPER_CPP_MODEL or WHISPER_CPP_BIN is set, and the bot goes by that. Take it out of .env to use this one."
else
  echo "==> Done. The bot uses it from the next voice message on."
fi
echo "    bin:   $BIN"
echo "    model: $MODEL_FILE"
