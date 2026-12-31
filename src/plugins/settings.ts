// The values an operator gives a plugin, and which of them count.

import type { Plugin, Setting } from "./manifest.js";
import type { Value } from "./store.js";

type Given = Record<string, Value>;
type Keys = Record<string, string>;

/** What somebody typed, as the setting wants it. Throws with a reason for people. */
export function valueFrom({ type, title, options }: Setting, text: string): Value {
  if (options && !options.includes(text)) throw new Error(`${title} has to be one of ${options.join(", ")}`);
  if (type === "string") return text;
  if (type === "boolean") {
    if (["yes", "true"].includes(text)) return true;
    if (["no", "false"].includes(text)) return false;
    throw new Error(`${title} has to be yes or no`);
  }
  const number = Number(text);
  if (text.trim() === "" || !Number.isFinite(number)) throw new Error(`${title} has to be a number`);
  return number;
}

/** A new version of the plugin can want something else than what was saved. */
const fits = ({ type, options }: Setting, value: Value): boolean => typeof value === type && value !== "" && (!options || options.includes(String(value)));

/** The value that counts: what was given, or else the default. */
export function valueOf(name: string, setting: Setting, given: Given, keys: Keys): Value | undefined {
  const all = setting.sensitive ? keys : given;
  const value = Object.hasOwn(all, name) ? all[name] : undefined;
  return value !== undefined && fits(setting, value) ? value : setting.default;
}

/** Whether what was saved is what counts. */
export const isGiven = (name: string, setting: Setting, given: Given, keys: Keys): boolean => {
  const value = valueOf(name, setting, given, keys);
  return value !== undefined && value === (setting.sensitive ? keys : given)[name];
};

/** The titles of those that are required and have none. */
export const missingSettings = ({ settings }: Pick<Plugin, "settings">, given: Given, keys: Keys): string[] =>
  Object.entries(settings).filter(([name, setting]) => setting.required && valueOf(name, setting, given, keys) === undefined).map(([, { title }]) => title);
