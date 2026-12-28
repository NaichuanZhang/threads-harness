// ---------------------------------------------------------------------------
// Small display formatters
//
// A finished turn posts a `-# 📊` usage footer. Keeping the number formatting
// out of the session code means the same shapes are reused wherever else a
// count or a duration is rendered.
// ---------------------------------------------------------------------------

/** Format token count: 1234 → "1.2k", 123456 → "123.5k" */
export function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** A round number of tokens: 98304 → "98k", 1000000 → "1M". */
export function fmtSize(n: number): string {
  if (n < 1000) return String(n);
  return n >= 950_000 ? `${Number((n / 1_000_000).toFixed(1))}M` : `${Math.round(n / 1000)}k`;
}

/** Format duration in seconds: 45200 → "45.2s", 125000 → "2m 5s" */
export function fmtDuration(ms: number): string {
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remainSecs = Math.round(secs % 60);
  return `${mins}m ${remainSecs}s`;
}
