// ---------------------------------------------------------------------------
// Shared restart trigger — avoids circular deps between commands.ts and index.ts
// ---------------------------------------------------------------------------

let _restartFn: (() => void) | null = null;
let _restarting = false;

export function setRestartHandler(fn: () => void): void {
  _restartFn = fn;
}

export function triggerRestart(): void {
  if (_restartFn) {
    _restarting = true;
    _restartFn();
  }
}

/**
 * The bot is ending, by /restart or a signal. It takes no more messages, and those it
 * has not answered are left for the next start (bot/recovery.ts).
 */
export function goingDown(): void {
  _restarting = true;
}

export function isRestarting(): boolean {
  return _restarting;
}
