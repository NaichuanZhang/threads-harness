// The voice packages are optional: npm leaves @discordjs/voice out on Node 20. The build has to
// pass without them, or an update stops half way (deploy.sh).
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

it("compiles without the voice packages", () => {
  const { config } = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (names, from, redirected, settings) =>
    names.map(({ text }) =>
      /^(@discordjs\/voice|opusscript)$/.test(text)
        ? { resolvedModule: undefined }
        : ts.resolveModuleName(text, from, settings, host, undefined, redirected, ts.getImpliedNodeFormatForFile(from, undefined, host, settings)),
    );
  const file = path.join(ROOT, "src/voice/call.ts");
  const program = ts.createProgram([file], { ...options, noEmit: true }, host);
  const problems = ts.getPreEmitDiagnostics(program, program.getSourceFile(file));
  expect(problems.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n"))).toEqual([]);
}, 60_000);
