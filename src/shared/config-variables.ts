// `${NAME}` in data/config.json: filled from the environment, so keys stay in `.env`.

export type ConfigEnv = Record<string, string | undefined>;

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The first variable a config entry refers to that is not set. */
export function missingVariable(value: unknown, env: ConfigEnv): string | undefined {
  return [...JSON.stringify(value).matchAll(VARIABLE)].find(([, name]) => !env[name])?.[1];
}

/** All of them, each once. */
export const variablesIn = (value: unknown): string[] => [...new Set([...JSON.stringify(value).matchAll(VARIABLE)].map(([, name]) => name!))];

/** Fill `${NAME}` in every string of a config entry. */
export function fillVariables<T>(value: T, env: ConfigEnv): T {
  return mapStrings(value, (text) => text.replace(VARIABLE, (_, name: string) => env[name] ?? ""));
}

/** A copy of plain data with every string in it changed. */
export function mapStrings<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)]),
    ) as T;
  }
  return value;
}
