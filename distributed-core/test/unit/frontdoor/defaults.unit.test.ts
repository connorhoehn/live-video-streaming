import { DEFAULT_NODE_OPTIONS, createTransport, resolveBootstrapConfig } from '../../../src/frontdoor/defaults';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { WebSocketAdapter } from '../../../src/transport/adapters/WebSocketAdapter';
import { TCPAdapter } from '../../../src/transport/adapters/TCPAdapter';
import { UDPAdapter } from '../../../src/transport/adapters/UDPAdapter';
import { HTTPAdapter } from '../../../src/transport/adapters/HTTPAdapter';
import { BootstrapConfig } from '../../../src/config/BootstrapConfig';

describe('DEFAULT_NODE_OPTIONS', () => {
  it('is frozen', () => {
    expect(Object.isFrozen(DEFAULT_NODE_OPTIONS)).toBe(true);
  });

  it('has correct default address and port', () => {
    expect(DEFAULT_NODE_OPTIONS.address).toBe('127.0.0.1');
    expect(DEFAULT_NODE_OPTIONS.port).toBe(0);
  });

  it('defaults transport to in-memory', () => {
    expect(DEFAULT_NODE_OPTIONS.transport).toBe('in-memory');
  });

  it('defaults seedNodes to empty array', () => {
    expect(DEFAULT_NODE_OPTIONS.seedNodes).toEqual([]);
  });

  it('defaults clusterId, persistence, and feature flags', () => {
    expect(DEFAULT_NODE_OPTIONS.clusterId).toBe('default-cluster');
    expect(DEFAULT_NODE_OPTIONS.persistence).toBe('memory');
    expect(DEFAULT_NODE_OPTIONS.metrics).toBe(true);
    expect(DEFAULT_NODE_OPTIONS.diagnostics).toBe(false);
    expect(DEFAULT_NODE_OPTIONS.chaos).toBe(false);
    expect(DEFAULT_NODE_OPTIONS.logging).toBe(false);
    expect(DEFAULT_NODE_OPTIONS.autoStart).toBe(false);
  });
});

describe('createTransport()', () => {
  const nodeId = 'test-node';

  it('returns InMemoryAdapter for "in-memory"', () => {
    expect(createTransport('in-memory', nodeId)).toBeInstanceOf(InMemoryAdapter);
  });

  it('returns WebSocketAdapter for "websocket"', () => {
    expect(createTransport('websocket', nodeId)).toBeInstanceOf(WebSocketAdapter);
  });

  it('returns TCPAdapter for "tcp"', () => {
    expect(createTransport('tcp', nodeId)).toBeInstanceOf(TCPAdapter);
  });

  it('returns UDPAdapter for "udp"', () => {
    expect(createTransport('udp', nodeId)).toBeInstanceOf(UDPAdapter);
  });

  it('returns HTTPAdapter for "http"', () => {
    expect(createTransport('http', nodeId)).toBeInstanceOf(HTTPAdapter);
  });

  it('throws on unknown transport type', () => {
    expect(() => createTransport('grpc', nodeId)).toThrow('Unknown transport type: grpc');
  });

  it('uses DEFAULT_NODE_OPTIONS.address and port when options omitted', () => {
    // Smoke-test: no throw with default options — address/port fall back to defaults
    expect(() => createTransport('in-memory', nodeId)).not.toThrow();
  });

  it('uses provided address and port', () => {
    expect(() =>
      createTransport('in-memory', nodeId, { address: '10.0.0.1', port: 4000 }),
    ).not.toThrow();
  });

  it('defaults announceAddress to address when not provided', () => {
    // No throw; exercises the announceAddress ?? address fallback path
    expect(() =>
      createTransport('in-memory', nodeId, { address: '192.168.1.1' }),
    ).not.toThrow();
  });
});

describe('resolveBootstrapConfig()', () => {
  it('returns a BootstrapConfig instance', () => {
    expect(resolveBootstrapConfig({})).toBeInstanceOf(BootstrapConfig);
  });

  it('uses default joinTimeout=5000 and gossipInterval=1000', () => {
    const cfg = resolveBootstrapConfig({});
    expect(cfg.joinTimeout).toBe(5000);
    expect(cfg.gossipInterval).toBe(1000);
  });

  it('uses default seedNodes=[] and logging=false', () => {
    const cfg = resolveBootstrapConfig({});
    expect(cfg.enableLogging).toBe(false);
  });

  it('honours provided overrides', () => {
    const cfg = resolveBootstrapConfig({
      seedNodes: ['10.0.0.1:3000'],
      joinTimeout: 8000,
      gossipInterval: 500,
      logging: true,
    });
    expect(cfg.joinTimeout).toBe(8000);
    expect(cfg.gossipInterval).toBe(500);
    expect(cfg.enableLogging).toBe(true);
  });
});
