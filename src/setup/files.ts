// ---------------------------------------------------------------------------
// The two files setup writes: `.env` and `data/config.json`. Starts from the
// existing file, or from its template on a first run.
// ---------------------------------------------------------------------------

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import { parseAppConfig } from "../shared/config.js";
import { isPlaceholder, setEnvValue, unsetEnvValue } from "./env-file.js";

/** In one step, so a crash or a full disk never leaves half a file. Follows a symlink. */
function replaceFile(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const target = existsSync(path) ? realpathSync(path) : path;
  const temporary = `${target}.setup-${process.pid}`;
  writeFileSync(temporary, text, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, target);
}

/** Reads the file for every answer: people edit it while setup waits for them. */
export function openEnvFile(path: string, template: string) {
  const read = () => readFileSync(existsSync(path) ? path : template, "utf8");
  return {
    /** Undefined when unset, empty or still the template's placeholder. */
    get(name: string): string | undefined {
      const value = parse(read())[name];
      return value && !isPlaceholder(value) ? value : undefined;
    },
    has: (name: string) => name in parse(read()),
    /** Undefined removes the setting. Lines whose value stays the same are not touched. */
    set(values: Record<string, string | undefined>): void {
      const text = read();
      const present = parse(text);
      const updated = Object.entries(values)
        .filter(([name, value]) => present[name] !== value)
        .reduce(
          (current, [name, value]) =>
            value === undefined ? unsetEnvValue(current, name) : setEnvValue(current, name, value),
          text,
        );
      if (updated !== text || !existsSync(path)) replaceFile(path, updated, 0o600);
    },
  };
}

export type EnvFile = ReturnType<typeof openEnvFile>;

type RawConfig = { discord?: { operatorUserId?: string } & Record<string, unknown> } & Record<string, unknown>;

function readConfig(path: string): RawConfig {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as RawConfig;
    parseAppConfig(raw);
    return raw;
  } catch (err) {
    const detail = err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot use ${path}, fix or remove it first: ${detail}`);
  }
}

/** Throws on an existing file the bot could not use either, rather than overwrite it. */
export function openConfigFile(path: string, template: string) {
  const exampleId = readConfig(template).discord?.operatorUserId;
  const read = () => readConfig(existsSync(path) ? path : template);
  read();
  return {
    operator(): string | undefined {
      const id = read().discord?.operatorUserId;
      return id && id !== exampleId ? id : undefined;
    },
    isExampleId: (id: string) => id === exampleId,
    setOperator(id: string): void {
      const config = read();
      if (config.discord?.operatorUserId === id && existsSync(path)) return;
      const updated = { ...config, discord: { ...config.discord, operatorUserId: id } };
      parseAppConfig(updated);
      replaceFile(path, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
    },
  };
}

export type ConfigFile = ReturnType<typeof openConfigFile>;
