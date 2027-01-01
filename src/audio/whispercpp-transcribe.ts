/**
 * Fully local/offline audio transcription via whisper.cpp.
 *
 * One self-contained native binary plus a GGML model file: no Python, no pip.
 *
 * Audio never leaves the machine.
 *
 * Setup (one-time, no root required): `npm run transcribe:setup`, which is
 * scripts/setup-whispercpp.sh.
 *
 * Overrides:
 *   WHISPER_CPP_BIN    — path to the whisper-cli binary
 *   WHISPER_CPP_MODEL  — path to the .bin GGML model (default: the one that
 *                         was installed last, see whisper-model.ts).
 *   WHISPER_CPP_LANG   — language code passed to whisper-cli's `-l` flag
 *                         (default: "auto" — detected per message).
 *                         Only meaningful with a multilingual model; the
 *                         `.en` models ignore it.
 *   WHISPER_CPP_THREADS — thread count (default: 4)
 *   WHISPER_CPP_PROMPT — initial prompt, e.g. to steer spelling or
 *                         punctuation (default: none).
 *   WHISPER_CPP_ALLOWED_LANGS — with lang=auto, a detected language outside
 *                         this list triggers one re-run forced to the first
 *                         entry (default: none, any language is accepted).
 *   WHISPER_CPP_VAD    — "0" disables Silero VAD segmentation (default: on
 *                         whenever the VAD model file exists).
 *   WHISPER_CPP_VAD_MODEL — path to the Silero GGML VAD model (default:
 *                         data/asr/whisper.cpp/models/ggml-silero-v6.2.0.bin).
 *
 * Anti-hallucination defaults: `-mc 0` (no previous-text context, so one bad
 * window cannot seed a repetition loop through the rest of the file), `-sns`
 * (suppress non-speech tokens), VAD segmentation capped at 28 s per segment
 * (silence never reaches the decoder), and `collapseRepeats()` as a last-line
 * guard that folds a sentence repeated 3+ times in a row into one.
 */

import { spawn } from "child_process";
import { writeFileSync, unlinkSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import {
  buildWhisperArgs,
  collapseRepeats,
  fallbackLanguage,
  parseAllowedLangs,
  parseDetectedLanguage,
} from "./whisper-args.js";
import { ASR_DIR, installedModel, isEnglishOnly, modelName } from "./whisper-model.js";

export { buildWhisperArgs, collapseRepeats };

const DEFAULT_BIN = join(ASR_DIR, "build", "bin", "whisper-cli");
/** Named when there is no model at all. */
const USUAL_MODEL = join(ASR_DIR, "models", "ggml-base.en.bin");
const DEFAULT_LANG = "auto";
const DEFAULT_VAD_MODEL = join(ASR_DIR, "models", "ggml-silero-v6.2.0.bin");

function vadModelPath(): string | null {
  if (process.env.WHISPER_CPP_VAD === "0") return null;
  const p = process.env.WHISPER_CPP_VAD_MODEL || DEFAULT_VAD_MODEL;
  return existsSync(p) ? p : null;
}

function binPath(): string {
  return process.env.WHISPER_CPP_BIN || DEFAULT_BIN;
}

function modelPath(): string {
  return process.env.WHISPER_CPP_MODEL || installedModel() || USUAL_MODEL;
}

function langCode(): string {
  return process.env.WHISPER_CPP_LANG || DEFAULT_LANG;
}

/** Optional initial prompt, e.g. to steer spelling or punctuation. */
function promptText(): string {
  return process.env.WHISPER_CPP_PROMPT ?? "";
}

function allowedLangs(): string[] {
  return parseAllowedLangs(process.env.WHISPER_CPP_ALLOWED_LANGS);
}

function threadCount(): string {
  const raw = parseInt(process.env.WHISPER_CPP_THREADS || "", 10);
  return String(Number.isFinite(raw) && raw > 0 ? raw : 4);
}

// ---------------------------------------------------------------------------
// Small process-spawning helper
// ---------------------------------------------------------------------------

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommand(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: String(err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => (stdout += d.toString()));
    proc.stderr?.on("data", (d) => (stderr += d.toString()));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        }, opts.timeoutMs)
      : null;

    proc.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    proc.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + `\n${String(err)}` });
    });
  });
}

/** Trim a command's stderr/stdout down to a short, log-friendly snippet. */
function shortDetail(res: CommandResult, maxLen = 300): string {
  const raw = (res.stderr || res.stdout || "").trim();
  if (!raw) return `exit code ${res.code}, no output captured`;
  const lastLine = raw.split("\n").filter(Boolean).pop() || raw;
  return lastLine.length > maxLen ? lastLine.slice(-maxLen) : lastLine;
}

// ---------------------------------------------------------------------------
// Readiness check (cached)
// ---------------------------------------------------------------------------

/** What is missing. `short` is for people in Discord, so it has no paths of this machine. */
export interface NotReady {
  short: string;
  reason: string;
  /** Nobody has set it up yet, rather than something being broken. */
  isOff?: boolean;
  /** What to do about it. */
  advice: string;
}

/** The command that sets it up, as people are told. */
export const TRANSCRIBE_SETUP = "npm run transcribe:setup";
const RUN_SETUP = `Run \`${TRANSCRIBE_SETUP}\` on the bot's machine`;

let isReady = false;
let checking: Promise<NotReady | undefined> | undefined;
let lastProblem: NotReady | undefined;
let lastSetup = "";

/** A file that .env names. The setup does not put it there. */
const namedIn = (name: string, file: string): NotReady =>
  ({ short: `the file that \`${name}\` names is missing`, reason: `${name} is ${file}, which does not exist.`, advice: "Correct that in `.env`, or take it out, and restart the bot" });

async function findProblem(): Promise<NotReady | undefined> {
  const bin = binPath();
  const model = modelPath();
  for (const name of ["WHISPER_CPP_BIN", "WHISPER_CPP_MODEL"]) {
    const file = process.env[name];
    if (file && !existsSync(file)) return namedIn(name, file);
  }
  if (!existsSync(bin)) {
    const isOff = !existsSync(model);
    return { short: isOff ? "they are not set up" : "the whisper.cpp program is missing", reason: `whisper.cpp binary missing at ${bin}. Run ${TRANSCRIBE_SETUP}, or set WHISPER_CPP_BIN.`, advice: RUN_SETUP, isOff };
  }
  if (!existsSync(model)) {
    return { short: "the model is missing", reason: `whisper.cpp model missing at ${model}. Run ${TRANSCRIBE_SETUP}, or set WHISPER_CPP_MODEL.`, advice: RUN_SETUP };
  }
  const ffmpeg = await runCommand("ffmpeg", ["-version"], { timeoutMs: 5_000 });
  if (ffmpeg.code !== 0) {
    return { short: "`ffmpeg` is missing", reason: `ffmpeg not found on PATH (${shortDetail(ffmpeg)}). Install it, e.g. 'apt-get install -y ffmpeg' or 'brew install ffmpeg'.`, advice: "Install it on the bot's machine" };
  }
  // A bad build, a missing shared library or another architecture.
  const help = await runCommand(bin, ["--help"], { timeoutMs: 10_000 });
  if (help.code !== 0) {
    return { short: "whisper.cpp does not start", reason: `whisper.cpp binary at ${bin} is present but failed to execute (${shortDetail(help)}). Try rebuilding it.`, advice: RUN_SETUP };
  }
  return undefined;
}

/**
 * Can this machine transcribe? Undefined when it can, which is remembered until it fails.
 * What is missing is looked for again each time, so that nobody has to restart the bot
 * after the setup.
 */
export async function whyNotReady(): Promise<NotReady | undefined> {
  if (isReady) return undefined;
  checking ??= findProblem().finally(() => (checking = undefined));
  lastProblem = await checking;
  if (!lastProblem && !isReady) {
    isReady = true;
    const setup = `bin=${binPath()} model=${modelPath()} lang=${langCode()} threads=${threadCount()} allowed=${allowedLangs().join(",") || "any"} prompt=${promptText() ? "on" : "off"} vad=${vadModelPath() ?? "off"}`;
    if (setup !== lastSetup) console.log(`[whispercpp] ready — ${setup}`);
    lastSetup = setup;
  }
  return lastProblem;
}

/** Whether voice messages are transcribed, and how, in a line for people. */
export async function describeTranscription(): Promise<string> {
  isReady = false; // it can have broken since
  const problem = await whyNotReady();
  if (problem) return `${problem.isOff ? "off" : `not working: ${problem.short}`}. ${problem.advice}`;
  const lang = langCode();
  const languages = isEnglishOnly(modelPath()) ? "English only" : lang !== DEFAULT_LANG ? lang : allowedLangs().join(", ") || "any language";
  return `on, model ${modelName(modelPath())}, ${languages}`;
}

/** Why the last voice message could not be transcribed, when that was not about the message. */
export const transcriptionProblem = (): NotReady | undefined => lastProblem;

// ---------------------------------------------------------------------------
// Download helper
// ---------------------------------------------------------------------------

async function downloadFile(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to download file: ${response.status} ${response.statusText}`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * whisper.cpp emits bracketed non-speech annotations like `[BLANK_AUDIO]`,
 * `[MUSIC]`, `(wind blowing)` for silence/noise. Strip those so a silent
 * clip yields an empty transcript rather than junk text.
 */
function cleanTranscript(raw: string): string {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:blank_audio|music|silence|inaudible)\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// whisper-cli core
// ---------------------------------------------------------------------------

/**
 * Run whisper-cli against an already-prepared 16kHz mono 16-bit PCM WAV file
 * and return the cleaned transcript (or null when nothing usable came out).
 *
 * Shared by both entry points: the URL path (which downloads + converts with
 * ffmpeg first) and the PCM path (which already has the right format).
 *
 * @param wavPath - path to a 16kHz mono PCM16 WAV file
 * @param label - human-readable description for the log lines
 */
async function runWhisperCli(
  wavPath: string,
  label: string,
): Promise<string | null> {
  console.log(`[whispercpp] Transcribing ${label} locally...`);
  const startedAt = Date.now();

  const run = async (lang: string) => {
    const res = await runCommand(
      binPath(),
      buildWhisperArgs({
        model: modelPath(),
        wavPath,
        lang,
        threads: threadCount(),
        vadModel: vadModelPath(),
        prompt: promptText(),
      }),
      { timeoutMs: 5 * 60 * 1000 },
    );
    if (res.code !== 0) {
      throw new Error(
        `whisper-cli failed (exit ${res.code}): ${shortDetail(res, 500)}`,
      );
    }
    return res;
  };

  const requested = langCode();
  let result = await run(requested);
  const detected = parseDetectedLanguage(result.stderr);
  const forced = fallbackLanguage(requested, detected, allowedLangs());
  if (forced) {
    console.log(
      `[whispercpp] detected '${detected}' is not in the allowed languages — re-running with -l ${forced}`,
    );
    result = await run(forced);
  }

  // Collapse on raw lines first (a loop is usually one segment per line,
  // often unpunctuated in Chinese), then again on the joined sentences.
  const text = collapseRepeats(cleanTranscript(collapseRepeats(result.stdout)));
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (!text) {
    console.log(
      `[whispercpp] Completed in ${elapsed}s but produced no speech text (silent or non-speech audio).`,
    );
    return null;
  }

  console.log(
    `[whispercpp] Transcribed in ${elapsed}s [${forced ? `${detected}→${forced}` : detected ?? requested}] (${text.length} chars): "${text.slice(0, 100)}${text.length > 100 ? "..." : ""}"`,
  );
  return text;
}

// ---------------------------------------------------------------------------
// Transcribe
// ---------------------------------------------------------------------------

/**
 * Download and transcribe an audio file fully locally via whisper.cpp.
 * Returns the transcribed text, or null if the backend is unavailable or
 * transcription produced nothing usable.
 *
 * @param url - URL of the audio file (e.g. Discord attachment URL)
 * @param filename - Original filename (used to determine format)
 */
export async function transcribeAudioWhisperCpp(
  url: string,
  filename?: string,
): Promise<string | null> {
  if (await whyNotReady()) return null;

  const audioBuffer = await downloadFile(url);
  const ext = filename?.split(".").pop() || "ogg";
  const rawPath = join(
    tmpdir(),
    `discordclaw-voice-${randomBytes(8).toString("hex")}.${ext}`,
  );
  const wavPath = `${rawPath}.16k.wav`;

  try {
    writeFileSync(rawPath, audioBuffer);

    // whisper.cpp requires 16kHz mono 16-bit PCM WAV input.
    const convert = await runCommand(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        rawPath,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        wavPath,
      ],
      { timeoutMs: 60_000 },
    );

    if (convert.code !== 0) {
      throw new Error(
        `ffmpeg conversion failed (exit ${convert.code}): ${shortDetail(convert, 500)}`,
      );
    }

    return await runWhisperCli(
      wavPath,
      `${filename || "voice message"} (${audioBuffer.length} bytes)`,
    );
  } catch (err) {
    // The message may be at fault, or what it takes is gone: then the next one is told.
    isReady = false;
    await whyNotReady();
    throw err;
  } finally {
    for (const p of [rawPath, wavPath]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}
