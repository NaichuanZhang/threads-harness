// An audio file as a Discord voice message: Ogg with Opus, its length, and the wave people see.

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Rate at which the wave is measured. Its shape needs no more. */
const WAVE_RATE = 8000;
const WAVE_POINTS = 256;
const POINTS_PER_SECOND = 10;
const MAX_MINUTES = 30;
const FFMPEG_TIMEOUT_MS = 60_000;

export interface VoiceMessage {
  file: string;
  seconds: number;
  /** One byte for each point of the wave, in base64. */
  waveform: string;
  cleanUp: () => Promise<void>;
}

export async function makeVoiceMessage(source: string): Promise<VoiceMessage> {
  const samples = await readSamples(source);
  const seconds = samples.length / WAVE_RATE;
  if (seconds === 0) throw new Error("There is no sound in this file");
  if (seconds > MAX_MINUTES * 60) throw new Error(`Too long for a voice message (${MAX_MINUTES} minutes at most)`);

  const folder = await mkdtemp(path.join(tmpdir(), "voice-"));
  const cleanUp = () => rm(folder, { recursive: true, force: true });
  const file = path.join(folder, "voice-message.ogg");
  try {
    await ffmpeg(["-i", `file:${source}`, "-vn", "-map_metadata", "-1", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "48k", file]);
  } catch (err) {
    await cleanUp();
    throw err;
  }
  return { file, seconds, waveform: waveform(samples), cleanUp };
}

/** The loudest moment of each stretch, so that short sounds show. */
export function waveform(samples: Int16Array): string {
  const points = Math.max(1, Math.min(WAVE_POINTS, Math.ceil((samples.length / WAVE_RATE) * POINTS_PER_SECOND)));
  const peaks = Array.from({ length: points }, (_, i) =>
    samples
      .subarray(Math.floor((i * samples.length) / points), Math.floor(((i + 1) * samples.length) / points))
      .reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0),
  );
  const loudest = Math.max(1, ...peaks);
  return Buffer.from(peaks.map((peak) => Math.round((peak / loudest) * 255))).toString("base64");
}

async function readSamples(source: string): Promise<Int16Array> {
  // A little more than is allowed, so that one that is too long can be told.
  const { stdout } = await ffmpeg(["-i", `file:${source}`, "-vn", "-t", String(MAX_MINUTES * 60 + 1), "-ac", "1", "-ar", String(WAVE_RATE), "-f", "s16le", "-"]);
  return new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength - (stdout.byteLength % 2)));
}

async function ffmpeg(args: string[]): Promise<{ stdout: Buffer }> {
  try {
    return await run("ffmpeg", ["-v", "error", "-nostdin", ...args], {
      encoding: "buffer",
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: (MAX_MINUTES * 60 + 2) * WAVE_RATE * 2,
    });
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: Buffer };
    if (code === "ENOENT") throw new Error("Voice messages need ffmpeg, which is not installed on the bot's machine");
    const reason = stderr?.toString().trim().split("\n").at(-1);
    throw new Error(`ffmpeg could not read this file${reason ? `: ${path.basename(reason)}` : ""}`, { cause: err });
  }
}
