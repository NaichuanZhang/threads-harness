// What Discord's refusals mean for the person who can do something about them.

/** Discord's codes for "Missing Access", "Missing Permissions" and "Cannot send voice messages in this channel". */
const NO_ACCESS = new Set<unknown>([50001, 50013, 50173]);

export const isMissingPermission = (err: unknown): boolean => NO_ACCESS.has((err as { code?: unknown } | null)?.code);

/** Runs `action`. Discord only says "Missing Permissions", so a refusal is thrown again with what it needs. */
export async function needing<T>(permission: string | readonly string[], action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (!isMissingPermission(err)) throw err;
    const names = [permission].flat().map((name) => `"${name}"`);
    throw new Error(
      `Discord refused this: the bot needs the ${names.join(", ")} permission here. Somebody who manages the server can give it to the bot's role.`,
      { cause: err },
    );
  }
}
