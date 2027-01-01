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
# The bot reads DISCORDCLAW_DATA_DIR from .env, so look there too.
if [ -z "${DISCORDCLAW_DATA_DIR:-}" ] && [ -f .env ]; then
  DISCORDCLAW_DATA_DIR="$(sed -n 's/^DISCORDCLAW_DATA_DIR=//p' .env | tail -1)"
fi
DATA_DIR="${DISCORDCLAW_DATA_DIR:-data}"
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

MODEL_FILE="$ASR_DIR/models/ggml-${MODEL}.bin"
if [ ! -f "$MODEL_FILE" ]; then
  echo "==> Downloading model $MODEL"
  ./models/download-ggml-model.sh "$MODEL"
else
  echo "==> Model already present: $MODEL_FILE"
fi

VAD_FILE="$ASR_DIR/models/ggml-silero-v6.2.0.bin"
if [ ! -f "$VAD_FILE" ]; then
  echo "==> Downloading Silero VAD model (used to skip silence / prevent repetition loops)"
  ./models/download-vad-model.sh silero-v6.2.0 || echo "WARN: VAD model download failed; transcription will run without VAD."
else
  echo "==> VAD model already present: $VAD_FILE"
fi

echo "==> Smoke test"
ffmpeg -y -loglevel error -i samples/jfk.wav -ar 16000 -ac 1 -c:a pcm_s16le build/smoke.wav
"$BIN" -m "$MODEL_FILE" -f build/smoke.wav -nt -np
rm -f build/smoke.wav
echo "$MODEL" > "$CHOSEN_FILE"

echo
echo "==> Done. The bot uses it from the next voice message on."
echo "    bin:   $BIN"
echo "    model: $MODEL_FILE"
echo "    Override with WHISPER_CPP_BIN / WHISPER_CPP_MODEL if needed."
