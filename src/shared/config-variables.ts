// `${NAME}` in data/config.json: filled from the environment, so keys stay in `.env`.

export type ConfigEnv = Record<string, string | undefined>;

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The first variable a config entry refers to that is not set. */
export function missingVariable(value: unknown, env: ConfigEnv): string | undefined {
  return [...JSON.stringify(value).matchAll(VARIABLE)].find(([, name]) => !env[name])?.[1];
}

/** Fill `${NAME}` in every string of a config entry. */
export function fillVariables<T>(value: T, env: ConfigEnv): T {
  if (typeof value === "string") {
    return value.replace(VARIABLE, (_, name: string) => env[name] ?? "") as T;
  }
  if (Array.isArray(value)) return value.map((item) => fillVariables(item, env)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillVariables(item, env)]),
    ) as T;
  }
  return value;
}
