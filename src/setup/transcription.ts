// The optional step of `npm run setup` for voice messages, which whisper.cpp transcribes
// on this machine. The work is done by scripts/setup-whispercpp.sh.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { installedModel } from "../audio/whisper-model.js";
import type { EnvFile } from "./files.js";
import type { Prompts } from "./prompts.js";

const SCRIPT = "npm run transcribe:setup";
const ENGLISH = "en";
const ANY = "any";

/** What the step needs from the machine. Tests have their own. */
export interface Transcriber {
  isInstalled(): boolean;
  /** Runs for minutes, and shows what it does. */
  install(model: string): boolean;
}

export function whisperCpp(root: string): Transcriber {
  return {
    isInstalled: () => installedModel() !== undefined,
    install: (model) => spawnSync("bash", [join(root, "scripts", "setup-whispercpp.sh"), model], { stdio: "inherit" }).status === 0,
  };
}

/** Codes such as `en` and `de` from what somebody typed. Undefined when one of them is no language. */
export function readLanguages(typed: string): string[] | undefined {
  const codes = typed.toLowerCase().split(/[\s,]+/).filter(Boolean);
  const names = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
  const isLanguage = (code: string) => /^[a-z]{2,3}$/.test(code) && names.of(code) !== undefined;
  return codes.every(isLanguage) ? [...new Set(codes)] : undefined;
}

/** The model that knows them, and what .env has to say about them. */
export function planFor(languages: readonly string[] | typeof ANY): { model: string; env: Record<string, string | undefined> } {
  const none = { WHISPER_CPP_LANG: undefined, WHISPER_CPP_ALLOWED_LANGS: undefined };
  if (languages === ANY) return { model: "small", env: none };
  const [only, ...more] = languages;
  if (more.length > 0) return { model: "small", env: { ...none, WHISPER_CPP_ALLOWED_LANGS: languages.join(",") } };
  return only === ENGLISH ? { model: "base.en", env: none } : { model: "small", env: { ...none, WHISPER_CPP_LANG: only } };
}

async function askLanguages(prompts: Prompts): Promise<readonly string[] | typeof ANY> {
  for (;;) {
    const typed = await prompts.ask(`Which languages do people speak? Codes such as ${ENGLISH}, or en,de. Enter for English, or type ${ANY}:`);
    if (typed === "") return [ENGLISH];
    if (typed.toLowerCase() === ANY) return ANY;
    const languages = readLanguages(typed);
    if (languages?.length) return languages;
    prompts.say("That is not a list of language codes such as en,de,zh.");
  }
}

/** Nothing else depends on it, so a failure only says how to try again. */
export async function offerTranscription({ prompts, env }: { prompts: Prompts; env: EnvFile }, transcriber: Transcriber): Promise<void> {
  if (transcriber.isInstalled()) {
    prompts.say(`Voice messages are set up. To change the model: ${SCRIPT} -- <model>`);
    return;
  }
  prompts.say("The bot can transcribe voice messages on this machine, with whisper.cpp. The setup takes a few minutes and about 1 GB.");
  if (!(await prompts.confirm("Set that up now?", false))) {
    prompts.say(`You can do it at any time: ${SCRIPT}`);
    return;
  }
  const { model, env: values } = planFor(await askLanguages(prompts));
  env.set(values);
  const command = `${SCRIPT} -- ${model}`;
  prompts.say(transcriber.install(model) ? "Voice messages are set up." : `That did not work. The rest of the setup does not need it. To try again: ${command}`);
}
