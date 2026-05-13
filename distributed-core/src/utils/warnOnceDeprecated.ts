const warned = new Set<string>();

/**
 * Emit a deprecation warning for `symbol` exactly once per process lifetime.
 * Includes a stack trace so callers can locate the usage site.
 *
 * Usage: call at the top of any deprecated function/constructor:
 *   warnOnceDeprecated('MyOldClass', 'Use MyNewClass instead.');
 */
export function warnOnceDeprecated(symbol: string, hint?: string): void {
  if (warned.has(symbol)) return;
  warned.add(symbol);

  const suffix = hint ? ` ${hint}` : '';
  const err = new Error(`[distributed-core] DEPRECATED: ${symbol} is deprecated.${suffix}`);
  // Strip the warnOnceDeprecated frame itself so the trace starts at the caller.
  const lines = (err.stack ?? '').split('\n');
  const filtered = [lines[0], ...lines.slice(2)].join('\n');
  process.stderr.write(filtered + '\n');
}
