import { TCPAdapter } from '../../../../src/transport/adapters/TCPAdapter';

/**
 * Bug 1 (v0.4.0, RFC §5/Appendix A):
 *
 * `TCPAdapter.start()` previously fired a `DeprecationWarning` unconditionally,
 * which surfaced on every `Cluster` facade boot through `Cluster.start()`'s
 * `await this._transport.start()` call. Spinning up an adapter must not emit
 * any process-level warnings.
 */
describe('TCPAdapter — no deprecation warning on start()', () => {
  let adapter: TCPAdapter;

  afterEach(async () => {
    if (adapter && adapter.getStats().isStarted) {
      await adapter.stop();
    }
  });

  it('does not emit a process warning when start() is called', async () => {
    const warnings: Array<{ name: string; message: string }> = [];
    const warningListener = (warning: Error) => {
      warnings.push({ name: warning.name, message: warning.message });
    };
    process.on('warning', warningListener);

    try {
      adapter = new TCPAdapter(
        { id: 'node-no-warn', address: '127.0.0.1', port: 0 },
        { port: 0, enableLogging: false, maxRetries: 1, baseRetryDelay: 50 }
      );
      await adapter.start();

      // Give the warning channel a tick to flush, just in case.
      await new Promise((resolve) => setImmediate(resolve));

      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', warningListener);
    }
  }, 10000);
});
