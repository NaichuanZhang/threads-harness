// What Discord's refusals mean for the person who can do something about them.

/** Discord's codes for "Missing Access" and "Missing Permissions". */
const NO_ACCESS = new Set<unknown>([50001, 50013]);

export const isMissingPermission = (err: unknown): boolean => NO_ACCESS.has((err as { code?: unknown } | null)?.code);

/** Runs `action`. Discord only says "Missing Permissions", so a refusal is thrown again with the one it needs. */
export async function needing<T>(permission: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (!isMissingPermission(err)) throw err;
    throw new Error(
      `Discord refused this: the bot needs the "${permission}" permission here. Somebody who manages the server can give it to the bot's role.`,
      { cause: err },
    );
  }
}
