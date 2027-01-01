// Voice messages: what is set up, what people are told about it, and the setup step.
// whisper-cli, ffmpeg and the downloads are small stand-ins.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openEnvFile } from "../../src/setup/files.js";
import type { Prompts } from "../../src/setup/prompts.js";
import { offerTranscription, planFor, readLanguages } from "../../src/setup/transcription.js";

const dir = mkdtempSync(join(tmpdir(), "harness-transcription-"));
vi.stubEnv("DISCORDCLAW_DATA_DIR", dir);
const asr = join(dir, "asr");
const bin = join(dir, "bin");
const path = process.env.PATH;

const program = (file: string, text = "exit 0") => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${text}\n`);
  chmodSync(file, 0o755);
};
const model = (name: string) => {
  mkdirSync(join(asr, "whisper.cpp", "models"), { recursive: true });
  writeFileSync(join(asr, "whisper.cpp", "models", `ggml-${name}.bin`), "");
};
const whisper = () => program(join(asr, "whisper.cpp", "build", "bin", "whisper-cli"));

/** As after a start of the bot: what works is remembered. */
async function bot() {
  vi.resetModules();
  return { ...(await import("../../src/audio/whispercpp-transcribe.js")), ...(await import("../../src/audio/whisper-model.js")) };
}

beforeEach(() => {
  rmSync(asr, { recursive: true, force: true });
  program(join(bin, "ffmpeg"));
  vi.stubEnv("PATH", `${bin}${delimiter}${path}`);
  for (const name of ["BIN", "MODEL", "LANG", "ALLOWED_LANGS"]) vi.stubEnv(`WHISPER_CPP_${name}`, "");
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the model", () => {
  const used = async () => {
    const { installedModel, modelName } = await bot();
    const file = installedModel();
    return file && modelName(file);
  };

  it("is whichever is there, one for all languages first", async () => {
    expect(await used()).toBeUndefined();
    for (const name of ["silero-v6.2.0", "tiny.en"]) model(name);
    expect(await used()).toBe("tiny.en");
    model("base");
    expect(await used()).toBe("base");
    model("base.en"); // as before there was a choice
    expect(await used()).toBe("base.en");
    model("small");
    expect(await used()).toBe("small");
  });

  it("is the one that was asked for last, while it is there", async () => {
    for (const name of ["small", "base"]) model(name);
    writeFileSync(join(asr, "model"), "base\n");
    expect(await used()).toBe("base");
    writeFileSync(join(asr, "model"), "medium\n");
    expect(await used()).toBe("small");
    writeFileSync(join(asr, "model"), "../../elsewhere\n");
    expect(await used()).toBe("small");
  });
});

describe("what people are told", () => {
  const said = async () => (await bot()).describeTranscription();

  it("is that it is off, and how to change that", async () => {
    expect(await said()).toBe("off. Run `npm run transcribe:setup` on the bot's machine");
  });

  it("is what is missing, without a path of this machine", async () => {
    model("small");
    expect(await said()).toContain("not working: the whisper.cpp program is missing.");
    whisper();
    rmSync(join(asr, "whisper.cpp", "models"), { recursive: true });
    expect(await said()).toContain("not working: the model is missing.");
    model("small");
    program(join(bin, "ffmpeg"), "exit 1");
    const text = await said();
    expect(text).toContain("not working: `ffmpeg` is missing.");
    expect(text).not.toContain(dir);
  });

  it("is the model and the languages", async () => {
    whisper();
    model("base.en");
    expect(await said()).toBe("on, model base.en, English only");
    model("small");
    expect(await said()).toBe("on, model small, any language");
    vi.stubEnv("WHISPER_CPP_ALLOWED_LANGS", "en,zh");
    expect(await said()).toBe("on, model small, en, zh");
    vi.stubEnv("WHISPER_CPP_LANG", "de");
    expect(await said()).toBe("on, model small, de");
  });

  it("is which file of .env is not there, as the setup cannot help with that", async () => {
    vi.stubEnv("WHISPER_CPP_MODEL", join(dir, "gone.bin"));
    expect(await said()).toBe("not working: the file that `WHISPER_CPP_MODEL` names is missing. Correct that in `.env`, or take it out, and restart the bot");
  });

  it("is what broke since it worked", async () => {
    whisper();
    model("small");
    const { describeTranscription, transcribeAudioWhisperCpp, transcriptionProblem } = await bot();
    expect(await describeTranscription()).toContain("on,");
    vi.stubGlobal("fetch", async () => new Response("sound"));
    rmSync(join(bin, "ffmpeg"));
    vi.stubEnv("PATH", bin);
    await expect(transcribeAudioWhisperCpp("http://127.0.0.1/a.ogg", "a.ogg")).rejects.toThrow("ffmpeg");
    vi.unstubAllGlobals();
    expect(transcriptionProblem()).toMatchObject({ short: "`ffmpeg` is missing" });
    expect(await describeTranscription()).toContain("not working: `ffmpeg` is missing. Install it");
  });

  it("is right again after the setup, without a restart", async () => {
    const { describeTranscription, whyNotReady } = await bot();
    expect(await describeTranscription()).toContain("off.");
    expect(await whyNotReady()).toMatchObject({ isOff: true });
    whisper();
    model("small");
    expect(await whyNotReady()).toBeUndefined();
  });
});

describe("the setup step", () => {
  const env = () => openEnvFile(join(dir, ".env"), join(dir, ".env"));
  /** Answers in order; gives back what was said and which model was installed. */
  async function step(answers: (string | boolean)[], { isInstalled = false, works = true } = {}) {
    const said: string[] = [];
    const installed: string[] = [];
    const next = async (question: string) => {
      said.push(question);
      if (answers.length === 0) throw new Error(`Unexpected question: ${question}`);
      return answers.shift();
    };
    const prompts = { say: (text) => void said.push(text), ask: next, confirm: next, secret: next } as Prompts;
    await offerTranscription({ prompts, env: env() }, { isInstalled: async () => isInstalled, install: (name) => (installed.push(name), works) });
    expect(answers).toEqual([]);
    return { said: said.join("\n"), installed };
  }
  beforeEach(() => writeFileSync(join(dir, ".env"), "WHISPER_CPP_LANG=fr\n"));

  it("installs nothing unless somebody says yes", async () => {
    expect(await step([false])).toMatchObject({ installed: [], said: expect.stringContaining("npm run transcribe:setup") });
    expect((await step([], { isInstalled: true })).said).toContain("are set up");
  });

  it("takes the model and the settings from the languages", async () => {
    expect((await step([true, ""])).installed).toEqual(["base.en"]);
    expect(env().get("WHISPER_CPP_LANG")).toBeUndefined();
    expect((await step([true, "klingon", "de"])).installed).toEqual(["small"]);
    expect(env().get("WHISPER_CPP_LANG")).toBe("de");
    expect((await step([true, "EN, zh"])).installed).toEqual(["small"]);
    expect([env().get("WHISPER_CPP_LANG"), env().get("WHISPER_CPP_ALLOWED_LANGS")]).toEqual([undefined, "en,zh"]);
    expect((await step([true, "any"])).installed).toEqual(["small"]);
    expect(env().get("WHISPER_CPP_ALLOWED_LANGS")).toBeUndefined();
  });

  it("goes on when it fails, and says how to try again", async () => {
    expect((await step([true, "de"], { works: false })).said).toContain("npm run transcribe:setup -- small");
  });

  it("knows a language from a typo", () => {
    expect(readLanguages("en,de  zh,en")).toEqual(["en", "de", "zh"]);
    expect(readLanguages("nb,fil")).toEqual(["no", "tl"]); // as whisper.cpp calls them
    for (const typo of ["xq", "ga", "english", "e", "en;de"]) expect(readLanguages(typo), typo).toBeUndefined();
    expect(planFor(["en", "de"])).toMatchObject({ model: "small" });
  });
});

describe("the script", () => {
  const root = join(import.meta.dirname, "../..");
  const data = join(dir, "with a space");
  const inAsr = (file: string) => join(data, "asr", file);
  const models = (file = "") => inAsr(join("whisper.cpp", "models", file));

  /** whisper.cpp with downloads that end as told. Its program takes only whole files. */
  function offline(download: "works" | "breaks", vad: "works" | "breaks" = "works") {
    const get = (name: string, how: string) =>
      program(models(name), how === "works" ? 'echo whole > "$2/ggml-$1.bin"' : 'echo half > "$2/ggml-$1.bin"; exit 1');
    get("download-ggml-model.sh", download);
    get("download-vad-model.sh", vad);
    mkdirSync(inAsr("whisper.cpp/.git"), { recursive: true });
    mkdirSync(inAsr("whisper.cpp/samples"), { recursive: true });
    program(inAsr("whisper.cpp/build/bin/whisper-cli"), 'for file in "$@"; do case "$file" in *.bin) grep -q whole "$file" || exit 3;; esac; done; echo text');
    for (const tool of ["git", "cmake", "make", "c++"]) program(join(bin, tool));
  }
  const run = (model?: string, env: Record<string, string> = {}) => {
    const { DISCORDCLAW_DATA_DIR: _own, ...rest } = process.env;
    const { status, stdout, stderr } = spawnSync("bash", [join(root, "scripts", "setup-whispercpp.sh"), ...(model ? [model] : [])], {
      env: { ...rest, DISCORDCLAW_DATA_DIR: data, ...env }, encoding: "utf8",
    });
    return { status, text: stdout + stderr };
  };
  const files = () => readdirSync(models()).filter((file) => file.endsWith(".bin") || file.startsWith(".new")).sort();
  beforeEach(() => rmSync(data, { recursive: true, force: true }));

  it("leaves nothing of a download that was cut off, so the next try works", () => {
    offline("breaks");
    expect(run("small").status).not.toBe(0);
    expect(files()).toEqual([]);
    expect(existsSync(inAsr("model"))).toBe(false);
    offline("works");
    expect(run("small").text).toContain("The bot uses it from the next voice message on");
    expect(files()).toEqual(["ggml-silero-v6.2.0.bin", "ggml-small.bin"]);
    expect(readFileSync(inAsr("model"), "utf8")).toBe("small\n");
    // Without a name it is the same one again.
    expect(run().text).toContain("model: small");
  });

  it("does without the model that finds speech, rather than with half of it", () => {
    offline("works", "breaks");
    const { status, text } = run("base");
    expect(status).toBe(0);
    expect(text).toContain("WARN: no VAD model");
    expect(files()).toEqual(["ggml-base.bin"]);
  });

  it("repairs half a file from before", () => {
    offline("works");
    for (const file of ["ggml-small.bin", "ggml-silero-v6.2.0.bin"]) writeFileSync(models(file), "half");
    expect(run("small").status).toBe(0);
    for (const file of ["ggml-small.bin", "ggml-silero-v6.2.0.bin"]) expect(readFileSync(models(file), "utf8"), file).toBe("whole\n");
  });

  it("says when a setting wins over it", () => {
    offline("works");
    expect(run("small", { WHISPER_CPP_MODEL: "/opt/other.bin" }).text).toContain("the bot goes by that");
  });

  it("names all that is missing at once", () => {
    offline("works");
    for (const tool of ["cmake", "c++", "ffmpeg"]) rmSync(join(bin, tool), { force: true });
    const { status, text } = run("small", { PATH: [bin, "/usr/bin", "/bin"].filter((one) => one === bin || !existsSync(join(one, "cmake"))).join(delimiter) });
    expect(status).toBe(1);
    expect(text).toMatch(/not found on PATH: .*cmake/);
  });

  it("is what both commands run", () => {
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["transcribe:setup"]).toBe("bash scripts/setup-whispercpp.sh");
  });
});
