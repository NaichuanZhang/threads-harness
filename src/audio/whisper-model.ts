// Which whisper.cpp model transcribes voice messages.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA_DIR } from "../shared/paths.js";

export const ASR_DIR = join(DATA_DIR, "asr", "whisper.cpp");
const MODELS_DIR = join(ASR_DIR, "models");
/** Written by scripts/setup-whispercpp.sh: the model it was last asked for. */
const CHOSEN_FILE = join(DATA_DIR, "asr", "model");

const fileOf = (model: string) => join(MODELS_DIR, `ggml-${model}.bin`);
/** `base.en` for `…/ggml-base.en.bin`. */
export const modelName = (file: string): string => basename(file).replace(/^ggml-/, "").replace(/\.bin$/, "");
/** The `.en` models take everything for English. */
export const isEnglishOnly = (file: string): boolean => /\.en\b/.test(modelName(file));

function chosen(): string[] {
  try {
    return [readFileSync(CHOSEN_FILE, "utf8").trim()].filter((name) => /^[\w.-]+$/.test(name));
  } catch {
    return []; // installed by hand, or before the script wrote it down
  }
}

/** Not the small ones for whisper.cpp's own tests, and not the one that finds speech. */
function others(): string[] {
  if (!existsSync(MODELS_DIR)) return [];
  const found = readdirSync(MODELS_DIR).filter((file) => /^ggml-(?!silero|.*-encoder).+\.bin$/.test(file)).map(modelName);
  // One that knows more languages first.
  return found.sort((a, b) => Number(isEnglishOnly(a)) - Number(isEnglishOnly(b)) || a.localeCompare(b));
}

/** The one that was installed last, else whichever is there. Undefined: none is. */
export function installedModel(): string | undefined {
  return [...chosen(), "small", "base.en", ...others()].map(fileOf).find(existsSync);
}
