// The optional step of `npm run setup` for voice messages, which whisper.cpp transcribes
// on this machine. The work is done by scripts/setup-whispercpp.sh.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { TRANSCRIBE_SETUP, whyNotReady } from "../audio/whispercpp-transcribe.js";
import type { EnvFile } from "./files.js";
import type { Prompts } from "./prompts.js";

const ENGLISH = "en";
const ANY = "any";

/** What the step needs from the machine. Tests have their own. */
export interface Transcriber {
  isInstalled(): Promise<boolean>;
  /** Runs for minutes, and shows what it does. */
  install(model: string): boolean;
}

export function whisperCpp(root: string): Transcriber {
  return {
    isInstalled: async () => (await whyNotReady()) === undefined,
    install: (model) => {
      // While setup asks its questions, the terminal hands it every key. Then Ctrl+C could not stop the script.
      process.stdin.setRawMode?.(false);
      try {
        return spawnSync("bash", [join(root, "scripts", "setup-whispercpp.sh"), model], { stdio: "inherit" }).status === 0;
      } finally {
        process.stdin.setRawMode?.(true);
      }
    },
  };
}

/** Those that whisper.cpp knows (`g_lang` in its source). With any other it transcribes nothing at all. */
const LANGUAGES = new Set(
  ("en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br " +
    "eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue").split(" "),
);
/** The usual code, where whisper.cpp has another. */
const OTHER_CODES: Record<string, string> = { nb: "no", fil: "tl", jv: "jw", iw: "he" };

/** Codes such as `en` and `de` from what somebody typed. Undefined when it does not know one of them. */
export function readLanguages(typed: string): string[] | undefined {
  const codes = typed.toLowerCase().split(/[\s,]+/).filter(Boolean).map((code) => OTHER_CODES[code] ?? code);
  return codes.every((code) => LANGUAGES.has(code)) ? [...new Set(codes)] : undefined;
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
    prompts.say("That is not a list of language codes such as en,de,zh, or it has one that whisper.cpp does not know.");
  }
}

/** Nothing else depends on it, so a failure only says how to try again. */
export async function offerTranscription({ prompts, env }: { prompts: Prompts; env: EnvFile }, transcriber: Transcriber): Promise<void> {
  if (await transcriber.isInstalled()) {
    prompts.say(`Voice messages are set up. To change the model: ${TRANSCRIBE_SETUP} -- <model>`);
    return;
  }
  prompts.say("The bot can transcribe voice messages on this machine, with whisper.cpp. The setup takes a few minutes and about 1 GB.");
  if (!(await prompts.confirm("Set that up now?", false))) {
    prompts.say(`You can do it at any time: ${TRANSCRIBE_SETUP}`);
    return;
  }
  const { model, env: values } = planFor(await askLanguages(prompts));
  env.set(values);
  const command = `${TRANSCRIBE_SETUP} -- ${model}`;
  prompts.say(transcriber.install(model) ? "Voice messages are set up." : `That did not work. The rest of the setup does not need it. To try again: ${command}`);
}
