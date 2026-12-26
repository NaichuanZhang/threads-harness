// ---------------------------------------------------------------------------
// Keeping a Mac awake
//
// A Mac goes to sleep when nobody uses it, and a sleeping bot is offline.
// `caffeinate -s` blocks that, on AC power only, and with `-w` it ends when the
// daemon does, however the daemon ends. It cannot help a laptop that runs on
// battery or has its lid closed.
//
// ZERO imports from the main bot codebase (see daemon/index.ts).
// ---------------------------------------------------------------------------

import { spawn } from "node:child_process";

export interface KeepAwakeOptions {
  platform?: NodeJS.Platform;
  command?: string;
}

/** Best effort: the bot runs without it, so a failure is only logged. */
export function keepAwake(
  log: (msg: string) => void,
  { platform = process.platform, command = "caffeinate" }: KeepAwakeOptions = {},
): void {
  if (platform !== "darwin") return;
  const failed = (why: string) => log(`This Mac may go to sleep and take the bot offline: ${why}`);
  const child = spawn(command, ["-s", "-w", String(process.pid)], { stdio: "ignore" });
  child.on("error", (err) => failed(err.message));
  child.on("exit", (code) => {
    if (code) failed(`caffeinate exited with code ${code}`);
  });
  child.unref();
}
