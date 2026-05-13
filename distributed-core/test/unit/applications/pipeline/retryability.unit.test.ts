/**
 * Unit tests for `classifyRetryability`.
 *
 * Covers:
 *   - 'transient' for each recognized error pattern (timeout, network, 5xx,
 *     rate-limit, unavailable, connection)
 *   - case-insensitivity for text patterns
 *   - 5xx numeric pattern (500, 502, 503, 599)
 *   - 'unknown' for errors that match no pattern
 *   - return type is always one of the three RetryabilityClass values
 */

import { classifyRetryability } from '../../../../src/applications/pipeline/retryability';

function err(msg: string): Error {
  return new Error(msg);
}

describe('classifyRetryability', () => {
  // ─── transient patterns ───────────────────────────────────────────────────

  describe('transient', () => {
    it.each([
      ['timeout', 'Request timeout after 30s'],
      ['TIMEOUT', 'TIMEOUT: upstream did not respond'],
      ['network', 'Network error on connect'],
      ['NETWORK', 'NETWORK unreachable'],
      ['500', 'HTTP 500 Internal Server Error'],
      ['502', 'Bad gateway 502'],
      ['503', 'Service unavailable: 503'],
      ['599', 'Proxy error 599'],
      ['rate limit', 'Hit rate limit on API'],
      ['rate-limit', 'rate-limit exceeded'],
      ['RATE LIMIT', 'RATE LIMIT: too many requests'],
      ['unavailable', 'Service is temporarily unavailable'],
      ['UNAVAILABLE', 'UNAVAILABLE right now'],
      ['connection', 'connection refused'],
      ['Connection', 'Connection reset by peer'],
    ])('classifies "%s" as transient', (_label, msg) => {
      expect(classifyRetryability(err(msg))).toBe('transient');
    });
  });

  // ─── unknown fallback ─────────────────────────────────────────────────────

  describe('unknown', () => {
    it.each([
      ['ValidationError: field missing'],
      ['Not found: resource does not exist'],
      ['Permission denied'],
      ['Invalid argument'],
      ['Assertion failed'],
      [''],
    ])('classifies "%s" as unknown', (msg) => {
      expect(classifyRetryability(err(msg))).toBe('unknown');
    });
  });

  // ─── return type safety ───────────────────────────────────────────────────

  it('always returns a valid RetryabilityClass', () => {
    const valid = new Set(['transient', 'terminal', 'unknown']);
    for (const msg of ['timeout', 'boom', 'network error', '404 not found']) {
      expect(valid.has(classifyRetryability(err(msg)))).toBe(true);
    }
  });

  // ─── 5xx numeric range ────────────────────────────────────────────────────

  it('classifies 4xx codes as unknown (only 5xx is transient)', () => {
    expect(classifyRetryability(err('HTTP 404 Not Found'))).toBe('unknown');
    expect(classifyRetryability(err('HTTP 400 Bad Request'))).toBe('unknown');
  });
});
