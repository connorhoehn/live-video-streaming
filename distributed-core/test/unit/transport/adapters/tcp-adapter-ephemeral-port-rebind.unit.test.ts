import { TCPAdapter } from '../../../../src/transport/adapters/TCPAdapter';

/**
 * Bug 3 (v0.4.0, RFC §5/Appendix A):
 *
 * When a TCPAdapter listens on the ephemeral port `0`, the OS assigns a real
 * port number. `getLocalNodeInfo()` previously kept reporting port `0`,
 * because the adapter never read `server.address().port` back into
 * `this.nodeId.port`. The WebSocketAdapter rebinds correctly; the TCP path
 * must mirror that pattern.
 */
describe('TCPAdapter — ephemeral port rebind', () => {
  let adapter: TCPAdapter;

  afterEach(async () => {
    if (adapter && adapter.getStats().isStarted) {
      await adapter.stop();
    }
  });

  it('rebinds nodeId.port and getStats().port after listening on port 0', async () => {
    adapter = new TCPAdapter(
      { id: 'node-ephemeral', address: '127.0.0.1', port: 0 },
      {
        port: 0,
        host: '127.0.0.1',
        enableLogging: false,
        maxRetries: 1,
        baseRetryDelay: 50
      }
    );

    await adapter.start();

    const localInfo = adapter.getLocalNodeInfo();
    expect(localInfo.port).toBeGreaterThan(0);

    const stats = adapter.getStats();
    expect(stats.port).toBeGreaterThan(0);
    expect(stats.port).toBe(localInfo.port);
  }, 10000);
});
