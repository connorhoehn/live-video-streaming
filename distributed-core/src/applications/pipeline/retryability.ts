// Retry-error classification shared by all pipeline executors.

export type RetryabilityClass = 'transient' | 'terminal' | 'unknown';

/**
 * Classifies an error as transient (safe to retry), terminal (permanent failure),
 * or unknown (caller decides via retryPolicy.retryUnknown).
 *
 * Transient patterns mirror the previous isTransientError regex so behavior
 * is preserved for existing execAction callers.
 */
export function classifyRetryability(err: Error): RetryabilityClass {
  const msg = err.message;
  if (/timeout/i.test(msg)) return 'transient';
  if (/network/i.test(msg)) return 'transient';
  if (/5\d{2}/.test(msg)) return 'transient';
  if (/rate.?limit/i.test(msg)) return 'transient';
  if (/unavailable/i.test(msg)) return 'transient';
  if (/connection/i.test(msg)) return 'transient';
  return 'unknown';
}
