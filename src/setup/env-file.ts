// ---------------------------------------------------------------------------
// Editing `.env` in place: change one value, keep every other line as it is.
// Pure, text in and text out.
// ---------------------------------------------------------------------------

/** The template's stand-ins, such as `your_discord_bot_token_here`. */
export function isPlaceholder(value: string): boolean {
  return /^your_\w+_here$/.test(value);
}

/**
 * Three programs read this file: dotenv, bash (`start.sh` sources it) and
 * systemd. They disagree about quotes, `#`, `$` and spaces, so a value may only
 * hold characters that mean the same to all of them.
 */
export function isSafeEnvValue(value: string): boolean {
  return /^[\w.\-:/@%+=,]+$/.test(value);
}

const activeLine = (name: string) => new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, "gm");
const commentedLine = (name: string) => new RegExp(`^#[ \\t]*${name}[ \\t]*=.*$`, "m");

/** Set a value: on its own line if there is one, else on its commented-out line, else at the end. */
export function setEnvValue(text: string, name: string, value: string): string {
  if (!isSafeEnvValue(value)) throw new Error(`${name} has a character that .env cannot hold`);
  const line = `${name}=${value}`;
  if (activeLine(name).test(text)) return text.replace(activeLine(name), line);
  if (commentedLine(name).test(text)) return text.replace(commentedLine(name), line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

/** Comment a setting out, without its old value: it may be a secret. */
export function unsetEnvValue(text: string, name: string): string {
  return text.replace(activeLine(name), `# ${name}=`);
}
