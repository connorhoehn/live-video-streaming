import { CoreError } from '../../../src/common/errors';
import { ForwardingTimeoutError } from '../../../src/routing/HttpForwardingTransport';
import { ForwardingTimeoutError as PackageForwardingTimeoutError } from '../../../src';

describe('ForwardingTimeoutError (H6)', () => {
  test('ForwardingTimeoutError instances are instanceof CoreError', () => {
    const err = new ForwardingTimeoutError(123);
    expect(err).toBeInstanceOf(ForwardingTimeoutError);
    expect(err).toBeInstanceOf(CoreError);
    expect(err).toBeInstanceOf(Error);
  });

  test('carries stable code and ms field', () => {
    const err = new ForwardingTimeoutError(250);
    expect(err.code).toBe('forwarding-timeout');
    expect(err.ms).toBe(250);
    expect(err.message).toContain('250ms');
    expect(err.name).toBe('ForwardingTimeoutError');
  });

  test('package-root re-export resolves to the same class as the subpath import', () => {
    // `import { ForwardingTimeoutError } from 'distributed-core'` and
    // `import { ForwardingTimeoutError } from 'distributed-core/routing'` must
    // resolve to the same class so `instanceof` checks compose across import
    // styles. The legacy `TimeoutError` alias was removed in v0.4.0.
    expect(PackageForwardingTimeoutError).toBe(ForwardingTimeoutError);
  });
});
